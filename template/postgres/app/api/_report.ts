// Helpers for reports (crmrails add report): periods of a timestamp column, and the from/to of a period filter.
//   const key = periodOf(deals.closedOn, 'month')          // '2026-05'; day: '2026-05-01'; week: its Monday, '2026-04-27'
//   db.select({ key, value: sql<number>`coalesce(sum(${deals.amountCents}), 0)` }).from(deals).where(...).groupBy(key)
// A date field (no time) is stored as UTC midnight and is counted on its own day. A moment (datetime, createdAt) is
// counted on its day in APP_TZ when it is set (Europe/Moscow), else in UTC; the offset of today is used for the whole period.
import { sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'

export type Unit = 'day' | 'week' | 'month'
/** One bar or point of a report: key is the group ('2026-05', 'won', a linked id), label what people see, value the number. */
export type ReportRow = { key: string; label: string; value: number }

/** Minutes APP_TZ is ahead of UTC today (0 without APP_TZ). */
export function zoneMinutes(at = new Date()): number {
  const zone = process.env.APP_TZ
  if (!zone) return 0
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  )
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute))
  return Math.round((wall - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000)
}

/**
 * The day, week (its Monday) or month of a timestamp column, as text. local: the column holds moments (datetime,
 * createdAt), so the day is taken in APP_TZ; false for date fields.
 */
export function periodOf(column: PgColumn, unit: Unit, local = false): SQL<string> {
  // Only numbers and fixed words go into the SQL text here.
  const moment = sql`(${column} at time zone 'UTC' + ${sql.raw(`interval '${local ? zoneMinutes() : 0} minutes'`)})`
  if (unit === 'month') return sql<string>`to_char(${moment}, 'YYYY-MM')`
  if (unit === 'week') return sql<string>`to_char(date_trunc('week', ${moment}), 'YYYY-MM-DD')`
  return sql<string>`to_char(${moment}, 'YYYY-MM-DD')`
}

/** The first moment of day 'YYYY-MM-DD' (local: in APP_TZ). */
export function dayStart(day: string, local = false): Date {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - (local ? zoneMinutes() : 0) * 60_000)
}

/** The last moment of day 'YYYY-MM-DD' (local: in APP_TZ). */
export function dayEnd(day: string, local = false): Date {
  return new Date(dayStart(day, local).getTime() + 86_400_000 - 1)
}

/** The key of the period after `key`. */
function next(key: string, unit: Unit): string {
  if (unit === 'month') {
    const [y, m] = key.split('-').map(Number)
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
  }
  return new Date(Date.parse(`${key}T00:00:00.000Z`) + (unit === 'week' ? 7 : 1) * 86_400_000).toISOString().slice(0, 10)
}

/** The key of the period that day 'YYYY-MM-DD' falls in. */
export function periodOfDay(day: string, unit: Unit): string {
  if (unit === 'month') return day.slice(0, 7)
  if (unit === 'day') return day
  const d = new Date(`${day}T00:00:00.000Z`)
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10)
}

/** At most this many periods are filled in; a longer span is shown as the periods that have rows. */
const MAX_PERIODS = 1000

/**
 * Every period from the first to the last (or from `from` to `to`, days 'YYYY-MM-DD'), 0 where nothing was:
 * a line over time then has no false jumps. Rows must be sorted by key.
 */
export function fillPeriods(rows: ReportRow[], unit: Unit, from?: string, to?: string): ReportRow[] {
  const known = rows.filter((r) => r.key)
  if (!known.length && (!from || !to)) return rows
  const first = from ? periodOfDay(from, unit) : known[0].key
  const last = to ? periodOfDay(to, unit) : known[known.length - 1].key
  const byKey = new Map(rows.map((r) => [r.key, r]))
  const out: ReportRow[] = []
  for (let k = first; k <= last; k = next(k, unit)) {
    if (out.length >= MAX_PERIODS) return rows
    out.push(byKey.get(k) ?? { key: k, label: k, value: 0 })
  }
  // Rows outside from/to cannot come from the query; keep any that do (a hand-edited filter) rather than hide them.
  return [...out, ...rows.filter((r) => r.key && (r.key < first || r.key > last))]
}
