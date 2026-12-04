// What the scheduler did (app/jobs/_scheduler.ts). Written by the first `crmrails add reminder` or `add job`.
// A job run and a reminder are claimed by inserting a row here before the work; the unique indexes make the second
// claim fail, so a restart, a slow tick or a second app process never runs a job twice for one moment or sends a reminder twice.
import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core'

export const jobRuns = sqliteTable(
  'job_runs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    job: text('job').notNull(),
    // The scheduled moment this run is for (not when it started).
    slot: integer('slot', { mode: 'timestamp' }).notNull(),
    startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp' }),
    // Set when run() threw; that moment is not run again.
    error: text('error'),
  },
  (t) => [uniqueIndex('job_runs_job_slot').on(t.job, t.slot)],
)

export const remindersSent = sqliteTable(
  'reminders_sent',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    reminder: text('reminder').notNull(),
    rowId: integer('row_id').notNull(),
    // The date the reminder is about (a deadline, a hearing): when it moves, the new date gets its own reminder.
    dueAt: integer('due_at', { mode: 'timestamp' }).notNull(),
    // The message in mail_outbox.
    mailId: integer('mail_id'),
    sentAt: integer('sent_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [uniqueIndex('reminders_sent_once').on(t.reminder, t.rowId, t.dueAt)],
)
