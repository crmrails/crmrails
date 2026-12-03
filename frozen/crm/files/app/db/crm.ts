// CRM tables. Every record has an owner; managers see only their own, admins see everything.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { users } from './auth'

export const DEAL_STAGES = ['lead', 'qualified', 'proposal', 'won', 'lost'] as const
export type DealStage = (typeof DEAL_STAGES)[number]

const id = () => integer('id').primaryKey({ autoIncrement: true })
const ownerId = () =>
  integer('owner_id')
    .notNull()
    .references(() => users.id)
const createdAt = () =>
  integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())

export const companies = sqliteTable(
  'companies',
  {
    id: id(),
    name: text('name').notNull(),
    website: text('website'),
    notes: text('notes'),
    ownerId: ownerId(),
    createdAt: createdAt(),
  },
  (t) => [index('companies_owner').on(t.ownerId)],
)

export const contacts = sqliteTable(
  'contacts',
  {
    id: id(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone'),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'set null' }),
    notes: text('notes'),
    ownerId: ownerId(),
    createdAt: createdAt(),
  },
  (t) => [index('contacts_owner').on(t.ownerId)],
)

export const deals = sqliteTable(
  'deals',
  {
    id: id(),
    title: text('title').notNull(),
    amountCents: integer('amount_cents').notNull().default(0),
    stage: text('stage', { enum: DEAL_STAGES }).notNull().default('lead'),
    contactId: integer('contact_id').references(() => contacts.id, { onDelete: 'set null' }),
    companyId: integer('company_id').references(() => companies.id, { onDelete: 'set null' }),
    ownerId: ownerId(),
    createdAt: createdAt(),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdateFn(() => new Date()),
  },
  (t) => [index('deals_owner').on(t.ownerId), index('deals_stage').on(t.stage)],
)

/** Who changed what. Written by the API on every create/update/delete/import. */
export const activities = sqliteTable(
  'activities',
  {
    id: id(),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    entity: text('entity').notNull(), // 'company', 'contact', 'deal', or any entity you add (e.g. 'car')
    entityId: integer('entity_id').notNull(),
    action: text('action', { enum: ['created', 'updated', 'deleted', 'imported'] }).notNull(),
    summary: text('summary').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('activities_created').on(t.createdAt)],
)
