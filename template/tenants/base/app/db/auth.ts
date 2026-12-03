// Organizations: every user belongs to one, and every table of business data has orgId.
// Sign-up creates an organization and its first admin; admins add people to their own organization.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'

export const ROLES = ['admin', 'manager'] as const
export type Role = (typeof ROLES)[number]

export const organizations = sqliteTable('organizations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  // Names the organization in public links: /#/<form path>/<slug>.
  slug: text('slug').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // One account per e-mail in the whole app, so one organization per person.
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    // The role in the user's organization.
    role: text('role', { enum: ROLES }).notNull().default('manager'),
    orgId: integer('org_id')
      .notNull()
      .references(() => organizations.id),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index('users_org').on(t.orgId)],
)

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  userId: integer('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
})
