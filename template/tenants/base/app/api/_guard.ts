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
 * Caller's IP. On Fly (FLY_APP_NAME set) every request comes through Fly's proxy and Fly-Client-IP names the caller.
 * Elsewhere X-Forwarded-For is read only when the request came from a proxy the app trusts: with TRUST_PROXY set, one on
 * this machine (127.0.0.1, ::1: Caddy of crmrails ship, nginx), plus the addresses or ranges TRUST_PROXY lists
 * (TRUST_PROXY=172.17.0.1 or 10.0.0.0/8,fd00::/8); then its LAST entry, the one that proxy added, names the caller.
 * Anyone else's headers are ignored (they could pick their own rate limit): the address the request came from counts;
 * a proxy on a private address that TRUST_PROXY does not list leaves a warning in the error log (untrustedProxy below).
 */
export function clientIp(c: { req: { header(name: string): string | undefined }; env: unknown }): string {
  const peer = (c.env as { ip?: string } | undefined)?.ip || 'unknown'
  if (process.env.FLY_APP_NAME) {
    const fly = c.req.header('fly-client-ip')?.trim()
    if (fly) return fly
  }
  const forwarded = c.req.header('x-forwarded-for')?.split(',').pop()?.trim()
  if (process.env.TRUST_PROXY && ['127.0.0.0/8', '::1', ...process.env.TRUST_PROXY.split(',')].some((range) => inRange(peer, range))) {
    if (forwarded) return forwarded
  } else if (forwarded) untrustedProxy(peer, forwarded)
  return peer
}

const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7', '127.0.0.0/8', '::1']
/** Private peers that sent X-Forwarded-For without being trusted: the visitors seen behind each; true once warned. */
const behind = new Map<string, Set<string> | true>()

/**
 * A proxy on a private address (Render, Railway, Coolify, nginx) that TRUST_PROXY does not list: everyone behind it counts
 * as its one address, so they share each rate limit (sign-in, public forms) and one person can lock out the rest. Once
 * five visitors are seen behind it, one warning in the error log (Problems; it sends the owner no message).
 */
function untrustedProxy(peer: string, forwarded: string) {
  const seen = behind.get(peer)
  if (seen === true || (!seen && (behind.size >= 100 || !PRIVATE.some((range) => inRange(peer, range))))) return
  const visitors = seen ?? new Set<string>()
  behind.set(peer, visitors.add(forwarded))
  if (visitors.size < 5) return
  behind.set(peer, true)
  const message = `requests come through a proxy at ${peer} that TRUST_PROXY does not list: every visitor behind it counts as that one address and shares its rate limits (sign-in, public forms). Set TRUST_PROXY to the proxy's range in the host's environment settings (crmrails help deploy)`
  void import('./_errors').then(({ recordError }) => recordError({ kind: 'background', level: 'warning', place: 'TRUST_PROXY', cause: 'proxy', message })).catch(() => {})
}

/** An IPv4 or IPv6 address as a number and its width in bits (::ffff:1.2.3.4 as IPv4), or null. */
function ipBits(text: string): [bigint, number] | null {
  const ip = text.trim().replace(/^\[(.*)\]$/, '$1')
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip)
  if (v4) return v4.slice(1).every((p) => Number(p) < 256) ? [v4.slice(1).reduce((n, p) => (n << 8n) | BigInt(p), 0n), 32] : null
  const halves = ip.split('::')
  if (halves.length > 2) return null
  const [head, tail] = halves.map((h) => (h ? h.split(':') : []))
  const groups = tail ? (head.length + tail.length < 8 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : []) : head
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null
  return [groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n), 128]
}

/** Whether address `ip` is `range`: an address, or an address/bits CIDR. */
function inRange(ip: string, range: string): boolean {
  const [base, bits = ''] = range.trim().split('/')
  const a = ipBits(ip)
  const b = ipBits(base)
  if (!a || !b || a[1] !== b[1]) return false
  const len = bits === '' && !range.includes('/') ? b[1] : /^\d+$/.test(bits) ? Number(bits) : -1
  if (len < 0 || len > b[1]) return false
  const shift = BigInt(b[1] - len)
  return a[0] >> shift === b[0] >> shift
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
