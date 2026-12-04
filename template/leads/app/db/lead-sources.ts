// Where each lead came from: one row per record created by a public form (crmrails add form / add embed) or an
// incoming webhook (crmrails add hook). Shown on the record's page to whoever may see the record.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const leadSources = sqliteTable(
  'lead_sources',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // The table the record is in (contacts) and its id.
    entity: text('entity').notNull(),
    rowId: integer('row_id').notNull(),
    // form:<path>, embed:<path> or hook:<source>
    via: text('via').notNull(),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content'),
    utmTerm: text('utm_term'),
    referrer: text('referrer'),
    page: text('page'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('lead_sources_row').on(t.entity, t.rowId)],
)
