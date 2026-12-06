// Access checks for endpoints. Use in every API file:
//   new Hono<Env>().use('*', requireUser)            — any signed-in user
//   new Hono<Env>().use('*', requireRole('admin'))   — admins only
// Inside a handler: const user = c.get('user'); user.orgId is the user's organization.
import { createMiddleware } from 'hono/factory'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { eq, and, gt } from 'drizzle-orm'
import { db } from '../db/client'
import { sessions, users, type Role } from '../db/schema'
import { hashToken } from './_signin'

export type SessionUser = { id: number; email: string; name: string; role: Role; orgId: number }
export type Env = { Variables: { user: SessionUser } }

export const SESSION_COOKIE = 'sid'

/** The person of a session cookie; sessions are stored as the hash of the cookie (hashToken in ./_signin). */
export async function userFromSession(sid: string | undefined): Promise<SessionUser | null> {
  if (!sid) return null
  const [row] = await db
    .select({ id: users.id, email: users.email, name: users.name, role: users.role, orgId: users.orgId })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, hashToken(sid)), gt(sessions.expiresAt, new Date())))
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

// ---------------------------------------------------------------------------
// Public endpoints (files starting with `// crmrails:public`) are open to anyone,
// so every public endpoint that changes data must be rate-limited:
//   .post('/', rateLimit({ max: 5, windowSec: 600 }), body(schema), (c) => ...)
// `crmrails check` fails when a public file has post/patch/put/delete without rateLimit.

/**
 * Caller's IP. Behind a proxy (Caddy of crmrails ship, nginx, Fly) set TRUST_PROXY=1 (ship and the Dockerfile do): on Fly
 * its Fly-Client-IP, elsewhere the LAST X-Forwarded-For entry, the one the proxy in front of the app added. The entries
 * before it are whatever the caller sent, so they never name the caller here (nor its rate limit).
 */
export function clientIp(c: { req: { header(name: string): string | undefined }; env: unknown }): string {
  if (process.env.TRUST_PROXY) {
    const fly = process.env.FLY_APP_NAME ? c.req.header('fly-client-ip')?.trim() : undefined
    if (fly) return fly
    const forwarded = c.req.header('x-forwarded-for')?.split(',').pop()?.trim()
    if (forwarded) return forwarded
  }
  return (c.env as { ip?: string } | undefined)?.ip || 'unknown'
}

const hits = new Map<string, number[]>()
let lastSweep = Date.now()

/** Allow at most `max` requests per `windowSec` seconds from one IP to this endpoint. */
export const rateLimit = ({ max, windowSec }: { max: number; windowSec: number }) =>
  createMiddleware(async (c, next) => {
    const now = Date.now()
    const windowMs = windowSec * 1000
    if (now - lastSweep > 60_000) {
      for (const [k, times] of hits) if (times.every((t) => now - t > windowMs)) hits.delete(k)
      lastSweep = now
    }
    const key = `${c.req.method} ${c.req.routePath} ${clientIp(c)}`
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs)
    if (recent.length >= max) {
      const retry = Math.ceil((recent[0] + windowMs - now) / 1000)
      c.header('retry-after', String(retry))
      throw new HTTPException(429, { message: `too many requests, try again in ${retry} s` })
    }
    recent.push(now)
    hits.set(key, recent)
    await next()
  })
