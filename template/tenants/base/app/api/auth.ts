// crmrails:public — sign-up and sign-in endpoints must be reachable before signing in.
// Sign-up creates a new organization and its first admin; everyone else is invited by an admin of their organization.
// Every route that takes input is rate-limited. /forgot answers the same whether or not the e-mail has an account.
// One-time links (sign-up verification, password reset, invite) come from app/api/_signin.ts; recipe: bunx crmrails help signin.
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { and, eq, gt, isNull, like } from 'drizzle-orm'
import { db, type Tx } from '../db/client'
import { invites, organizations, sessions, users } from '../db/schema'
import { SESSION_COOKIE, rateLimit, userFromSession } from './_guard'
import { sendMail } from './_mail'
import { RESET_MS, VERIFY_MS, appLink, endSessions, hashToken, issueToken, passwordOk, secondFactorOk, takeToken } from './_signin'
import { t } from '../i18n'
import { hashPassword } from './_password'
import { logEvent } from './_events'

const SESSION_DAYS = 30

/** A new session; the cookie gets the id, the table only its hash (a copy of the database signs nobody in). */
async function startSession(userId: number) {
  const id = crypto.randomUUID() + crypto.randomUUID()
  await db.insert(sessions).values({ id: hashToken(id), userId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000) })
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

/** A slug for public links from the organization's name: "Acme Inc." → "acme-inc", "acme-inc-2" when taken. */
async function freeSlug(tx: Tx, name: string) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'org'
  const taken = new Set((await tx.select({ slug: organizations.slug }).from(organizations).where(like(organizations.slug, `${base}%`))).map((o) => o.slug))
  let slug = base
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`
  return slug
}

/** E-mails a link (24 hours, works once) that confirms the address of a self sign-up. */
async function sendVerification(user: { id: number; name: string; email: string }) {
  const link = appLink(`/verify/${await issueToken(user.id, 'verify', VERIFY_MS)}`)
  await sendMail({ to: user.email, subject: t('Confirm your e-mail'), text: t('Hello, {name}. To confirm this e-mail address, open this link within 24 hours: {link}', { name: user.name, link }) })
}

export const authRoutes = new Hono()
  // Current user and their organization (null when signed out), and whether the e-mail is confirmed.
  .get('/me', async (c) => {
    const user = await userFromSession(getCookie(c, SESSION_COOKIE))
    const organization = user ? ((await db.select({ name: organizations.name, slug: organizations.slug }).from(organizations).where(eq(organizations.id, user.orgId)))[0] ?? null) : null
    const emailVerified = user ? !!(await db.select({ at: users.emailVerifiedAt }).from(users).where(eq(users.id, user.id)))[0]?.at : false
    return c.json({ user, organization, emailVerified })
  })
  // A new organization and its first admin, signed in. A link to confirm the e-mail goes out at once.
  .post('/signup', rateLimit({ max: 5, windowSec: 600 }), body(credentials.extend({ name: z.string().trim().min(1), organization: z.string().trim().min(1).max(100) })), async (c) => {
    const { email, password, name, organization } = c.req.valid('json')
    if ((await db.select({ id: users.id }).from(users).where(eq(users.email, email))).length) {
      throw new HTTPException(409, { message: 'this email is already used' })
    }
    const passwordHash = await hashPassword(password)
    const user = await db.transaction(async (tx) => {
      const [org] = await tx.insert(organizations).values({ name: organization, slug: await freeSlug(tx, organization) }).returning({ id: organizations.id })
      const [user] = await tx.insert(users).values({ email, name, role: 'admin', passwordHash, orgId: org.id }).returning({ id: users.id, name: users.name, email: users.email })
      return user
    })
    await sendVerification(user)
    setCookie(c, SESSION_COOKIE, await startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
  // The link from the sign-up e-mail. Works once, for 24 hours.
  .post('/verify', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: linkToken })), async (c) => {
    const used = await takeToken('verify', c.req.valid('json').token)
    if (!used) throw new HTTPException(400, { message: 'this link is invalid or expired' })
    await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, used.userId))
    return c.json({ ok: true })
  })
  // A new confirmation link for the signed-in person (the old one stops working).
  .post('/verify/again', rateLimit({ max: 3, windowSec: 600 }), async (c) => {
    const me = await userFromSession(getCookie(c, SESSION_COOKIE))
    if (!me) throw new HTTPException(401, { message: 'sign in first' })
    const [row] = await db.select({ at: users.emailVerifiedAt }).from(users).where(eq(users.id, me.id))
    if (!row?.at) await sendVerification(me)
    return c.json({ ok: true })
  })
  // With two-factor sign-in on, a call without `code` answers { needsCode: true } and signs nobody in.
  .post('/login', rateLimit({ max: 10, windowSec: 300 }), body(credentials.extend({ code: z.string().trim().max(20).optional() })), async (c) => {
    const { email, password, code } = c.req.valid('json')
    const [user] = await db.select().from(users).where(eq(users.email, email))
    if (!user || !(await passwordOk(password, user.passwordHash))) {
      throw new HTTPException(401, { message: 'wrong email or password' })
    }
    if (user.totpOn) {
      if (!code) return c.json({ ok: false, needsCode: true })
      if (!(await secondFactorOk(user, code))) throw new HTTPException(401, { message: 'wrong code' })
    }
    setCookie(c, SESSION_COOKIE, await startSession(user.id), cookieOptions)
    return c.json({ ok: true, needsCode: false })
  })
  .post('/logout', rateLimit({ max: 30, windowSec: 60 }), async (c) => {
    const sid = getCookie(c, SESSION_COOKIE)
    if (sid) await db.delete(sessions).where(eq(sessions.id, hashToken(sid)))
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
  // Forgot password: e-mails a link that works once, for 30 minutes. The answer is the same for any address.
  .post('/forgot', rateLimit({ max: 5, windowSec: 600 }), body(z.object({ email: z.email().toLowerCase() })), async (c) => {
    const { email } = c.req.valid('json')
    const [user] = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(eq(users.email, email))
    if (user) {
      const link = appLink(`/reset/${await issueToken(user.id, 'reset', RESET_MS)}`)
      await sendMail({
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
    const used = await takeToken('reset', token)
    if (!used) throw new HTTPException(400, { message: 'this link is invalid or expired' })
    await db.update(users).set({ passwordHash, emailVerifiedAt: new Date() }).where(eq(users.id, used.userId))
    await endSessions(used.userId)
    return c.json({ ok: true })
  })
  // An invited person sets a password from the e-mailed link: the account is created in the inviting organization
  // and signed in. Works once.
  .post('/accept-invite', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: linkToken, password })), async (c) => {
    const { token, password } = c.req.valid('json')
    const passwordHash = await hashPassword(password)
    const now = new Date()
    const user = await db.transaction(async (tx) => {
      const [invite] = await tx
        .update(invites)
        .set({ usedAt: now })
        .where(and(eq(invites.tokenHash, hashToken(token)), isNull(invites.usedAt), gt(invites.expiresAt, now)))
        .returning()
      if (!invite) throw new HTTPException(400, { message: 'this link is invalid or expired' })
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.email, invite.email))).length) {
        throw new HTTPException(409, { message: 'this email is already used' })
      }
      const [user] = await tx
        .insert(users)
        .values({ email: invite.email, name: invite.name, role: invite.role, orgId: invite.orgId, passwordHash, emailVerifiedAt: now })
        .returning({ id: users.id })
      return { ...user, orgId: invite.orgId, name: invite.name, role: invite.role }
    })
    await logEvent(user, 'user', user.id, 'created', t('{name} accepted the invitation and joined as {role}', { name: user.name, role: t(user.role) }))
    setCookie(c, SESSION_COOKIE, await startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
