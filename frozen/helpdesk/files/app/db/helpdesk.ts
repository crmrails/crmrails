// Helpdesk: customer tickets on the CRM's contacts. ownerId is the assignee: managers see the tickets
// assigned to them, admins see all. Messages and attachments belong to a ticket and go with it.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { users } from './auth'
import { contacts } from './crm'

export const TICKET_STATUSES = ['new', 'open', 'pending', 'solved', 'closed'] as const
export type TicketStatus = (typeof TICKET_STATUSES)[number]
export const TICKET_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
export type TicketPriority = (typeof TICKET_PRIORITIES)[number]
export const TICKET_CHANNELS = ['staff', 'portal', 'email', 'form'] as const
export const MESSAGE_AUTHORS = ['staff', 'customer', 'system'] as const

/**
 * Service levels in CALENDAR minutes (nights and weekends count): time to the first staff reply and to solved.
 * For business hours change dueAt() in app/api/_helpdesk.ts; this table stays the same.
 */
export const SLA_MINUTES: Record<TicketPriority, { first: number; resolve: number }> = {
  urgent: { first: 60, resolve: 240 },
  high: { first: 240, resolve: 1440 },
  normal: { first: 480, resolve: 2880 },
  low: { first: 1440, resolve: 7200 },
}

const createdAt = () =>
  integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())

export const tickets = sqliteTable(
  'tickets',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'restrict' }),
    // The assignee.
    ownerId: integer('owner_id')
      .notNull()
      .references(() => users.id),
    subject: text('subject').notNull(),
    status: text('status', { enum: TICKET_STATUSES }).notNull().default('new'),
    priority: text('priority', { enum: TICKET_PRIORITIES }).notNull().default('normal'),
    channel: text('channel', { enum: TICKET_CHANNELS }).notNull().default('staff'),
    firstResponseDueAt: integer('first_response_due_at', { mode: 'timestamp' }).notNull(),
    resolveDueAt: integer('resolve_due_at', { mode: 'timestamp' }).notNull(),
    firstRespondedAt: integer('first_responded_at', { mode: 'timestamp' }),
    solvedAt: integer('solved_at', { mode: 'timestamp' }),
    createdAt: createdAt(),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => [index('tickets_owner').on(t.ownerId), index('tickets_contact').on(t.contactId), index('tickets_status').on(t.status)],
)

export const ticketMessages = sqliteTable(
  'ticket_messages',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ticketId: integer('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    author: text('author', { enum: MESSAGE_AUTHORS }).notNull(),
    userId: integer('user_id').references(() => users.id),
    body: text('body').notNull(),
    // Internal notes are for staff only: never selected by a portal query.
    internal: integer('internal', { mode: 'boolean' }).notNull().default(false),
    // Message-ID of an e-mail that created this message (duplicates are ignored).
    externalId: text('external_id').unique(),
    createdAt: createdAt(),
  },
  (t) => [index('ticket_messages_ticket').on(t.ticketId)],
)

export const ticketAttachments = sqliteTable(
  'ticket_attachments',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ticketId: integer('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    messageId: integer('message_id')
      .notNull()
      .references(() => ticketMessages.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    path: text('path').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('ticket_attachments_ticket').on(t.ticketId)],
)
