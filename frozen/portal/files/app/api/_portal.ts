// Portal (customer) access. Customers have their own cookie ('psid') and their own guard;
// a staff session never opens a portal endpoint and a portal session never opens a staff one.
//   File header:   // crmrails:portal
//   Router:        new Hono<PortalEnv>().use('*', requirePortal)
//   Every query:   .where(mine(c.get('account'), requests.contactId))
//   New rows:      contactId: c.get('account').contactId   — never from the request body
import { createMiddleware } from 'hono/factory'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { and, eq, gt } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { db } from '../db/client'
import { portalAccounts, portalSessions } from '../db/schema'

export const PORTAL_COOKIE = 'psid'
export const PORTAL_SESSION_DAYS = 30

export type PortalAccount = { id: number; contactId: number; email: string }
export type PortalEnv = { Variables: { account: PortalAccount } }

export async function accountFromSession(psid: string | undefined): Promise<PortalAccount | null> {
  if (!psid) return null
  const [row] = await db
    .select({ id: portalAccounts.id, contactId: portalAccounts.contactId, email: portalAccounts.email })
    .from(portalSessions)
    .innerJoin(portalAccounts, eq(portalAccounts.id, portalSessions.accountId))
    .where(and(eq(portalSessions.id, psid), gt(portalSessions.expiresAt, new Date())))
  return row ?? null
}

/** Signed-in portal account, or 401. Sets c.get('account'). */
export const requirePortal = createMiddleware<PortalEnv>(async (c, next) => {
  const account = await accountFromSession(getCookie(c, PORTAL_COOKIE))
  if (!account) throw new HTTPException(401, { message: 'sign in to the portal first' })
  c.set('account', account)
  await next()
})

/** Filter for "rows of this customer": the row's contactId is the account's contact. */
export function mine(account: PortalAccount, contactColumn: SQLiteColumn) {
  return eq(contactColumn, account.contactId)
}

export async function startPortalSession(accountId: number) {
  const id = crypto.randomUUID() + crypto.randomUUID()
  await db.insert(portalSessions)
    .values({ id, accountId, expiresAt: new Date(Date.now() + PORTAL_SESSION_DAYS * 86400_000) })
  return id
}

export const portalCookieOptions = {
  httpOnly: true,
  sameSite: 'Lax' as const,
  path: '/',
  secure: process.env.NODE_ENV === 'production',
  maxAge: PORTAL_SESSION_DAYS * 86400,
}

export function hashToken(token: string) {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex')
}
