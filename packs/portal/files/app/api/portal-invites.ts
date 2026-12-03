// Staff invite a contact to the portal. The link is shown once; only its SHA-256 is stored.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, portalInvites } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body } from './_validate'
import { assertContact, logActivity } from './_crm'
import { hashToken } from './_portal'

const INVITE_DAYS = 7

export const portalInviteRoutes = new Hono<Env>()
  .use('*', requireUser)
  .post('/', body(z.object({ contactId: z.number().int() })), (c) => {
    const user = c.get('user')
    const { contactId } = c.req.valid('json')
    assertContact(user, contactId)
    const contact = db.select({ name: contacts.name, email: contacts.email }).from(contacts).where(eq(contacts.id, contactId)).get()
    if (!contact?.email) throw new HTTPException(400, { message: 'add an email to this contact first; it becomes their portal login' })
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400_000)
    db.insert(portalInvites).values({ tokenHash: hashToken(token), contactId, expiresAt }).run()
    logActivity(user, 'contact', contactId, 'updated', `${contact.name}: invited to the portal`)
    return c.json({ link: `/#/portal/join/${token}`, expiresAt })
  })
