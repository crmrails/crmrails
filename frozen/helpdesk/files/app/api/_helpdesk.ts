// Helpdesk rules in one place: who gets a ticket, its due times, status moves, replies and e-mails.
// Endpoints (tickets.ts, portal-tickets.ts, helpdesk-inbound.ts) call these instead of writing tickets directly.
import type { HonoRequest } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { eq, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { SLA_MINUTES, contacts, ticketAttachments, ticketMessages, tickets, type TicketPriority, type TicketStatus } from '../db/schema'
import type { SessionUser } from './_guard'
import { assignMode, pickAssignee } from './_assign'
import { sendMail } from './_mail'
import { saveUpload, type Stored } from './_files'
import { logActivity } from './_crm'
import { t } from '../i18n'

/** The current time. Tests move it: clock.now = () => new Date(...) */
export const clock = { now: () => new Date() }

/** Due time `minutes` after `from`, in calendar minutes. Business hours would be a change here only. */
export function dueAt(from: Date, minutes: number) {
  return new Date(from.getTime() + minutes * 60_000)
}

/** Tickets that still need work (counted for round-robin assignment). */
export const openTickets = notInArray(tickets.status, ['solved', 'closed'])

const TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  new: ['open', 'pending', 'solved', 'closed'],
  open: ['pending', 'solved', 'closed'],
  pending: ['open', 'solved', 'closed'],
  solved: ['open', 'closed'],
  closed: [],
}

/** `to`, if a ticket may move there from `from`; otherwise 400. */
export function nextStatus(from: TicketStatus, to: TicketStatus): TicketStatus {
  if (from === to) return to
  if (!TRANSITIONS[from].includes(to)) throw new HTTPException(400, { message: `a ${from} ticket cannot become ${to}` })
  return to
}

export type SlaState = 'ok' | 'due_soon' | 'breached'

/** breached: a due time has passed; due_soon: less than 25% of a window is left. Solved and closed tickets are ok. */
export function slaState(
  t: { status: TicketStatus; createdAt: Date; firstResponseDueAt: Date; resolveDueAt: Date; firstRespondedAt: Date | null },
  now: Date = clock.now(),
): SlaState {
  if (t.status === 'solved' || t.status === 'closed') return 'ok'
  const windows = [t.resolveDueAt, ...(t.firstRespondedAt ? [] : [t.firstResponseDueAt])]
  let state: SlaState = 'ok'
  for (const due of windows) {
    const total = due.getTime() - new Date(t.createdAt).getTime()
    const left = due.getTime() - now.getTime()
    if (left < 0) return 'breached'
    if (left < total * 0.25) state = 'due_soon'
  }
  return state
}

export const MAX_FILES = 5
export const MAX_FILE_BYTES = 10 * 1024 * 1024
const FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf']

/** Save up to 5 files of 10 MB (images and PDF; .txt and .csv by extension). */
export async function saveFiles(files: File[]): Promise<Stored[]> {
  if (files.length > MAX_FILES) throw new HTTPException(400, { message: `at most ${MAX_FILES} files per message` })
  const out: Stored[] = []
  for (const f of files) out.push(await saveUpload(f, { area: 'tickets', maxBytes: MAX_FILE_BYTES, types: FILE_TYPES, extensions: ['.txt', '.csv'] }))
  return out
}

type Ticket = typeof tickets.$inferSelect
type Author = { kind: 'staff'; user: SessionUser } | { kind: 'customer' } | { kind: 'system' }

const appUrl = () => (process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '')

/** Open a ticket for a contact. The assignee comes from HELPDESK_ASSIGN (default contact-owner). */
export async function createTicket(input: {
  contactId: number
  subject: string
  body: string
  priority?: TicketPriority
  channel: Ticket['channel']
  author: Author
  externalId?: string | null
  files?: Stored[]
}): Promise<Ticket> {
  const [contact] = await db.select({ id: contacts.id, name: contacts.name, ownerId: contacts.ownerId }).from(contacts).where(eq(contacts.id, input.contactId))
  if (!contact) throw new HTTPException(404, { message: 'contact not found' })
  const assignee = await pickAssignee(assignMode(process.env.HELPDESK_ASSIGN, 'contact-owner'), { ownerColumn: tickets.ownerId, openWhere: openTickets, contactOwnerId: contact.ownerId })
  const now = clock.now()
  const priority = input.priority ?? 'normal'
  const ticket = await db.transaction(async (tx) => {
    const [t] = await tx
      .insert(tickets)
      .values({
        contactId: contact.id,
        ownerId: assignee.id,
        subject: input.subject,
        priority,
        channel: input.channel,
        firstResponseDueAt: dueAt(now, SLA_MINUTES[priority].first),
        resolveDueAt: dueAt(now, SLA_MINUTES[priority].resolve),
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    const [m] = await tx
      .insert(ticketMessages)
      .values({ ticketId: t.id, author: input.author.kind, userId: input.author.kind === 'staff' ? input.author.user.id : null, body: input.body, externalId: input.externalId ?? null, createdAt: now })
      .returning()
    for (const f of input.files ?? []) await tx.insert(ticketAttachments).values({ ticketId: t.id, messageId: m.id, ...f })
    return t
  })
  await logActivity(input.author.kind === 'staff' ? input.author.user : assignee, 'contact', contact.id, 'updated', `ticket #${ticket.id} opened: ${ticket.subject}`)
  if (input.author.kind !== 'staff' || input.author.user.id !== assignee.id) {
    await sendMail({
      to: assignee.email,
      subject: t('New ticket #{id}: {subject}', { id: ticket.id, subject: ticket.subject }),
      text: `${t('{name} — {priority} priority.', { name: contact.name, priority: t(priority) })}\n\n${input.body}\n\n${appUrl()}/#/tickets/${ticket.id}`,
    })
  }
  return ticket
}

/**
 * Add a message. A first public staff reply sets firstRespondedAt and moves new → open; a customer reply
 * reopens pending or solved tickets. A public staff reply is e-mailed to the contact.
 */
export async function addMessage(
  ticket: Ticket,
  input: { author: Author; body: string; internal?: boolean; externalId?: string | null; files?: Stored[] },
): Promise<typeof ticketMessages.$inferSelect> {
  if (ticket.status === 'closed') throw new HTTPException(400, { message: 'this ticket is closed; open a new one' })
  const internal = input.author.kind === 'staff' && !!input.internal
  const now = clock.now()
  const change: Partial<typeof tickets.$inferInsert> = { updatedAt: now }
  if (input.author.kind === 'staff' && !internal) {
    if (!ticket.firstRespondedAt) change.firstRespondedAt = now
    if (ticket.status === 'new') change.status = 'open'
  }
  if (input.author.kind === 'customer' && (ticket.status === 'pending' || ticket.status === 'solved')) {
    change.status = 'open'
    change.solvedAt = null
  }
  const message = await db.transaction(async (tx) => {
    const [m] = await tx
      .insert(ticketMessages)
      .values({ ticketId: ticket.id, author: input.author.kind, userId: input.author.kind === 'staff' ? input.author.user.id : null, body: input.body, internal, externalId: input.externalId ?? null, createdAt: now })
      .returning()
    for (const f of input.files ?? []) await tx.insert(ticketAttachments).values({ ticketId: ticket.id, messageId: m.id, ...f })
    await tx.update(tickets).set(change).where(eq(tickets.id, ticket.id))
    return m
  })
  if (input.author.kind === 'staff' && !internal) {
    const [contact] = await db.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, ticket.contactId))
    if (contact?.email) {
      await sendMail({
        to: contact.email,
        subject: `[#${ticket.id}] ${ticket.subject}`,
        text: `${input.body}\n\n—\n${t('Reply to this e-mail or open {url}', { url: `${appUrl()}/#/portal/tickets/${ticket.id}` })}`,
        replyTo: process.env.HELPDESK_REPLY_TO || undefined,
      })
    }
  }
  return message
}

const messageInput = z.object({ body: z.string().trim().min(1).max(20000), internal: z.boolean().optional() })

/**
 * A message from a JSON body ({ body, internal? }) or a multipart form (body, internal=true|false, files).
 * Call it after the access check: files are written to disk here.
 */
export async function readMessage(req: HonoRequest): Promise<{ body: string; internal: boolean; files: Stored[] }> {
  let raw: unknown
  let files: File[] = []
  if ((req.header('content-type') ?? '').startsWith('multipart/form-data')) {
    const form = await req.parseBody({ all: true })
    files = [form.files ?? []].flat().filter((f): f is File => f instanceof File && f.size > 0)
    raw = { body: typeof form.body === 'string' ? form.body : '', internal: form.internal === 'true' }
  } else {
    raw = await req.json().catch(() => ({}))
  }
  const parsed = messageInput.safeParse(raw)
  if (!parsed.success) throw new HTTPException(400, { message: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') })
  return { body: parsed.data.body, internal: !!parsed.data.internal, files: await saveFiles(files) }
}
