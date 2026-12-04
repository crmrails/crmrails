// crmrails:public — portal (customer) sign-in: open before signing in, every write rate-limited.
// Accounts come from staff invites (POST /api/portal-invites). Self sign-up only with PORTAL_SIGNUP=open in .env.
import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, eq, gt, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, portalAccounts, portalInvites, portalSessions, users } from '../db/schema'
import { rateLimit } from './_guard'
import { body } from './_validate'
import { PORTAL_COOKIE, accountFromSession, hashToken, portalCookieOptions, startPortalSession } from './_portal'
import { hashPassword, verifyPassword } from './_password'

const password = z.string().min(8)

export const portalAuthRoutes = new Hono()
  .get('/me', (c) => {
    const account = accountFromSession(getCookie(c, PORTAL_COOKIE))
    const contact = account ? db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, account.contactId)).get() : undefined
    return c.json({ account: account ? { email: account.email, name: contact?.name ?? '' } : null, signup: process.env.PORTAL_SIGNUP === 'open' })
  })
  // Redeem an invite link: set a password, get signed in. Each link works once, for 7 days.
  .post('/join', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: z.string().min(10), password })), async (c) => {
    const { token, password } = c.req.valid('json')
    const invite = db
      .select()
      .from(portalInvites)
      .where(and(eq(portalInvites.tokenHash, hashToken(token)), isNull(portalInvites.usedAt), gt(portalInvites.expiresAt, new Date())))
      .get()
    if (!invite) throw new HTTPException(410, { message: 'this invite link was already used or has expired; ask for a new one' })
    const contact = db.select().from(contacts).where(eq(contacts.id, invite.contactId)).get()
    if (!contact?.email) throw new HTTPException(410, { message: 'this invite is no longer valid; ask for a new one' })
    const passwordHash = await hashPassword(password)
    const accountId = db.transaction((tx) => {
      tx.update(portalInvites).set({ usedAt: new Date() }).where(eq(portalInvites.tokenHash, invite.tokenHash)).run()
      const existing = tx.select({ id: portalAccounts.id }).from(portalAccounts).where(eq(portalAccounts.contactId, contact.id)).get()
      if (existing) {
        // A new invite for an existing account resets its password.
        tx.update(portalAccounts).set({ passwordHash }).where(eq(portalAccounts.id, existing.id)).run()
        return existing.id
      }
      return tx
        .insert(portalAccounts)
        .values({ contactId: contact.id, email: contact.email!.toLowerCase(), passwordHash })
        .returning({ id: portalAccounts.id })
        .get().id
    })
    setCookie(c, PORTAL_COOKIE, startPortalSession(accountId), portalCookieOptions)
    return c.json({ ok: true })
  })
  .post('/login', rateLimit({ max: 10, windowSec: 300 }), body(z.object({ email: z.email().toLowerCase(), password })), async (c) => {
    const { email, password } = c.req.valid('json')
    const account = db.select().from(portalAccounts).where(eq(portalAccounts.email, email)).get()
    if (!account || !(await verifyPassword(password, account.passwordHash))) throw new HTTPException(401, { message: 'wrong email or password' })
    setCookie(c, PORTAL_COOKIE, startPortalSession(account.id), portalCookieOptions)
    return c.json({ ok: true })
  })
  .post('/logout', rateLimit({ max: 30, windowSec: 60 }), (c) => {
    const psid = getCookie(c, PORTAL_COOKIE)
    if (psid) db.delete(portalSessions).where(eq(portalSessions.id, psid)).run()
    deleteCookie(c, PORTAL_COOKIE, { path: '/' })
    return c.json({ ok: true })
  })
  // Self sign-up (off by default). Creates a contact owned by the first admin, like the web form.
  .post('/signup', rateLimit({ max: 5, windowSec: 3600 }), body(z.object({ name: z.string().trim().min(1).max(200), email: z.email().toLowerCase(), password })), async (c) => {
    if (process.env.PORTAL_SIGNUP !== 'open') throw new HTTPException(403, { message: 'sign-up is closed; ask us for an invite' })
    const { name, email, password } = c.req.valid('json')
    if (db.select({ id: portalAccounts.id }).from(portalAccounts).where(eq(portalAccounts.email, email)).get()) {
      throw new HTTPException(409, { message: 'this email already has an account; sign in instead' })
    }
    const owner = db.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).orderBy(asc(users.id)).get()
    if (!owner) throw new HTTPException(403, { message: 'the portal is not open yet' })
    const passwordHash = await hashPassword(password)
    const accountId = db.transaction((tx) => {
      const contact = tx.insert(contacts).values({ name, email, ownerId: owner.id, notes: 'signed up in the portal' }).returning({ id: contacts.id }).get()
      return tx.insert(portalAccounts).values({ contactId: contact.id, email, passwordHash }).returning({ id: portalAccounts.id }).get().id
    })
    setCookie(c, PORTAL_COOKIE, startPortalSession(accountId), portalCookieOptions)
    return c.json({ ok: true })
  })
