// crmrails:public — e-mail in. Your mail provider posts each incoming e-mail to
//   POST /api/helpdesk-inbound/<provider>?key=<HELPDESK_INBOUND_SECRET>      provider: postmark | generic
// Off (404) until HELPDESK_INBOUND_SECRET is set. "[#12]" in the subject adds the e-mail to ticket 12, but only when
// it comes from that ticket's contact's address; anything else opens a new ticket. Answers { ok: true } only.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { createHash, timingSafeEqual } from 'node:crypto'
import { asc, eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, ticketMessages, tickets } from '../db/schema'
import { rateLimit } from './_guard'
import { assignMode, pickAssignee } from './_assign'
import { addMessage, createTicket, openTickets } from './_helpdesk'

export type InboundMail = { fromEmail: string; fromName: string; subject: string; text: string; messageId: string | null; inReplyTo: string | null }
type Json = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** "Anna <anna@example.com>" → { email, name } */
function address(v: string) {
  const m = v.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
  return m ? { email: m[2].trim(), name: m[1].trim() } : { email: v.trim(), name: '' }
}

/** One function per provider: its JSON → InboundMail. Add a provider by adding an entry. */
export const inboundProviders: Record<string, (p: Json) => InboundMail | null> = {
  postmark: (p) => {
    const headers = Array.isArray(p.Headers) ? (p.Headers as { Name?: string; Value?: string }[]) : []
    const header = (name: string) => headers.find((h) => h.Name?.toLowerCase() === name)?.Value ?? null
    const from = (p.FromFull ?? {}) as Json
    const fromEmail = str(from.Email) || address(str(p.From)).email
    if (!fromEmail) return null
    return {
      fromEmail,
      fromName: str(from.Name) || str(p.FromName),
      subject: str(p.Subject),
      text: str(p.StrippedTextReply) || str(p.TextBody),
      messageId: header('message-id') ?? (str(p.MessageID) || null),
      inReplyTo: header('in-reply-to'),
    }
  },
  generic: (p) => {
    const from = address(str(p.from))
    if (!from.email) return null
    return { fromEmail: from.email, fromName: str(p.fromName) || from.name, subject: str(p.subject), text: str(p.text), messageId: str(p.messageId) || null, inReplyTo: str(p.inReplyTo) || null }
  },
}

function sameSecret(given: string, expected: string) {
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/** File one incoming e-mail: append to its ticket, or open a new one. */
export async function receiveMail(mail: InboundMail) {
  const email = mail.fromEmail.trim().toLowerCase()
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) return
  if (mail.messageId && (await db.select({ id: ticketMessages.id }).from(ticketMessages).where(eq(ticketMessages.externalId, mail.messageId)))[0]) return
  const body = mail.text.trim() || '(no text)'
  const subject = mail.subject.trim().slice(0, 300) || '(no subject)'
  const threadId = Number(subject.match(/\[#(\d+)\]/)?.[1] ?? 0)
  if (threadId) {
    const [found] = await db
      .select({ ticket: tickets, email: contacts.email })
      .from(tickets)
      .innerJoin(contacts, eq(contacts.id, tickets.contactId))
      .where(eq(tickets.id, threadId))
    if (found && found.email?.toLowerCase() === email && found.ticket.status !== 'closed') {
      await addMessage(found.ticket, { author: { kind: 'customer' }, body, externalId: mail.messageId })
      return
    }
  }
  let [contact] = await db
    .select({ id: contacts.id })
    .from(contacts)
    .where(sql`lower(${contacts.email}) = ${email}`)
    .orderBy(asc(contacts.id))
  if (!contact) {
    const owner = await pickAssignee(assignMode(process.env.HELPDESK_ASSIGN, 'contact-owner'), { ownerColumn: tickets.ownerId, openWhere: openTickets })
    ;[contact] = await db
      .insert(contacts)
      .values({ name: mail.fromName.trim() || email, email, ownerId: owner.id })
      .returning({ id: contacts.id })
  }
  await createTicket({ contactId: contact.id, subject: subject.replace(/\s*\[#\d+\]\s*/, ' ').trim() || subject, body, channel: 'email', author: { kind: 'customer' }, externalId: mail.messageId })
}

export const helpdeskInboundRoutes = new Hono().post('/:provider', rateLimit({ max: 300, windowSec: 60 }), async (c) => {
  const secret = process.env.HELPDESK_INBOUND_SECRET
  if (!secret) throw new HTTPException(404, { message: 'not found' })
  if (!sameSecret(c.req.query('key') ?? '', secret)) throw new HTTPException(401, { message: 'wrong key' })
  const map = inboundProviders[c.req.param('provider')]
  if (!map) throw new HTTPException(404, { message: 'unknown provider' })
  const payload = await c.req.json().catch(() => null)
  const mail = payload && typeof payload === 'object' ? map(payload as Json) : null
  if (!mail) throw new HTTPException(400, { message: 'cannot read this e-mail' })
  await receiveMail(mail)
  return c.json({ ok: true })
})
