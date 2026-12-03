// Who changed what. Written by logActivity() (app/api/_activity.ts); generated endpoints call it on every change.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { organizations, users } from './auth'

export const activities = sqliteTable(
  'activities',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    entity: text('entity').notNull(), // singular name of what changed: 'deal', 'car'…
    entityId: integer('entity_id').notNull(),
    action: text('action', { enum: ['created', 'updated', 'deleted'] }).notNull(),
    summary: text('summary').notNull(),
    orgId: integer('org_id')
      .notNull()
      .references(() => organizations.id),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('activities_entity').on(t.entity, t.entityId), index('activities_org').on(t.orgId)],
)
