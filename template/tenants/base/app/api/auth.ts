// crmrails:public — sign-up and sign-in endpoints must be reachable before signing in.
// Sign-up creates a new organization and its first admin; everyone else is added by an admin of their organization.
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { eq, like } from 'drizzle-orm'
import { db } from '../db/client'
import { organizations, sessions, users } from '../db/schema'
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

/** A slug for public links from the organization's name: "Acme Inc." → "acme-inc", "acme-inc-2" when taken. */
function freeSlug(name: string) {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'org'
  const taken = new Set(db.select({ slug: organizations.slug }).from(organizations).where(like(organizations.slug, `${base}%`)).all().map((o) => o.slug))
  let slug = base
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`
  return slug
}

export const authRoutes = new Hono()
  // Current user and their organization (null when signed out).
  .get('/me', async (c) => {
    const user = await userFromSession(getCookie(c, SESSION_COOKIE))
    const organization = user ? (db.select({ name: organizations.name, slug: organizations.slug }).from(organizations).where(eq(organizations.id, user.orgId)).get() ?? null) : null
    return c.json({ user, organization })
  })
  // A new organization and its first admin, signed in.
  .post('/signup', rateLimit({ max: 5, windowSec: 600 }), body(credentials.extend({ name: z.string().trim().min(1), organization: z.string().trim().min(1).max(100) })), async (c) => {
    const { email, password, name, organization } = c.req.valid('json')
    if (db.select({ id: users.id }).from(users).where(eq(users.email, email)).get()) {
      throw new HTTPException(409, { message: 'this email is already used' })
    }
    const passwordHash = await Bun.password.hash(password)
    const user = db.transaction((tx) => {
      const org = tx.insert(organizations).values({ name: organization, slug: freeSlug(organization) }).returning({ id: organizations.id }).get()
      return tx.insert(users).values({ email, name, role: 'admin', passwordHash, orgId: org.id }).returning({ id: users.id }).get()
    })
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
