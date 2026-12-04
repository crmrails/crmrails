// Staff invite a contact to the portal. The link is shown once and e-mailed to the contact; only its SHA-256 is stored.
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
import { sendMail } from './_mail'
import { t } from '../i18n'

const INVITE_DAYS = 7

export const portalInviteRoutes = new Hono<Env>()
  .use('*', requireUser)
  .post('/', body(z.object({ contactId: z.number().int() })), async (c) => {
    const user = c.get('user')
    const { contactId } = c.req.valid('json')
    await assertContact(user, contactId)
    const [contact] = await db.select({ name: contacts.name, email: contacts.email }).from(contacts).where(eq(contacts.id, contactId))
    if (!contact?.email) throw new HTTPException(400, { message: 'add an email to this contact first; it becomes their portal login' })
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400_000)
    await db.insert(portalInvites).values({ tokenHash: hashToken(token), contactId, expiresAt })
    await logActivity(user, 'contact', contactId, 'updated', `${contact.name}: invited to the portal`)
    // The same link by e-mail (stored in mail_outbox; delivered only when MAIL_PROVIDER is set). APP_URL makes it absolute.
    const url = `${(process.env.APP_URL ?? new URL(c.req.url).origin).replace(/\/$/, '')}/#/portal/join/${token}`
    await sendMail({
      to: contact.email,
      subject: t('Your access to the customer portal'),
      text: [t('Hello, {name}!', { name: contact.name }), t('Open this link to set your password for the customer portal: {url}', { url }), t('The link works once and expires in {days} days.', { days: INVITE_DAYS })].join('\n\n'),
    })
    return c.json({ link: `/#/portal/join/${token}`, expiresAt })
  })
