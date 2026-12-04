// Notifications to people, whatever the channel:
//   await notify(user, { kind: 'assignment', subject: t('A task for you: {title}', { title }), text, link: `/tasks/${id}` })
//   await notify('client@example.com', { kind: 'booking', subject, text })
// to: a user (a row of users, c.get('user'), or { userId }), an outside account ({ account: 'client', id, email }), or an
// e-mail address. kind: what it is about (reminder, booking, assignment). link: a page of the app, made absolute with APP_URL.
// In this app every notification is an e-mail through sendMail (app/api/_mail.ts), so it is in mail_outbox first.
// crmrails add notifications --channels telegram,sms adds Telegram and SMS, chosen by each person per kind.
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { sendMail } from './_mail'
import { appLink } from './_signin'

export type Recipient = string | { userId: number } | { id: number; email?: string | null; account?: undefined } | { account: string; id: number; email?: string | null }
export type Notice = { kind: string; subject?: string; text: string; link?: string; html?: string; replyTo?: string; headers?: Record<string, string> }

/** The e-mail address of a recipient, or null when there is none. */
async function emailOf(to: Recipient): Promise<string | null> {
  if (typeof to === 'string') return to || null
  if ('email' in to && to.email) return to.email
  if ('account' in to && to.account) return null
  const id = 'userId' in to ? to.userId : to.id
  return (await db.select({ email: users.email }).from(users).where(eq(users.id, id)))[0]?.email ?? null
}

/** The text with the link to the page at the end. */
export const withLink = (notice: Notice) => (notice.link ? `${notice.text}\n\n${appLink(notice.link)}` : notice.text)

/** Store the notification and send it after the response. Returns the outbox row, or null when there is no address. */
export async function notify(to: Recipient, notice: Notice) {
  const email = await emailOf(to)
  if (!email) return null
  const subject = notice.subject ?? notice.text.split('\n')[0].slice(0, 120)
  return sendMail({ to: email, subject, text: withLink(notice), html: notice.html, replyTo: notice.replyTo, headers: notice.headers })
}
