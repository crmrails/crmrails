// Reminders and scheduled jobs, run inside the app process: server.ts calls startScheduler() (app/jobs/index.ts), which
// calls runDue() at start and then every minute. Written by the first `crmrails add reminder` or `add job`; rarely edited.
//
// Once only: a job run is claimed by a row of job_runs (job, moment) and a reminder by a row of reminders_sent (reminder,
// row id, date) before the work, under unique indexes (app/db/jobs.ts). A second tick, a restart or a second app process
// finds the row and skips. A run() that throws keeps its row with the error; that moment is not run again, and the error
// goes to the error log (app/api/_errors.ts), as does a reminder that fails.
// Missed moments: if the app was off, a job runs once for the latest moment it missed, not once for each.
// Times are local to APP_TZ (app/api/_zone.ts); moments are stored as UTC.
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { jobRuns, remindersSent } from '../db/schema'
import type { Mail } from '../api/_mail'
import { notify } from '../api/_notify'
import { recordError } from '../api/_errors'
import { logError } from '../api/_clean'
import { shownDay } from '../i18n'
import { addDays, localDate, localTime, weekday, zonedTime } from '../api/_zone'

export type Reminder = {
  /** Kept in reminders_sent with the row id and the date; renaming a reminder sends again the ones still pending. */
  name: string
  /** What it is about for notify() (app/api/_notify.ts): people may pick a channel per kind. Default 'reminder'. */
  kind?: string
  /** Rows whose reminder time has come, with the message to send (null when the row has no address to send to). */
  due: (now: Date) => Promise<{ rowId: number; dueAt: Date; mail: Mail | null }[]>
}

export type Job = {
  name: string
  /** '15m', '2h' (counted from local midnight), '1d', '1w' or '1mo'. */
  every: string
  /** Local time 'HH:MM' of a daily, weekly or monthly job (default 00:00). */
  at?: string
  /** Weekly: 1 (Monday) … 7; monthly: day 1 … 28. Default 1. */
  day?: number
  /** Moments before this one never run: the job was added then. */
  startsAt: Date
  /** The work. slot is the scheduled moment (the same for every retry of it); now is the clock of this run. */
  run: (ctx: { now: Date; slot: Date }) => void | Promise<void>
}

/** every → { n, unit }; throws on a value the scheduler cannot follow. */
function period(job: Job): { n: number; unit: 'm' | 'h' | 'd' | 'w' | 'mo' } {
  const m = job.every.match(/^(\d+)(m|h|d|w|mo)$/)
  const n = Number(m?.[1])
  const unit = m?.[2] as 'm' | 'h' | 'd' | 'w' | 'mo'
  const ok = m && n >= 1 && (unit === 'm' ? n <= 1440 : unit === 'h' ? n <= 24 : n === 1)
  if (!ok) throw new Error(`job ${job.name}: every "${job.every}" is not one of 15m, 2h, 1d, 1w, 1mo`)
  return { n, unit }
}

const minutesOf = (at = '00:00') => {
  const [h, m] = at.split(':').map(Number)
  return h * 60 + m
}

/** The day `day` (1-28) of the month that `date` ('YYYY-MM-DD') is in, moved by `months`. */
function monthDay(date: string, day: number, months: number) {
  const [y, m] = date.split('-').map(Number)
  const at = new Date(Date.UTC(y, m - 1 + months, day))
  return at.toISOString().slice(0, 10)
}

/** The latest scheduled moment of the job at or before `now`, in APP_TZ. */
export function latestSlot(job: Job, now: Date): Date {
  const { n, unit } = period(job)
  const today = localDate(now)
  if (unit === 'm' || unit === 'h') {
    const step = unit === 'm' ? n : n * 60
    const [h, min] = localTime(now).split(':').map(Number)
    return zonedTime(today, Math.floor((h * 60 + min) / step) * step)
  }
  const at = minutesOf(job.at)
  const day = job.day ?? 1
  const back = (date: string, earlier: string) => (zonedTime(date, at) <= now ? zonedTime(date, at) : zonedTime(earlier, at))
  if (unit === 'd') return back(today, addDays(today, -1))
  if (unit === 'w') {
    const start = addDays(today, -((weekday(today) - day + 7) % 7))
    return back(start, addDays(start, -7))
  }
  return back(monthDay(today, day, 0), monthDay(today, day, -1))
}

/** The scheduled moment after `slot`. */
export function nextSlot(job: Job, slot: Date): Date {
  const { n, unit } = period(job)
  const date = localDate(slot)
  if (unit === 'm' || unit === 'h') return latestSlot(job, new Date(slot.getTime() + (unit === 'm' ? n : n * 60) * 60_000))
  const at = minutesOf(job.at)
  if (unit === 'd') return zonedTime(addDays(date, 1), at)
  if (unit === 'w') return zonedTime(addDays(date, 7), at)
  return zonedTime(monthDay(date, job.day ?? 1, 1), at)
}

/** Run every job whose latest moment has not run yet. Returns how many ran. */
export async function runJobs(list: Job[], now = new Date()): Promise<number> {
  let ran = 0
  for (const job of list) {
    const slot = latestSlot(job, now)
    if (slot < job.startsAt) continue
    const [claimed] = await db.insert(jobRuns).values({ job: job.name, slot, startedAt: now }).onConflictDoNothing().returning({ id: jobRuns.id })
    if (!claimed) continue
    ran++
    try {
      await job.run({ now, slot })
      await db.update(jobRuns).set({ finishedAt: new Date() }).where(eq(jobRuns.id, claimed.id))
    } catch (e) {
      await db
        .update(jobRuns)
        .set({ finishedAt: new Date(), error: String((e as Error)?.message ?? e).slice(0, 500) })
        .where(eq(jobRuns.id, claimed.id))
      logError(`[jobs] ${job.name} failed for ${slot.toISOString()}:`, e)
      void recordError({ kind: 'job', place: job.name, error: e, detail: { slot: slot.toISOString() } })
    }
  }
  return ran
}

/**
 * Send every reminder that is due and not sent yet: the claim and the outbox row are written in one transaction.
 * mail.to is an address; notify() sends it the way that person chose (e-mail unless crmrails add notifications is in).
 */
export async function sendReminders(list: Reminder[], now = new Date()): Promise<number> {
  let sent = 0
  for (const reminder of list) {
    try {
      for (const item of await reminder.due(now)) {
        const mail = item.mail
        if (!mail) continue
        await db.transaction(async (tx) => {
          const [claimed] = await tx.insert(remindersSent).values({ reminder: reminder.name, rowId: item.rowId, dueAt: item.dueAt, sentAt: now }).onConflictDoNothing().returning({ id: remindersSent.id })
          if (!claimed) return
          const row = await notify(mail.to, { kind: reminder.kind ?? 'reminder', ...mail })
          if (row) await tx.update(remindersSent).set({ mailId: row.id }).where(eq(remindersSent.id, claimed.id))
          sent++
        })
      }
    } catch (e) {
      // One reminder that fails does not stop the others; it is tried again at the next tick.
      logError(`[jobs] reminder ${reminder.name} failed:`, e)
      void recordError({ kind: 'reminder', place: reminder.name, error: e })
    }
  }
  return sent
}

/** The moment as people read it in a message, in the app's language: 'May 1, 2026 09:30' (APP_TZ), or the day alone for a date field. */
export function shownAt(at: Date, { day = false }: { day?: boolean } = {}) {
  return day ? shownDay(at.toISOString().slice(0, 10)) : `${shownDay(localDate(at))} ${localTime(at)}`
}

/** A link to the record page when APP_URL is set in .env. */
export function recordLink(path: string) {
  const base = process.env.APP_URL?.replace(/\/$/, '')
  return base ? `${base}/#${path}` : ''
}
