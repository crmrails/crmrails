// A month of rows that have a date (crmrails add calendar): <MonthCalendar month={month} onMonth={setMonth} kind="datetime" items={...} />.
// The pages that use it read the entity's own list (GET /api/<plural>?<field>From=…&<field>To=…), owner filter included.
import { Button, Icon, fromLocalInput, toLocalInput } from './kit'
import { LOCALE, WEEK_START, t } from '../i18n'

export type CalendarItem = { id: number | string; at: string | number | Date; label: string; href: string; note?: string }

const pad = (n: number) => String(n).padStart(2, '0')
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/**
 * The first and the last moment of the month, as the list's <field>From / <field>To take them. A date field holds a whole
 * day stored at 00:00 UTC, so its month is counted in UTC; a moment (datetime) in the app's time zone (APP_TZ).
 */
export function monthRange(month: Date, kind: 'date' | 'datetime') {
  const y = month.getFullYear()
  const m = month.getMonth()
  if (kind === 'date') return { from: new Date(Date.UTC(y, m, 1)).toISOString(), to: new Date(Date.UTC(y, m + 1, 1) - 1).toISOString() }
  const first = (yy: number, mm: number) => fromLocalInput(`${yy + Math.floor(mm / 12)}-${pad((mm % 12) + 1)}-01T00:00`)
  return { from: first(y, m), to: new Date(Date.parse(first(y, m + 1)) - 1).toISOString() }
}

/** The day an item falls on: a date by its UTC day (see monthRange), a moment by its day in the app's time zone. */
function dayOfItem(at: string | number | Date, kind: 'date' | 'datetime') {
  const d = new Date(at)
  return kind === 'date' ? `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` : toLocalInput(d).slice(0, 10)
}

/** Weeks from WEEK_START (app/i18n.ts: Monday unless the locale given at create or lang starts weeks on Sunday, as en-US and pt-BR do), the days of the next and previous month greyed; `more` says the month has more rows than were loaded. */
export function MonthCalendar({ month, onMonth, items, kind, more = false }: { month: Date; onMonth: (month: Date) => void; items: CalendarItem[]; kind: 'date' | 'datetime'; more?: boolean }) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1)
  const lead = (first.getDay() - (WEEK_START % 7) + 7) % 7
  const start = new Date(first.getFullYear(), first.getMonth(), 1 - lead)
  const weeks = Math.ceil((lead + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7)
  const days = Array.from({ length: weeks * 7 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i))
  const byDay = new Map<string, CalendarItem[]>()
  for (const item of items) {
    const key = dayOfItem(item.at, kind)
    byDay.set(key, [...(byDay.get(key) ?? []), item])
  }
  const today = toLocalInput(new Date()).slice(0, 10)
  const shift = (n: number) => onMonth(new Date(month.getFullYear(), month.getMonth() + n, 1))
  return (
    <div className="cr-stack">
      <div className="cr-row">
        <Button type="button" variant="secondary" size="sm" onClick={() => shift(-1)} aria-label={t('Previous month')}>
          <Icon name="chevron-left" />
        </Button>
        <Button type="button" variant="secondary" size="sm" onClick={() => shift(1)} aria-label={t('Next month')}>
          <Icon name="chevron-right" />
        </Button>
        <h2 className="cr-h2" style={{ minWidth: 160 }}>
          {month.toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' })}
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={() => onMonth(new Date())}>
          {t('Today')}
        </Button>
      </div>
      {more && <p className="cr-muted">{t('This month has more rows than are shown; narrow the list with its filters')}</p>}
      <div className="cr-cal-wrap">
        <div className="cr-cal">
          {days.slice(0, 7).map((d) => (
            <div key={`head-${d.getDay()}`} className="cr-cal__dow">
              {d.toLocaleDateString(LOCALE, { weekday: 'short' })}
            </div>
          ))}
          {days.map((d) => {
            const key = dayKey(d)
            return (
              <div key={key} className={`cr-cal__cell${d.getMonth() !== month.getMonth() ? ' cr-cal__cell--out' : ''}`}>
                <span className="cr-cal-day" aria-current={key === today ? 'date' : undefined}>
                  {d.getDate()}
                </span>
                {(byDay.get(key) ?? []).map((item) => (
                  <a key={item.id} href={item.href} className="cr-event" title={item.note ? `${item.label} · ${item.note}` : item.label}>
                    {item.label}
                    {item.note && <span> · {item.note}</span>}
                  </a>
                ))}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
