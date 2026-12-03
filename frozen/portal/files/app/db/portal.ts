// Portal: accounts for customers (contacts), separate from staff users.
// A portal account belongs to exactly one contact and sees only rows with that contactId.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { users } from './auth'
import { contacts } from './crm'

export const REQUEST_STATUSES = ['new', 'in_progress', 'done'] as const
export type RequestStatus = (typeof REQUEST_STATUSES)[number]

const createdAt = () =>
  integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())

export const portalAccounts = sqliteTable('portal_accounts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  contactId: integer('contact_id')
    .notNull()
    .unique()
    .references(() => contacts.id, { onDelete: 'restrict' }),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  createdAt: createdAt(),
})

export const portalSessions = sqliteTable('portal_sessions', {
  id: text('id').primaryKey(),
  accountId: integer('account_id')
    .notNull()
    .references(() => portalAccounts.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
})

/** One-time invite links. Only the SHA-256 of the token is stored. */
export const portalInvites = sqliteTable('portal_invites', {
  tokenHash: text('token_hash').primaryKey(),
  contactId: integer('contact_id')
    .notNull()
    .references(() => contacts.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  usedAt: integer('used_at', { mode: 'timestamp' }),
})

/** Something a customer asked for. Staff see it through ownerId (the contact's owner when it was created). */
export const requests = sqliteTable(
  'requests',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'restrict' }),
    ownerId: integer('owner_id')
      .notNull()
      .references(() => users.id),
    title: text('title').notNull(),
    body: text('body'),
    status: text('status', { enum: REQUEST_STATUSES }).notNull().default('new'),
    createdAt: createdAt(),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => [index('requests_owner').on(t.ownerId), index('requests_contact').on(t.contactId)],
)
