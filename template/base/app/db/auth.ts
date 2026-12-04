import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const ROLES = ['admin', 'manager'] as const
export type Role = (typeof ROLES)[number]

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ROLES }).notNull().default('manager'),
  // Set when the person opened a link sent to this address (an invite, a password reset).
  emailVerifiedAt: integer('email_verified_at', { mode: 'timestamp' }),
  // Two-factor sign-in (app/api/account.ts): the authenticator app's secret, whether it is on, the time step of the
  // last code used (each code works once), and SHA-256 hashes of the recovery codes not used yet.
  totpSecret: text('totp_secret'),
  totpOn: integer('totp_on', { mode: 'boolean' }).notNull().default(false),
  totpLastStep: integer('totp_last_step'),
  recoveryCodes: text('recovery_codes', { mode: 'json' }).$type<string[]>(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
})

// One-time links sent by e-mail (app/api/_signin.ts): only the SHA-256 hash of the token is stored.
export const TOKEN_PURPOSES = ['reset', 'verify'] as const
export type TokenPurpose = (typeof TOKEN_PURPOSES)[number]

export const authTokens = sqliteTable(
  'auth_tokens',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    purpose: text('purpose', { enum: TOKEN_PURPOSES }).notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index('auth_tokens_user').on(t.userId)],
)

// People an admin invited: the account is created when they open the link and set a password.
export const invites = sqliteTable('invites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  email: text('email').notNull(),
  name: text('name').notNull(),
  role: text('role', { enum: ROLES }).notNull().default('manager'),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  usedAt: integer('used_at', { mode: 'timestamp' }),
  invitedBy: integer('invited_by')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})
