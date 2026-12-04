// Where each person gets notifications (crmrails add notifications; app/api/_notify.ts). person is 'user' (staff) or the
// kind of an outside account ('client'), personId the id in that table. Only the person changes their own row, from
// "Where to notify me"; the Telegram webhook sets the chat after "/start <code>", an SMS reply STOP sets smsStoppedAt.
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const NOTIFY_CHANNELS = ['email', 'telegram', 'sms'] as const
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number]

export const notifyContacts = sqliteTable(
  'notify_contacts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    person: text('person').notNull(),
    personId: integer('person_id').notNull(),
    // kind → channel, e.g. { reminder: 'telegram', booking: 'sms' }; a kind not listed goes by e-mail.
    choices: text('choices', { mode: 'json' }).$type<Record<string, NotifyChannel>>(),
    telegramChatId: text('telegram_chat_id'),
    // +491701234567; SMS go only to a number confirmed by a code (phoneVerifiedAt) that did not reply STOP.
    phone: text('phone'),
    phoneVerifiedAt: integer('phone_verified_at', { mode: 'timestamp' }),
    smsStoppedAt: integer('sms_stopped_at', { mode: 'timestamp' }),
    updatedAt: integer('updated_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex('notify_contacts_person').on(t.person, t.personId), index('notify_contacts_chat').on(t.telegramChatId), index('notify_contacts_phone').on(t.phone)],
)

// One-time codes: the "Connect Telegram" link (15 minutes) and the SMS that confirms a number (10 minutes, 5 tries).
// Only the SHA-256 of a code is stored.
export const NOTIFY_CODE_PURPOSES = ['telegram', 'phone'] as const

export const notifyCodes = sqliteTable(
  'notify_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    person: text('person').notNull(),
    personId: integer('person_id').notNull(),
    purpose: text('purpose', { enum: NOTIFY_CODE_PURPOSES }).notNull(),
    codeHash: text('code_hash').notNull(),
    phone: text('phone'),
    tries: integer('tries').notNull().default(0),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('notify_codes_code').on(t.codeHash), index('notify_codes_person').on(t.person, t.personId)],
)
