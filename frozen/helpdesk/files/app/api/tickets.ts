// Staff side of the helpdesk. ownerId is the assignee: every query keeps visibleTo(user, tickets.ownerId),
// so managers see the tickets assigned to them and admins see all. There is no DELETE: tickets are a record; close them.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, desc, eq, getTableColumns } from 'drizzle-orm'
import { db } from '../db/client'
import { SLA_MINUTES, TICKET_PRIORITIES, TICKET_STATUSES, contacts, ticketAttachments, ticketMessages, tickets, users } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body, query } from './_validate'
import { assertContact, logActivity, notFound, visibleTo } from './_crm'
import { sendStored } from './_files'
import { addMessage, clock, createTicket, dueAt, nextStatus, readMessage, slaState } from './_helpdesk'

const visibleRow = (user: SessionUser, id: number) => and(eq(tickets.id, id), visibleTo(user, tickets.ownerId))

async function visibleTicket(user: SessionUser, id: number) {
  const [row] = await db.select().from(tickets).where(visibleRow(user, id))
  if (!row) notFound('ticket')
  return row
}

const listQuery = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  contactId: z.coerce.number().int().optional(),
  sla: z.enum(['breached', 'due_soon']).optional(),
  mine: z.enum(['1']).optional(),
})

export const ticketRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', query(listQuery), async (c) => {
    const user = c.get('user')
    const q = c.req.valid('query')
    const rows = await db
      .select({ ...getTableColumns(tickets), contactName: contacts.name, assigneeName: users.name })
      .from(tickets)
      .innerJoin(contacts, eq(contacts.id, tickets.contactId))
      .innerJoin(users, eq(users.id, tickets.ownerId))
      .where(
        and(
          visibleTo(user, tickets.ownerId),
          q.status ? eq(tickets.status, q.status) : undefined,
          q.priority ? eq(tickets.priority, q.priority) : undefined,
          q.contactId === undefined ? undefined : eq(tickets.contactId, q.contactId),
          q.mine ? eq(tickets.ownerId, user.id) : undefined,
        ),
      )
      .orderBy(desc(tickets.id))
      .limit(500)
    const now = clock.now()
    const withSla = rows.map((t) => ({ ...t, sla: slaState(t, now) }))
    return c.json(q.sla ? withSla.filter((t) => t.sla === q.sla) : withSla)
  })
  // People a ticket can be assigned to.
  .get('/assignees', async (c) => c.json((await db.select({ id: users.id, name: users.name, role: users.role }).from(users).orderBy(asc(users.name)))))
  .get('/:id', async (c) => {
    const ticket = await visibleTicket(c.get('user'), Number(c.req.param('id')))
    const [contact] = await db.select({ id: contacts.id, name: contacts.name, email: contacts.email }).from(contacts).where(eq(contacts.id, ticket.contactId))
    const messages = await db
      .select({ ...getTableColumns(ticketMessages), userName: users.name })
      .from(ticketMessages)
      .leftJoin(users, eq(users.id, ticketMessages.userId))
      .where(eq(ticketMessages.ticketId, ticket.id))
      .orderBy(asc(ticketMessages.id))
    const attachments = await db
      .select({ id: ticketAttachments.id, messageId: ticketAttachments.messageId, name: ticketAttachments.name, mime: ticketAttachments.mime, size: ticketAttachments.size })
      .from(ticketAttachments)
      .where(eq(ticketAttachments.ticketId, ticket.id))
    return c.json({ ...ticket, sla: slaState(ticket), contact, messages, attachments })
  })
  .post(
    '/',
    body(z.object({ contactId: z.number().int(), subject: z.string().trim().min(1).max(300), body: z.string().trim().min(1).max(20000), priority: z.enum(TICKET_PRIORITIES).optional() })),
    async (c) => {
      const user = c.get('user')
      const data = c.req.valid('json')
      await assertContact(user, data.contactId)
      return c.json(await createTicket({ ...data, channel: 'staff', author: { kind: 'staff', user } }))
    },
  )
  .patch(
    '/:id',
    body(z.object({ status: z.enum(TICKET_STATUSES).optional(), priority: z.enum(TICKET_PRIORITIES).optional(), ownerId: z.number().int().optional() })),
    async (c) => {
      const user = c.get('user')
      const ticket = await visibleTicket(user, Number(c.req.param('id')))
      const data = c.req.valid('json')
      const now = clock.now()
      const change: Partial<typeof tickets.$inferInsert> = { updatedAt: now }
      const notes: string[] = []
      if (data.status && data.status !== ticket.status) {
        change.status = nextStatus(ticket.status, data.status)
        change.solvedAt = data.status === 'solved' ? now : data.status === 'closed' ? (ticket.solvedAt ?? now) : null
        notes.push(`status → ${data.status}`)
      }
      if (data.priority && data.priority !== ticket.priority) {
        change.priority = data.priority
        change.resolveDueAt = dueAt(ticket.createdAt, SLA_MINUTES[data.priority].resolve)
        if (!ticket.firstRespondedAt) change.firstResponseDueAt = dueAt(ticket.createdAt, SLA_MINUTES[data.priority].first)
        notes.push(`priority → ${data.priority}`)
      }
      if (data.ownerId !== undefined && data.ownerId !== ticket.ownerId) {
        // A manager sees only their own tickets (visibleTicket above), so they can hand over only those.
        const [target] = await db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, data.ownerId))
        if (!target) throw new HTTPException(400, { message: 'ownerId: no such user' })
        change.ownerId = target.id
        notes.push(`assigned to ${target.name}`)
      }
      const [row] = await db.update(tickets).set(change).where(eq(tickets.id, ticket.id)).returning()
      if (notes.length) await logActivity(user, 'contact', ticket.contactId, 'updated', `ticket #${ticket.id}: ${notes.join(', ')}`)
      return c.json(row)
    },
  )
  // JSON { body, internal? } or multipart (body, internal, up to 5 files of 10 MB).
  .post('/:id/messages', async (c) => {
    const user = c.get('user')
    const ticket = await visibleTicket(user, Number(c.req.param('id')))
    const input = await readMessage(c.req)
    return c.json(await addMessage(ticket, { author: { kind: 'staff', user }, ...input }))
  })
  .get('/:id/files/:fileId', async (c) => {
    const ticket = await visibleTicket(c.get('user'), Number(c.req.param('id')))
    const [file] = await db
      .select()
      .from(ticketAttachments)
      .where(and(eq(ticketAttachments.id, Number(c.req.param('fileId'))), eq(ticketAttachments.ticketId, ticket.id)))
    if (!file) notFound('file')
    return sendStored(c, file.path, { name: file.name, mime: file.mime, inline: true })
  })
