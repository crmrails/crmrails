// crmrails:portal — a customer's own tickets. Every query uses mine(account, tickets.contactId); contactId comes
// from the session. Internal notes (and their files) are never selected here: every message query has internal = false.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ticketAttachments, ticketMessages, tickets, users } from '../db/schema'
import { rateLimit } from './_guard'
import { notFound } from './_owned'
import { sendStored } from './_files'
import { addMessage, createTicket, nextStatus, readMessage } from './_helpdesk'
import { mine, requirePortal, type PortalAccount, type PortalEnv } from './_portal'

const fields = { id: tickets.id, subject: tickets.subject, status: tickets.status, priority: tickets.priority, createdAt: tickets.createdAt, updatedAt: tickets.updatedAt }

async function myTicket(account: PortalAccount, id: number) {
  const [row] = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, id), mine(account, tickets.contactId)))
  if (!row) notFound('ticket')
  return row
}

const newTicket = z.object({ subject: z.string().trim().min(1).max(300) })

export const portalTicketRoutes = new Hono<PortalEnv>()
  .use('*', requirePortal)
  .get('/', async (c) => {
    const rows = await db.select(fields).from(tickets).where(mine(c.get('account'), tickets.contactId)).orderBy(desc(tickets.id))
    return c.json(rows)
  })
  .get('/:id', async (c) => {
    const ticket = await myTicket(c.get('account'), Number(c.req.param('id')))
    const messages = await db
      .select({ id: ticketMessages.id, author: ticketMessages.author, body: ticketMessages.body, createdAt: ticketMessages.createdAt, staffName: users.name })
      .from(ticketMessages)
      .leftJoin(users, eq(users.id, ticketMessages.userId))
      .where(and(eq(ticketMessages.ticketId, ticket.id), eq(ticketMessages.internal, false)))
      .orderBy(asc(ticketMessages.id))
    const attachments = await db
      .select({ id: ticketAttachments.id, messageId: ticketAttachments.messageId, name: ticketAttachments.name, mime: ticketAttachments.mime, size: ticketAttachments.size })
      .from(ticketAttachments)
      .innerJoin(ticketMessages, eq(ticketMessages.id, ticketAttachments.messageId))
      .where(and(eq(ticketAttachments.ticketId, ticket.id), eq(ticketMessages.internal, false)))
    return c.json({ id: ticket.id, subject: ticket.subject, status: ticket.status, priority: ticket.priority, createdAt: ticket.createdAt, messages, attachments })
  })
  .get('/:id/files/:fileId', async (c) => {
    const ticket = await myTicket(c.get('account'), Number(c.req.param('id')))
    const [file] = await db
      .select({ path: ticketAttachments.path, name: ticketAttachments.name, mime: ticketAttachments.mime })
      .from(ticketAttachments)
      .innerJoin(ticketMessages, eq(ticketMessages.id, ticketAttachments.messageId))
      .where(and(eq(ticketAttachments.id, Number(c.req.param('fileId'))), eq(ticketAttachments.ticketId, ticket.id), eq(ticketMessages.internal, false)))
    if (!file) notFound('file')
    return sendStored(c, file.path, { name: file.name, mime: file.mime, inline: true })
  })
  // JSON { subject, body } or multipart (subject, body, files).
  .post('/', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
    const account = c.get('account')
    const isForm = (c.req.header('content-type') ?? '').startsWith('multipart/form-data')
    const raw = isForm ? await c.req.raw.clone().formData().then((f) => ({ subject: f.get('subject') })) : await c.req.raw.clone().json().catch(() => ({}))
    const head = newTicket.safeParse(raw)
    if (!head.success) throw new HTTPException(400, { message: 'subject: write what the problem is about' })
    const message = await readMessage(c.req)
    const ticket = await createTicket({ contactId: account.contactId, subject: head.data.subject, body: message.body, files: message.files, channel: 'portal', author: { kind: 'customer' } })
    return c.json({ id: ticket.id, subject: ticket.subject, status: ticket.status })
  })
  .post('/:id/messages', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
    const ticket = await myTicket(c.get('account'), Number(c.req.param('id')))
    const { body, files } = await readMessage(c.req)
    const m = await addMessage(ticket, { author: { kind: 'customer' }, body, files })
    return c.json({ id: m.id, author: m.author, body: m.body, createdAt: m.createdAt })
  })
  // The customer may only mark their ticket solved.
  .patch('/:id', async (c) => {
    const ticket = await myTicket(c.get('account'), Number(c.req.param('id')))
    const parsed = z.object({ status: z.literal('solved') }).safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success) throw new HTTPException(400, { message: 'status: only "solved" can be set here' })
    const [row] = await db
      .update(tickets)
      .set({ status: nextStatus(ticket.status, 'solved'), solvedAt: new Date() })
      .where(eq(tickets.id, ticket.id))
      .returning(fields)
    return c.json(row)
  })
