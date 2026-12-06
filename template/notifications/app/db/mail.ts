// The outbox: every e-mail, Telegram message and SMS (app/api/_mail.ts writes each one here first, then delivers it).
// to: an e-mail address, a Telegram chat id or a phone number (+491701234567), by channel. kind: what it is about (notify()).
// status: queued → sending → sent | failed (tried again after 1, 2, 4, 8 minutes, 5 tries in all); logged = not sent on
// purpose (tests, or no provider for the channel); limited = an SMS over the daily limits, sent by e-mail instead.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const MAIL_STATUSES = ['queued', 'sending', 'sent', 'logged', 'failed', 'limited'] as const
export type MailStatus = (typeof MAIL_STATUSES)[number]

export const mailOutbox = sqliteTable(
  'mail_outbox',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    channel: text('channel').notNull().default('email'),
    kind: text('kind'),
    to: text('to').notNull(),
    subject: text('subject').notNull(),
    text: text('text').notNull(),
    html: text('html'),
    replyTo: text('reply_to'),
    headers: text('headers', { mode: 'json' }).$type<Record<string, string>>(),
    status: text('status', { enum: MAIL_STATUSES }).notNull().default('queued'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    // When a failed message is tried again (and how long a 'sending' one may take before it counts as lost).
    nextAt: integer('next_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
    sentAt: integer('sent_at', { mode: 'timestamp' }),
    // The service's own id of the sent message (Telegram's message_id), for questions to its support.
    providerId: text('provider_id'),
  },
  (t) => [index('mail_outbox_status').on(t.status), index('mail_outbox_to').on(t.channel, t.to)],
)
