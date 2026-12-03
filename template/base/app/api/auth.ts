// crmrails:public — sign-in endpoints must be reachable before signing in.
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { eq, count } from 'drizzle-orm'
import { db } from '../db/client'
import { sessions, users } from '../db/schema'
import { SESSION_COOKIE, rateLimit, userFromSession } from './_guard'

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

const credentials = z.object({ email: z.email().toLowerCase(), password: z.string().min(8) })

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
      .values({ email, name, role: 'admin', passwordHash: await Bun.password.hash(password) })
      .returning({ id: users.id })
      .get()
    setCookie(c, SESSION_COOKIE, startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
  .post('/login', rateLimit({ max: 10, windowSec: 300 }), body(credentials), async (c) => {
    const { email, password } = c.req.valid('json')
    const user = db.select().from(users).where(eq(users.email, email)).get()
    if (!user || !(await Bun.password.verify(password, user.passwordHash))) {
      throw new HTTPException(401, { message: 'wrong email or password' })
    }
    setCookie(c, SESSION_COOKIE, startSession(user.id), cookieOptions)
    return c.json({ ok: true })
  })
  .post('/logout', rateLimit({ max: 30, windowSec: 60 }), async (c) => {
    const sid = getCookie(c, SESSION_COOKIE)
    if (sid) db.delete(sessions).where(eq(sessions.id, sid)).run()
    deleteCookie(c, SESSION_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
