// Outgoing e-mail. sendMail (app/api/_mail.ts) writes every message here first, then delivers it.
// status: queued → sent | failed (retried up to 5 times); logged = not sent on purpose (tests, or no MAIL_PROVIDER).
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const MAIL_STATUSES = ['queued', 'sent', 'logged', 'failed'] as const
export type MailStatus = (typeof MAIL_STATUSES)[number]

export const mailOutbox = sqliteTable(
  'mail_outbox',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    to: text('to').notNull(),
    subject: text('subject').notNull(),
    text: text('text').notNull(),
    html: text('html'),
    replyTo: text('reply_to'),
    headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
    status: text('status', { enum: MAIL_STATUSES }).notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
    sentAt: integer('sent_at', { mode: 'timestamp' }),
  },
  (t) => [index('mail_outbox_status').on(t.status)],
)
