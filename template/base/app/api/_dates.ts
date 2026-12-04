// Dates relative to today: list filters (?dueOnBefore=today, ?dueOnWithin=7d, ?overdue=dueOn), saved views
// (crmrails add view) and totals over a period (crmrails add total --period year). Usage:
//   .where(and(before(loans.dueOn, 'today'), eq(loans.status, 'out')))      // overdue
//   .where(within(certs.expiresOn, '30d'))                                    // today and the next 30 days
//   .where(inPeriod(hours.loggedOn, 'year'))                                  // this calendar year
// Words: today, week (its Monday), month, year (their first day), each with a shift (today+7d, today-30d, month+1mo,
// year-1y), a date 2026-05-01, or now. A date field (a whole day, no time) is stored as UTC midnight of its day; a moment
// (datetime, createdAt) is compared in APP_TZ: pass local = true for those columns.
import { z } from 'zod'
import { and, gte, lt, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { zoneMinutes } from './_report'

const DAY = 86_400_000
const WORD = /^(?:(today|week|month|year)(?:([+-]\d{1,4})(d|w|mo|y))?|now|(\d{4}-\d{2}-\d{2}))$/
const SPAN = /^(-?\d{1,4})(h|d|w|mo|y)$/

/** A day or a moment as list filters and views take it. In a URL an unescaped + arrives as a space: today 7d = today+7d. */
export const relDay = z
  .string()
  .transform((s) => s.trim().replace(/ (?=\d)/, '+'))
  .pipe(z.string().regex(WORD, 'write today, today+7d, today-30d, week, month, year, now or a date like 2026-05-01'))
/** A length for ?<date>Within=: 7d (today and the next 7 days), 2w, 1mo, -30d (the last 30 days and today); 12h counts from now. */
export const span = z.string().trim().regex(SPAN, 'write a length like 7d, 2w, 1mo or -30d')

export type Unit = 'week' | 'month' | 'year'

/** Today in APP_TZ (UTC without it), as 'YYYY-MM-DD'. */
export function today(now = new Date()): string {
  return new Date(now.getTime() + zoneMinutes(now) * 60_000).toISOString().slice(0, 10)
}

/** Day 'YYYY-MM-DD' moved by n days, weeks, months or years. */
export function shiftDay(day: string, n: number, unit: 'd' | 'w' | 'mo' | 'y'): string {
  const d = new Date(`${day}T00:00:00.000Z`)
  if (unit === 'd' || unit === 'w') d.setUTCDate(d.getUTCDate() + n * (unit === 'w' ? 7 : 1))
  else if (unit === 'mo') d.setUTCMonth(d.getUTCMonth() + n)
  else d.setUTCFullYear(d.getUTCFullYear() + n)
  return d.toISOString().slice(0, 10)
}

/** The first day of this week (Monday), month or year, as 'YYYY-MM-DD'. */
export function periodStart(unit: Unit, now = new Date()): string {
  const day = today(now)
  if (unit === 'year') return `${day.slice(0, 4)}-01-01`
  if (unit === 'month') return `${day.slice(0, 7)}-01`
  return shiftDay(day, -((new Date(`${day}T00:00:00.000Z`).getUTCDay() + 6) % 7), 'd')
}

/** The day a word names ('YYYY-MM-DD'), or null for 'now'. */
export function dayOf(word: string, now = new Date()): string | null {
  const m = WORD.exec(word.trim())
  if (!m) throw new Error(`not a day: ${word}`)
  if (m[4]) return m[4]
  if (!m[1]) return null
  const anchor = m[1] === 'today' ? today(now) : periodStart(m[1] as Unit, now)
  return m[2] ? shiftDay(anchor, Number(m[2]), m[3] as 'd' | 'w' | 'mo' | 'y') : anchor
}

/** The first moment of a day 'YYYY-MM-DD': UTC midnight for date fields, local midnight (APP_TZ) for moments. */
export function dayStart(day: string, local = false): Date {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) - (local ? zoneMinutes() * 60_000 : 0))
}

/** The first moment of the day a word names (now for 'now'). */
export function startOf(word: string, local = false, now = new Date()): Date {
  const day = dayOf(word, now)
  return day === null ? now : dayStart(day, local)
}

/** The first moment after the day a word names (now for 'now'). */
export function endOf(word: string, local = false, now = new Date()): Date {
  const day = dayOf(word, now)
  return day === null ? now : dayStart(shiftDay(day, 1, 'd'), local)
}

/** Before that day (before today = yesterday and earlier). */
export const before = (column: SQLiteColumn, word: string, local = false) => lt(column, startOf(word, local))
/** After that day (after today = tomorrow and later). */
export const after = (column: SQLiteColumn, word: string, local = false) => gte(column, endOf(word, local))
/** On that day or earlier. */
export const onOrBefore = (column: SQLiteColumn, word: string, local = false) => lt(column, endOf(word, local))
/** On that day or later. */
export const onOrAfter = (column: SQLiteColumn, word: string, local = false) => gte(column, startOf(word, local))
/** On that day. */
export const onDay = (column: SQLiteColumn, word: string, local = false) => and(onOrAfter(column, word, local), onOrBefore(column, word, local)) as SQL

/** Past: a date before today, a moment before now. */
export const overdue = (column: SQLiteColumn, local = false) => lt(column, local ? new Date() : startOf('today'))

/**
 * Today and the next n days (7d, 2w, 1mo), or the last n and today (-30d); hours (12h, -12h) count from now.
 * 0d is today only.
 */
export function within(column: SQLiteColumn, length: string, local = false): SQL {
  const m = SPAN.exec(length.trim())
  if (!m) throw new Error(`not a length: ${length}`)
  const n = Number(m[1])
  const unit = m[2] as 'h' | 'd' | 'w' | 'mo' | 'y'
  if (unit === 'h') {
    const now = Date.now()
    const other = now + n * 3_600_000
    return and(gte(column, new Date(Math.min(now, other))), lt(column, new Date(Math.max(now, other))))!
  }
  const day = today()
  const far = shiftDay(day, n, unit)
  const [from, to] = n >= 0 ? [day, far] : [far, day]
  return and(gte(column, dayStart(from, local)), lt(column, new Date(dayStart(to, local).getTime() + DAY)))!
}

/** This week, month or year (the whole calendar period, APP_TZ). */
export function inPeriod(column: SQLiteColumn, unit: Unit, local = false): SQL {
  const from = periodStart(unit)
  const to = shiftDay(from, 1, unit === 'week' ? 'w' : unit === 'month' ? 'mo' : 'y')
  return and(gte(column, dayStart(from, local)), lt(column, dayStart(to, local)))!
}
