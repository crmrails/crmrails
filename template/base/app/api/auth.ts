// crmrails:public — sign-in endpoints must be reachable before signing in.
// Every route that takes input is rate-limited. /forgot answers the same whether or not the e-mail has an account.
// One-time links (password reset, invite) come from app/api/_signin.ts; recipe: bunx crmrails help signin.
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { and, eq, count, gt, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { invites, sessions, users } from '../db/schema'
import { SESSION_COOKIE, rateLimit, userFromSession } from './_guard'
import { sendMail } from './_mail'
import { RESET_MS, appLink, endSessions, hashToken, issueToken, passwordOk, secondFactorOk, takeToken } from './_signin'
import { t } from '../i18n'
import { hashPassword } from './_password'

const SESSION_DAYS = 30

function startSession(userId: number) {
  const id = crypto.randomUUID() + crypto.randomUUID()
  db.insert(sessions).values({ id, userId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000) }).run()
  return id
}

const cookieOptions = {
  httpOnly: true,
  sameSite: 'Lax' as const,
  path: '/',
  secure: process.env.NODE_ENV === 'production',
  maxAge: SESSION_DAYS * 86400,
}

const password = z.string().min(8).max(200)
const credentials = z.object({ email: z.email().toLowerCase(), password })
const linkToken = z.string().min(10).max(200)

export const authRoutes = new Hono()
  // Current user, and whether the app still needs its first (admin) account.
  .get('/me', async (c) => {
    const user = await userFromSession(getCookie(c, SESSION_COOKIE))
    const total = db.select({ n: count() }).from(users).get()?.n ?? 0
    return c.json({ user, needsSetup: total === 0 })
  })
  // Only works while there are no users: creates the first admin.
  .post('/setup', rateLimit({ max: 10, windowSec: 600 }), body(credentials.extend({ name: z.string().min(1) })), async (c) => {
    const total = db.select({ n: count() }).from(users).get()?.n ?? 0
    if (total > 0) throw new HTTPException(403, { message: 'already set up; ask an admin to add you' })
    const { email, password, name } = c.req.valid('json')
    const user = db
      .insert(users)
      .values({ email, name, role: 'admin', passwordHash: await hashPassword(password) })
      .returning({ id: users.id })
      .get()
    setCookie(c, SESSION_COOKIE, startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
  // With two-factor sign-in on, a call without `code` answers { needsCode: true } and signs nobody in.
  .post('/login', rateLimit({ max: 10, windowSec: 300 }), body(credentials.extend({ code: z.string().trim().max(20).optional() })), async (c) => {
    const { email, password, code } = c.req.valid('json')
    const user = db.select().from(users).where(eq(users.email, email)).get()
    if (!user || !(await passwordOk(password, user.passwordHash))) {
      throw new HTTPException(401, { message: 'wrong email or password' })
    }
    if (user.totpOn) {
      if (!code) return c.json({ ok: false, needsCode: true })
      if (!secondFactorOk(user, code)) throw new HTTPException(401, { message: 'wrong code' })
    }
    setCookie(c, SESSION_COOKIE, startSession(user.id), cookieOptions)
    return c.json({ ok: true, needsCode: false })
  })
  .post('/logout', rateLimit({ max: 30, windowSec: 60 }), async (c) => {
    const sid = getCookie(c, SESSION_COOKIE)
    if (sid) db.delete(sessions).where(eq(sessions.id, sid)).run()
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
  // Forgot password: e-mails a link that works once, for 30 minutes. The answer is the same for any address.
  .post('/forgot', rateLimit({ max: 5, windowSec: 600 }), body(z.object({ email: z.email().toLowerCase() })), (c) => {
    const { email } = c.req.valid('json')
    const user = db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.email, email)).get()
    if (user) {
      const link = appLink(`/reset/${issueToken(user.id, 'reset', RESET_MS)}`)
      sendMail({
        to: user.email,
        subject: t('Set a new password'),
        text: t('Hello, {name}. To set a new password, open this link within 30 minutes: {link} If you did not ask for it, ignore this message.', { name: user.name, link }),
      })
    }
    return c.json({ ok: true })
  })
  // A new password from the e-mailed link. The account is the link's, never one named in the body; all its sessions end.
  .post('/reset', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: linkToken, password })), async (c) => {
    const { token, password } = c.req.valid('json')
    const passwordHash = await hashPassword(password)
    const used = takeToken('reset', token)
    if (!used) throw new HTTPException(400, { message: 'this link is invalid or expired' })
    db.update(users).set({ passwordHash, emailVerifiedAt: new Date() }).where(eq(users.id, used.userId)).run()
    endSessions(used.userId)
    return c.json({ ok: true })
  })
  // An invited person sets a password from the e-mailed link: the account is created and signed in. Works once.
  .post('/accept-invite', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: linkToken, password })), async (c) => {
    const { token, password } = c.req.valid('json')
    const passwordHash = await hashPassword(password)
    const now = new Date()
    const user = db.transaction((tx) => {
      const invite = tx
        .update(invites)
        .set({ usedAt: now })
        .where(and(eq(invites.tokenHash, hashToken(token)), isNull(invites.usedAt), gt(invites.expiresAt, now)))
        .returning()
        .get()
      if (!invite) throw new HTTPException(400, { message: 'this link is invalid or expired' })
      if (tx.select({ id: users.id }).from(users).where(eq(users.email, invite.email)).get()) {
        throw new HTTPException(409, { message: 'this email is already used' })
      }
      return tx.insert(users).values({ email: invite.email, name: invite.name, role: invite.role, passwordHash, emailVerifiedAt: now }).returning({ id: users.id }).get()
    })
    setCookie(c, SESSION_COOKIE, startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
