// Access checks for endpoints. Use in every API file:
//   new Hono<Env>().use('*', requireUser)            — any signed-in user
//   new Hono<Env>().use('*', requireRole('admin'))   — admins only
// Inside a handler: const user = c.get('user')
import { createMiddleware } from 'hono/factory'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { eq, and, gt } from 'drizzle-orm'
import { db } from '../db/client'
import { sessions, users, type Role } from '../db/schema'

export type SessionUser = { id: number; email: string; name: string; role: Role }
export type Env = { Variables: { user: SessionUser } }

export const SESSION_COOKIE = 'sid'

export async function userFromSession(sid: string | undefined): Promise<SessionUser | null> {
  if (!sid) return null
  const row = db
    .select({ id: users.id, email: users.email, name: users.name, role: users.role })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, sid), gt(sessions.expiresAt, new Date())))
    .get()
  return row ?? null
}

export const requireUser = createMiddleware<Env>(async (c, next) => {
  const user = await userFromSession(getCookie(c, SESSION_COOKIE))
  if (!user) throw new HTTPException(401, { message: 'sign in first' })
  c.set('user', user)
  await next()
})

export const requireRole = (role: Role) =>
  createMiddleware<Env>(async (c, next) => {
    const user = await userFromSession(getCookie(c, SESSION_COOKIE))
    if (!user) throw new HTTPException(401, { message: 'sign in first' })
    if (user.role !== role) throw new HTTPException(403, { message: `only ${role} can do this` })
    c.set('user', user)
    await next()
  })
