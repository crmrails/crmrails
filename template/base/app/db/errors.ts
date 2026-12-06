// What went wrong in the app, one row per kind of problem (app/api/_errors.ts writes it): the same error again only raises
// count and lastSeen. Admins read it on the Problems page (/#/problems), agents with `crmrails logs`. A message is cleaned
// before it is stored (no e-mail, phone, token or secret); request bodies are never stored. `crmrails help problems`.
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const PROBLEM_KINDS = ['request', 'job', 'reminder', 'mail', 'payment', 'start', 'background', 'slow-request', 'slow-query'] as const
export type ProblemKind = (typeof PROBLEM_KINDS)[number]
export const PROBLEM_LEVELS = ['error', 'warning'] as const

export const appErrors = sqliteTable(
  'errors',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // kind, place, error class, the message without numbers, the first line of the app's code in the stack (and the organization)
    fingerprint: text('fingerprint').notNull(),
    kind: text('kind', { enum: PROBLEM_KINDS }).notNull(),
    level: text('level', { enum: PROBLEM_LEVELS }).notNull().default('error'),
    // What failed: 'POST /api/deals/:id', a job's name, a channel ('email'), a payment provider
    place: text('place').notNull(),
    status: integer('status'),
    errorClass: text('error_class'),
    message: text('message').notNull(),
    // The lines of the stack in the app's own files: app/api/deals.ts:42
    stack: text('stack'),
    // Why, for the owner's text (app/problems.ts): 'key', 'refused', 'unreachable', 'signature'…
    cause: text('cause'),
    detail: text('detail', { mode: 'json' }).$type<Record<string, string | number>>(),
    count: integer('count').notNull().default(1),
    // Who it happened to: roles ('manager', 'visitor', an account kind) and up to 20 user ids
    roles: text('roles', { mode: 'json' }).$type<string[]>(),
    userIds: text('user_ids', { mode: 'json' }).$type<number[]>(),
    // The organization of the person it happened to (apps with organizations); null: the whole app
    orgId: integer('org_id'),
    release: text('release'),
    lastRelease: text('last_release'),
    firstSeen: integer('first_seen', { mode: 'timestamp' }).notNull(),
    lastSeen: integer('last_seen', { mode: 'timestamp' }).notNull(),
    // An admin marked it fixed; it opens again when it happens again
    fixedAt: integer('fixed_at', { mode: 'timestamp' }),
    // When the owner was told about it (a message for a new problem, then a daily digest)
    notifiedAt: integer('notified_at', { mode: 'timestamp' }),
  },
  (t) => [uniqueIndex('errors_fingerprint').on(t.fingerprint), index('errors_last_seen').on(t.lastSeen)],
)
