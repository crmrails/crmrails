// Every delivery an incoming webhook (crmrails add hook) got, kept 30 days: what was stored, what was a repeat,
// what was refused and why. Admins read it on /#/hook-log; the receivers use it to store a repeated delivery once.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const HOOK_STATUSES = ['stored', 'duplicate', 'skipped', 'rejected'] as const

export const hookDeliveries = sqliteTable(
  'hook_deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    source: text('source').notNull(),
    // The delivery's id in the source ("id" in imports/<source>.json), else a hash of the body.
    deliveryKey: text('delivery_key').notNull(),
    status: text('status', { enum: HOOK_STATUSES }).notNull(),
    entity: text('entity').notNull(),
    rowId: integer('row_id'),
    error: text('error'),
    // The first 4000 characters of the body, to fix the mapping by.
    payload: text('payload').notNull(),
    ip: text('ip'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('hook_deliveries_key').on(t.source, t.deliveryKey), index('hook_deliveries_created').on(t.createdAt)],
)
