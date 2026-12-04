// Payments (crmrails add payments): one row per charge, i.e. what is owed for one row of a payable table (an invoice, a
// class pack, one month of a membership), and how it was paid. The status changes only by a verified provider webhook
// (app/api/pay.ts) or a staff "mark paid" of a manual payment; never by the page the payer comes back to.
import { sql } from 'drizzle-orm'
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { users } from './auth'
// crmrails:payments-imports

export const payments = sqliteTable(
  'payments',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // The paid row: its table (the export name, as in PAYABLE of app/api/_payable.ts) and id.
    paidTable: text('paid_table').notNull(),
    paidId: integer('paid_id').notNull(),
    // '' for a one-time charge or a package; '2026-12' for one month of a subscription.
    period: text('period').notNull().default(''),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull(),
    status: text('status', { enum: ['due', 'pending', 'paid', 'failed', 'refunded'] })
      .notNull()
      .default('due'),
    provider: text('provider').notNull().default('manual'),
    // The provider's id of the latest attempt (a checkout session), then of the payment itself.
    providerId: text('provider_id'),
    refundedCents: integer('refunded_cents').notNull().default(0),
    // Set when a provider reported something that does not match (another amount): the row stays unpaid.
    problem: text('problem'),
    // SHA-256 of the secret of the public pay link (/#/pay/<token>); the token itself is shown once.
    linkHash: text('link_hash').unique(),
    // The paid row's owner: managers see the payments of their own rows.
    ownerId: integer('owner_id')
      .notNull()
      .references(() => users.id),
    // Who pressed "Mark paid" / "Mark refunded" (manual payments).
    markedBy: integer('marked_by').references(() => users.id),
    // crmrails:payments-columns
    paidAt: integer('paid_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    index('payments_owner').on(t.ownerId),
    index('payments_row').on(t.paidTable, t.paidId),
    uniqueIndex('payments_provider_id').on(t.provider, t.providerId),
    // One charge per row and month of a subscription.
    uniqueIndex('payments_period').on(t.paidTable, t.paidId, t.period).where(sql`period <> ''`),
  ],
)

/** Every webhook delivery that was applied, once: a second delivery of the same event finds its key and changes nothing. */
export const paymentEvents = sqliteTable(
  'payment_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    provider: text('provider').notNull(),
    key: text('key').notNull(),
    paymentId: integer('payment_id').references(() => payments.id, { onDelete: 'set null' }),
    outcome: text('outcome').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex('payment_events_key').on(t.provider, t.key)],
)
