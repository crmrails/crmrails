// UI building blocks. Use these instead of writing new styled components; their look is app/ui/crmrails.css (cr- classes),
// changed with `crmrails theme`. More blocks (PageHeader, EmptyState, Alert, toast, Dialog, Menu, Icon…) are in ./blocks.
import { useCallback, useEffect, useState, type ChangeEvent, type ComponentType, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes, type ButtonHTMLAttributes } from 'react'
import type { Role } from '../db/auth'
import { CURRENCY, LANG, LOCALE, t } from '../i18n'
import { EmptyState, Icon, Skeleton, type IconName, type Tone } from './blocks'

export * from './blocks'

/**
 * A page of the app.
 * path — '/contacts', or with parameters '/contacts/:id' (read them with useParams() from ./App; never in the nav).
 * public: true — open to anyone without signing in, shown without navigation (forms for clients, booking, landing).
 * portal: true — for customer accounts of the portal pack, shown inside the portal, never to staff.
 * role — only users with this role see it. hidden — reachable by link but not in the navigation.
 * icon — its icon in the navigation (Icon names in ./icons); without one the shell picks one from the path.
 */
export type Page = { path: string; title: string; component: ComponentType; role?: Role; hidden?: boolean; public?: boolean; portal?: boolean; icon?: IconName }

/** '/contacts/:id' against '/contacts/5' → { id: '5' }; no match → null. Segments are compared one by one. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const want = pattern.split('/').filter(Boolean)
  const got = path.split('?')[0].split('/').filter(Boolean)
  if (want.length !== got.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < want.length; i++) {
    if (want[i].startsWith(':')) params[want[i].slice(1)] = decodeURIComponent(got[i])
    else if (want[i] !== got[i]) return null
  }
  return params
}

/** The first page whose path matches, with its params. */
export function findPage<P extends { path: string }>(list: P[], path: string): { page: P; params: Record<string, string> } | null {
  for (const page of list) {
    const params = matchPath(page.path, path)
    if (params) return { page, params }
  }
  return null
}

/** Link to a page: link('/contacts/:id', { id: 5 }) → '#/contacts/5'. */
export function link(path: string, params: Record<string, string | number> = {}) {
  return '#' + path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => encodeURIComponent(String(params[name] ?? '')))
}

/** What useQuery reloads after an action changed data (see changed()). */
const loaded = new Set<() => void>()

/**
 * Every list and record on the screen loads again: useAction calls it after an action succeeds, so a row changed by a
 * button (Mark paid, Done, Record payment…) never stays on the screen as it was. Call it yourself after a change made
 * outside useAction.
 */
export function changed() {
  for (const reload of [...loaded]) reload()
}

/** Load data once (and again when deps change, and after any action: changed()). `reload()` refetches. */
export function useQuery<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const reload = useCallback(() => {
    setLoading(true)
    load()
      .then((d) => {
        setData(d)
        setError(null)
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(reload, [reload])
  useEffect(() => {
    loaded.add(reload)
    return () => {
      loaded.delete(reload)
    }
  }, [reload])
  return { data, error, loading, reload }
}

/** Run an action (form submit, button) and keep its error to show; when it succeeds, what is on the screen loads again. */
export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (...args: A) => {
    setBusy(true)
    setError(null)
    try {
      await fn(...args)
      changed()
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    } finally {
      setBusy(false)
    }
  }
  return { run, error, busy }
}

/**
 * primary: the one main action of a screen; secondary: the others (Edit, Cancel, Export); ghost: quiet (in menus, toolbars);
 * danger: destructive. busy shows a spinner; icon puts an Icon before the text.
 */
export function Button({ variant = 'primary', size = 'md', icon, busy, children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' | 'md' | 'lg'; icon?: IconName; busy?: boolean }) {
  const cls = ['cr-btn', variant === 'secondary' ? '' : `cr-btn--${variant}`, size === 'md' ? '' : `cr-btn--${size}`, props.className ?? ''].filter(Boolean).join(' ')
  return (
    <button {...props} className={cls} aria-busy={busy || undefined} disabled={props.disabled || busy}>
      {busy ? <span className="cr-spinner" aria-hidden="true" /> : icon && <Icon name={icon} />}
      {children}
    </button>
  )
}

/** A text field; type="date" and type="datetime-local" become DayInput (the app's own date format, APP_TZ). */
export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  if (props.type === 'date' || props.type === 'datetime-local') return <DayInput {...props} />
  return <input {...props} className={`cr-input ${props.className ?? ''}`} />
}

export function Select({ options, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string | number; label: string }[] }) {
  return (
    <select {...props} className={`cr-select ${props.className ?? ''}`}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

/** A label above its input; help is one sentence under it, error replaces it in red. */
export function Field({ label, children, help, error, required }: { label: string; children: ReactNode; help?: string; error?: string | null; required?: boolean }) {
  return (
    <label className="cr-field">
      <span className="cr-label">
        {label}
        {required && <span className="cr-req">*</span>}
      </span>
      {children}
      {error ? (
        <span className="cr-error">
          <Icon name="circle-alert" />
          {error}
        </span>
      ) : (
        help && <span className="cr-help">{help}</span>
      )}
    </label>
  )
}

/** A flat panel with a title row; flush: no padding around the content (a table fills it). */
export function Card({ title, actions, children, flush = false }: { title?: string; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section className="cr-card">
      {(title || actions) && (
        <header className="cr-card__head">
          {title && <h2 className="cr-h2">{title}</h2>}
          <div className="cr-actions">{actions}</div>
        </header>
      )}
      <div className={flush ? 'cr-card__body cr-card__body--flush' : 'cr-card__body'}>{children}</div>
    </section>
  )
}

/** A status pill: always a word, the colour only helps. A status field's value: tone={stageTone(value, VALUES)}. */
export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: Tone }) {
  return <span className={tone === 'neutral' || tone === 'gray' ? 'cr-badge' : `cr-badge cr-badge--${tone}`}>{children}</span>
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  return error ? (
    <p className="cr-error" role="alert">
      <Icon name="circle-alert" />
      {error}
    </p>
  ) : null
}

/**
 * The fields of a form that are not filled in right (required and empty, not an e-mail, not a number), by their name, each
 * with a message in the app's language; focuses the first. With <form noValidate> they show under each field (Field error)
 * instead of the browser's bubbles in the browser's language:
 *   const found = invalidFields(e.currentTarget); setBad(found); if (Object.keys(found).length) return
 */
export function invalidFields(form: HTMLFormElement): Record<string, string> {
  const out: Record<string, string> = {}
  let first: HTMLElement | null = null
  for (const el of Array.from(form.elements) as (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[]) {
    if (!el.name || !el.willValidate || el.validity.valid) continue
    const v = el.validity
    out[el.name] = v.valueMissing ? t('Fill this in') : el.type === 'email' ? t('Enter an e-mail address, like name@example.com') : el.type === 'number' ? t('Enter a number') : t('Check this value')
    first ??= el
  }
  first?.focus()
  return out
}

/** A column of a Table; numeric: right-aligned with tabular figures (money, counts). */
export type Column<T> = { key: string; title: string; render: (row: T) => ReactNode; numeric?: boolean }

/**
 * Rows in a bordered box; while loading, grey bars; with no rows, `empty` and `emptyActions`. On a phone each row is a card
 * (every cell under its column's title), so row actions never sit past the edge; wider, the first column stays in view when
 * the table scrolls sideways. highlight: the id of a row just added (a short accent). cards={false}: scroll sideways instead.
 */
export function Table<T extends { id: number | string }>({ rows, columns, empty = t('Nothing here yet'), emptyText, emptyActions, highlight, cards = true }: { rows: T[] | undefined; columns: Column<T>[]; empty?: string; emptyText?: string; emptyActions?: ReactNode; highlight?: number | string | null; cards?: boolean }) {
  if (rows && !rows.length) {
    return (
      <div className="cr-table-wrap">
        <EmptyState title={empty} actions={emptyActions}>
          {emptyText}
        </EmptyState>
      </div>
    )
  }
  return (
    <div className="cr-table-wrap">
      <table className={cards ? 'cr-table cr-table--cards' : 'cr-table'}>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} className={c.numeric ? 'cr-cell-num' : undefined} scope="col">
                {c.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody aria-busy={!rows || undefined}>
          {!rows
            ? [0, 1, 2, 3, 4].map((i) => (
                <tr key={i}>
                  {columns.map((c, j) => (
                    <td key={c.key}>
                      <Skeleton width={j === 0 ? '70%' : '45%'} />
                    </td>
                  ))}
                </tr>
              ))
            : rows.map((r) => (
                <tr key={r.id} className={highlight != null && r.id === highlight ? 'cr-row-new' : undefined}>
                  {columns.map((c, j) => (
                    <td key={c.key} data-label={c.title} className={c.numeric ? 'cr-cell-num' : j === 0 ? 'cr-cell-title' : undefined}>
                      {c.render(r)}
                    </td>
                  ))}
                </tr>
              ))}
        </tbody>
      </table>
    </div>
  )
}

/** Page through a list: <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />; nothing when it all fits. */
export function Pager({ offset, limit, total, onMove }: { offset: number; limit: number; total: number | undefined; onMove: (offset: number) => void }) {
  if (!total || (offset === 0 && total <= limit)) return null
  const pages = Math.ceil(total / limit)
  const current = Math.floor(offset / limit)
  // The first, the last, and two around the current page; gaps as an ellipsis.
  const shown = [...new Set([0, current - 1, current, current + 1, pages - 1])].filter((p) => p >= 0 && p < pages).sort((a, b) => a - b)
  return (
    <nav className="cr-pager" aria-label={t('Pages')}>
      <span>{t('{from}–{to} of {total}', { from: Math.min(offset + 1, total), to: Math.min(offset + limit, total), total })}</span>
      <div className="cr-pager__pages">
        <button type="button" disabled={offset === 0} onClick={() => onMove(Math.max(0, offset - limit))} aria-label={t('Previous')}>
          <Icon name="chevron-left" />
        </button>
        {shown.map((p, i) => (
          <span key={p} style={{ display: 'contents' }}>
            {i > 0 && p - shown[i - 1] > 1 && <span aria-hidden="true">…</span>}
            <button type="button" aria-current={p === current ? 'page' : undefined} onClick={() => onMove(p * limit)}>
              {p + 1}
            </button>
          </span>
        ))}
        <button type="button" disabled={offset + limit >= total} onClick={() => onMove(offset + limit)} aria-label={t('Next')}>
          <Icon name="chevron-right" />
        </button>
      </div>
    </nav>
  )
}

/** Choices of a date filter on a list page: before today (?<date>Before=today), or a span (?<date>Within=7d, -30d). */
export function whenOptions() {
  return [
    { value: '', label: t('All') },
    { value: 'past', label: t('Before today') },
    { value: '0d', label: t('Today') },
    { value: '7d', label: t('Next 7 days') },
    { value: '30d', label: t('Next 30 days') },
    { value: '-30d', label: t('Last 30 days') },
  ]
}

/** Label/value pairs for a record page; an empty value shows as a dash. */
export function DetailList({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="cr-dl">
      {items.map((i) => (
        <div key={i.label} style={{ display: 'contents' }}>
          <dt>{i.label}</dt>
          <dd>{i.value === null || i.value === undefined || i.value === '' ? <span className="cr-empty-val">—</span> : i.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Tabs on a record page: <Tabs tabs={[{ key: 'deals', title: 'Deals', content: <DealsOf id={id} /> }]} />; count shows a number beside the title. */
export function Tabs({ tabs }: { tabs: { key: string; title: string; content: ReactNode; count?: number }[] }) {
  const [active, setActive] = useState(tabs[0]?.key)
  const current = tabs.find((tab) => tab.key === active) ?? tabs[0]
  return (
    <div>
      <div className="cr-tabs" role="tablist">
        {tabs.map((tab) => (
          <button key={tab.key} type="button" role="tab" id={`tab-${tab.key}`} aria-selected={tab === current} className="cr-tab" onClick={() => setActive(tab.key)}>
            {tab.title}
            {tab.count !== undefined && <span className="cr-count">{tab.count}</span>}
          </button>
        ))}
      </div>
      <div className="cr-tabpanel" role="tabpanel" aria-labelledby={current ? `tab-${current.key}` : undefined}>
        {current?.content}
      </div>
    </div>
  )
}

/** The currency money() uses when none is given: CURRENCY in app/i18n.ts (USD, EUR, RUB, BRL… by the app's language). */
export const DEFAULT_CURRENCY = CURRENCY

/** Format integer cents as money: money(12345) → '$123.45' (en) or '123,45 ₽' (ru). */
export function money(cents: number, currency = DEFAULT_CURRENCY) {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(cents / 100)
}

// ---- days and times ----
// A date field is a day with no time and no zone: 'YYYY-MM-DD' (the server keeps it as UTC midnight of that day), shown and
// written the same everywhere. A moment (datetime, createdAt) is shown and entered in the business's time zone, APP_TZ in
// .env (main.tsx reads it from /api/health before the first render); without APP_TZ, in the viewer's own zone.
let ZONE: string | undefined

/** Read APP_TZ from the server once, before the first render (main.tsx). */
export async function loadTimeZone() {
  try {
    const health = (await (await fetch('/api/health')).json()) as { tz?: string }
    if (health.tz) {
      new Intl.DateTimeFormat('en-US', { timeZone: health.tz })
      ZONE = health.tz
    }
  } catch {}
}

/** The time zone times are shown in: APP_TZ, or the viewer's when the app has none. */
export const timeZone = () => ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone

/** One way of writing a day in the whole app (tables, forms, print): LOCALE's numeric date, e.g. 12/05/2026 or 05.12.2026. */
const DAY: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' }
const pad = (n: number) => String(n).padStart(2, '0')

/** 'YYYY-MM-DD' of a date field (a day, or the UTC midnight the server keeps it as); null for a moment. */
export function dayOnly(d: string | number | Date | null | undefined): string | null {
  if (d == null || d === '' || Number.isNaN(new Date(d).getTime())) return null
  const text = typeof d === 'string' ? d : new Date(d).toISOString()
  return /^\d{4}-\d{2}-\d{2}(T00:00:00(\.000)?Z)?$/.test(text) ? text.slice(0, 10) : null
}

/** Wall-clock parts of a moment in the app's time zone. */
function wall(at: Date) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(at).map((p) => [p.type, p.value]))
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), h: Number(parts.hour) % 24, min: Number(parts.minute) }
}

/** A day: date(row.dueOn) → '12/05/2026' (en) or '05.12.2026' (ru); a moment (createdAt) → its day in APP_TZ. */
export function date(d: string | number | Date) {
  const day = dayOnly(d)
  if (day) return new Intl.DateTimeFormat(LOCALE, { ...DAY, timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))
  return Number.isNaN(new Date(d).getTime()) ? '' : new Intl.DateTimeFormat(LOCALE, { ...DAY, timeZone: ZONE }).format(new Date(d))
}

/** A day and time in the app's time zone (APP_TZ): dateTime(row.startsAt) → '12/05/2026, 10:00 AM'. */
export function dateTime(d: string | number | Date) {
  return Number.isNaN(new Date(d).getTime()) ? '' : new Intl.DateTimeFormat(LOCALE, { ...DAY, hour: '2-digit', minute: '2-digit', timeZone: ZONE }).format(new Date(d))
}

/** A Date (or ISO string) as the value of a datetime-local input, 'YYYY-MM-DDTHH:mm', in the app's time zone. */
export function toLocalInput(d: string | number | Date | null | undefined) {
  if (d == null || d === '' || Number.isNaN(new Date(d).getTime())) return ''
  const w = wall(new Date(d))
  return `${w.y}-${pad(w.m)}-${pad(w.d)}T${pad(w.h)}:${pad(w.min)}`
}

/** The value of a datetime-local input ('YYYY-MM-DDTHH:mm', the app's time zone) as an ISO string for the server. */
export function fromLocalInput(value: string) {
  const [y, m, d, h = 0, min = 0] = value.split(/[-T:]/).map(Number)
  const local = Date.UTC(y, m - 1, d, h, min)
  // The zone's offset at that moment (twice: a guess near a daylight-saving change can be an hour off).
  const offset = (at: number) => {
    const w = wall(new Date(at))
    return Date.UTC(w.y, w.m - 1, w.d, w.h, w.min) - Math.floor(at / 60_000) * 60_000
  }
  let at = local - offset(local)
  at = local - offset(at)
  return new Date(at).toISOString()
}

/** The order of day, month and year in LOCALE, and what separates them (from a sample day). */
function dayPattern() {
  const parts = new Intl.DateTimeFormat(LOCALE, { ...DAY, timeZone: 'UTC' }).formatToParts(new Date(Date.UTC(2026, 11, 31)))
  return parts.filter((p) => p.type === 'day' || p.type === 'month' || p.type === 'year').map((p) => p.type as string)
}

/** How a day is written, in letters of the app's language: MM/DD/YYYY, ДД.ММ.ГГГГ, TT.MM.JJJJ… (the hint of an empty field). */
const LETTERS: Record<string, [string, string, string]> = { en: ['DD', 'MM', 'YYYY'], ru: ['ДД', 'ММ', 'ГГГГ'], es: ['dd', 'mm', 'aaaa'], de: ['TT', 'MM', 'JJJJ'], pt: ['dd', 'mm', 'aaaa'], fr: ['jj', 'mm', 'aaaa'] }
export function dayHint() {
  const [d, m, y] = LETTERS[LANG] ?? LETTERS.en
  return new Intl.DateTimeFormat(LOCALE, { ...DAY, timeZone: 'UTC' })
    .formatToParts(new Date(Date.UTC(2026, 11, 31)))
    .map((p) => (p.type === 'day' ? d : p.type === 'month' ? m : p.type === 'year' ? y : p.value))
    .join('')
}

/** A day typed as the app writes it (12/31/2026, 31.12.2026; also 2026-12-31) → 'YYYY-MM-DD'; '' when empty, null when not a day. */
export function parseDay(text: string): string | null {
  const s = text.trim()
  if (!s) return ''
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  const nums = iso ? null : s.split(/\D+/).filter(Boolean).map(Number)
  if (!iso && nums?.length !== 3) return null
  const at = (type: string) => nums![dayPattern().indexOf(type)]
  let [y, m, d] = iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : [at('year'), at('month'), at('day')]
  if (y < 100) y += 2000
  const x = new Date(Date.UTC(y, m - 1, d))
  if (x.getUTCFullYear() !== y || x.getUTCMonth() !== m - 1 || x.getUTCDate() !== d) return null
  return `${y}-${pad(m)}-${pad(d)}`
}

/**
 * A date field in the app's own format (the one tables use), with a calendar button. value and onChange carry
 * 'YYYY-MM-DD' (type="date") or 'YYYY-MM-DDTHH:mm' in APP_TZ (type="datetime-local"), as a native input would.
 */
export function DayInput({ type, value, onChange, min, max, step, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  const withTime = type === 'datetime-local'
  const full = String(value ?? '')
  const day = full.slice(0, 10)
  const time = withTime ? full.slice(11, 16) : ''
  const [text, setText] = useState(day ? date(day) : '')
  const [native, setNative] = useState<HTMLInputElement | null>(null)
  // A value set from outside (a reset form, an edit that opens) shows in the field.
  useEffect(() => {
    if (parseDay(text) !== day) setText(day ? date(day) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day])
  const send = (nextDay: string, nextTime: string) => {
    const v = withTime ? (nextDay ? `${nextDay}T${nextTime || '00:00'}` : '') : nextDay
    onChange?.({ target: { value: v }, currentTarget: { value: v } } as unknown as ChangeEvent<HTMLInputElement>)
  }
  const typed = (e: ChangeEvent<HTMLInputElement>) => {
    setText(e.target.value)
    const parsed = parseDay(e.target.value)
    e.target.setCustomValidity(parsed === null ? t('Write a date like {example}', { example: date('2026-12-31') }) : '')
    if (parsed !== null) send(parsed, time)
  }
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-1)', alignItems: 'center', width: '100%', minWidth: 0 }}>
      <span style={{ display: 'flex', gap: 'var(--space-1)', alignItems: 'center', flex: '1 1 9em', minWidth: 0, position: 'relative' }}>
        <input {...props} type="text" inputMode="numeric" autoComplete="off" placeholder={props.placeholder ?? dayHint()} value={text} onChange={typed} className={`cr-input ${props.className ?? ''}`} style={{ flex: '1 1 auto', width: 'auto', ...props.style }} />
        <input ref={setNative} type="date" tabIndex={-1} aria-hidden="true" value={day} min={typeof min === 'string' ? min.slice(0, 10) : undefined} max={typeof max === 'string' ? max.slice(0, 10) : undefined} onChange={(e) => send(e.target.value, time)} style={{ position: 'absolute', left: 0, bottom: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none', border: 0, padding: 0 }} />
        <Button type="button" variant="ghost" size="sm" icon="calendar" aria-label={t('Pick a date')} title={t('Pick a date')} disabled={props.disabled} onClick={() => (native?.showPicker ? native.showPicker() : native?.focus())} />
      </span>
      {withTime && <input type="time" className="cr-input" style={{ flex: '1 1 6em', width: 'auto' }} value={time} disabled={props.disabled} required={props.required} aria-label={t('Time')} onChange={(e) => send(day, e.target.value)} />}
    </span>
  )
}

/** A stored file: an image shows as a small preview, anything else as a link with its name. href is the API route that checks access. */
export function FileLink({ href, file, more = 0 }: { href: string; file: { name: string; mime: string }; more?: number }) {
  return (
    <span className="cr-row">
      {file.mime.startsWith('image/') ? (
        <a href={href} target="_blank" rel="noreferrer">
          <img className="cr-file-img" src={href} alt={file.name} />
        </a>
      ) : (
        <a className="cr-file" href={href}>
          <Icon name="file-text" />
          {file.name}
        </a>
      )}
      {more > 0 && <span className="cr-muted">+{more}</span>}
    </span>
  )
}

/** The files of one field on a record page: each file (images as a preview) with Remove, and a picker that uploads at once. */
export function FileField({ files, href, accept, onUpload, onRemove, error }: { files: { name: string; mime: string }[]; href: (n: number) => string; accept?: string; onUpload?: (file: File) => void; onRemove?: (n: number) => void; error?: string | null }) {
  return (
    <div className="cr-col">
      {files.map((file, n) => (
        <div key={n} className="cr-row">
          <FileLink href={href(n)} file={file} />
          {onRemove && (
            <Button type="button" variant="ghost" size="sm" icon="trash-2" onClick={() => onRemove(n)}>
              {t('Remove')}
            </Button>
          )}
        </div>
      ))}
      {onUpload && (
        <label className="cr-btn cr-btn--sm" style={{ width: 'max-content' }}>
          <Icon name="upload" />
          {t('Upload a file')}
          <input
            type="file"
            className="cr-sr"
            accept={accept}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) onUpload(file)
            }}
          />
        </label>
      )}
      <ErrorText error={error} />
    </div>
  )
}

/**
 * A download link for a list's export, with the filters the list shows:
 * <a className="cr-btn" href={exportLink('/api/cars/export', filterQuery, 'xlsx')}>{t('Excel')}</a>
 */
export function exportLink(path: string, query: Record<string, string | undefined>, format: 'csv' | 'xlsx') {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') params.set(k, v)
  params.set('format', format)
  return `${path}?${params}`
}

/** A day as the date inputs and report APIs take it: 2026-05-01, in the viewer's time zone. */
export function dayOf(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Ready-made periods for a report's from/to filter: this month, last month, this year, all time. */
export function periodPresets() {
  const now = new Date()
  const y = now.getFullYear()
  const m = now.getMonth()
  return [
    { label: t('This month'), from: dayOf(new Date(y, m, 1)), to: dayOf(new Date(y, m + 1, 0)) },
    { label: t('Last month'), from: dayOf(new Date(y, m - 1, 1)), to: dayOf(new Date(y, m, 0)) },
    { label: t('This year'), from: dayOf(new Date(y, 0, 1)), to: dayOf(new Date(y, 11, 31)) },
    { label: t('All time'), from: '', to: '' },
  ]
}

/** A report period key as people read it: '2026-05' → 'May 2026'; a day or a week's Monday '2026-05-04' → 'May 4, 2026'. */
export function periodLabel(key: string, unit: 'day' | 'week' | 'month') {
  if (!key) return '—'
  if (unit === 'month') return new Date(`${key}-01T00:00:00Z`).toLocaleDateString(LOCALE, { month: 'short', year: 'numeric', timeZone: 'UTC' })
  return new Date(`${key}T00:00:00Z`).toLocaleDateString(LOCALE, { dateStyle: 'medium', timeZone: 'UTC' })
}

/** 1, 2 or 5 times a power of ten, at least x: the step between gridlines. */
function niceStep(x: number) {
  const pow = 10 ** Math.floor(Math.log10(x))
  const f = x / pow
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow
}

/**
 * A bar or line chart of one number per row, drawn as SVG (no chart library); its "Table" tab shows the same numbers.
 *   <Chart rows={report.data?.rows} kind="line" name={(r) => periodLabel(r.key, 'month')} format={money} nameTitle={t('Month')} valueTitle={t('Amount')} />
 * Bars start at zero. Hover a bar, or anywhere above a point, for its name and value.
 */
export function Chart<T extends { key: string; value: number }>({
  rows,
  kind = 'bar',
  name,
  format = (v) => v.toLocaleString(LOCALE),
  nameTitle,
  valueTitle,
}: {
  rows: T[] | undefined
  kind?: 'bar' | 'line'
  name: (row: T) => string
  format?: (value: number) => string
  nameTitle: string
  valueTitle: string
}) {
  const [hover, setHover] = useState<number | null>(null)
  if (!rows) return <Skeleton width="100%" />
  if (!rows.length) return <EmptyState icon="chart-column" title={t('Nothing here yet')} />
  const [W, H, L, R, T, B] = [640, 220, 72, 12, 10, 26]
  const values = rows.map((r) => r.value)
  const step = niceStep((Math.max(0, ...values) - Math.min(0, ...values) || 1) / 4)
  const lo = Math.floor(Math.min(0, ...values) / step) * step
  const hi = Math.max(Math.ceil(Math.max(0, ...values) / step) * step, lo + step)
  const ticks: number[] = []
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step)
  const y = (v: number) => T + ((H - T - B) * (hi - v)) / (hi - lo)
  const band = (W - L - R) / rows.length
  const x = (i: number) => L + band * (i + 0.5)
  const every = Math.ceil(rows.length / 8)
  const short = (s: string) => (s.length > 14 ? s.slice(0, 13) + '…' : s)
  // A bar with its data end rounded (4px), its base square on the zero line.
  const bar = (i: number, v: number) => {
    const w = Math.max(1, Math.min(24, band - 2))
    const x0 = x(i) - w / 2
    const [base, end] = [y(0), y(v)]
    const r = Math.min(4, w / 2, Math.abs(base - end))
    const dir = end < base ? 1 : -1
    return `M${x0},${base}V${end + dir * r}Q${x0},${end} ${x0 + r},${end}H${x0 + w - r}Q${x0 + w},${end} ${x0 + w},${end + dir * r}V${base}Z`
  }
  const h = hover === null ? null : rows[hover]
  const chart = (
    <div className="cr-chart" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${valueTitle} / ${nameTitle}`}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} className={v === 0 ? 'zero' : 'grid'} />
            <text x={L - 8} y={y(v)} dy="0.32em" textAnchor="end" className="axis-text">
              {format(v)}
            </text>
          </g>
        ))}
        {rows.map((r, i) =>
          i % every === 0 ? (
            <text key={r.key} x={x(i)} y={H - 8} textAnchor="middle" className="axis-text">
              {short(name(r))}
            </text>
          ) : null,
        )}
        {kind === 'bar' ? (
          rows.map((r, i) => <path key={r.key} d={bar(i, r.value)} className="s1" opacity={hover === null || hover === i ? 1 : 0.55} />)
        ) : (
          <>
            {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} className="cross" />}
            <path d={rows.map((r, i) => `${i ? 'L' : 'M'}${x(i)},${y(r.value)}`).join('')} className="l1" />
            {rows.map((r, i) => (hover === i || rows.length === 1 ? <circle key={r.key} cx={x(i)} cy={y(r.value)} r={4} className="pt" /> : null))}
          </>
        )}
        {/* Hit areas: the whole column, wider than the mark. */}
        {rows.map((r, i) => (
          <rect key={r.key} x={L + band * i} y={T} width={band} height={H - T - B} fill="transparent" onMouseEnter={() => setHover(i)} />
        ))}
      </svg>
      {h && hover !== null && (
        <div className="cr-chart__tip" style={{ left: `${(x(hover) / W) * 100}%`, top: `${(Math.min(y(h.value), y(0)) / H) * 100}%` }}>
          {name(h)}
          <strong>{format(h.value)}</strong>
        </div>
      )}
    </div>
  )
  const table = <Table rows={rows.map((r) => ({ ...r, id: r.key || '—' }))} columns={[{ key: 'name', title: nameTitle, render: (r) => name(r) }, { key: 'value', title: valueTitle, render: (r) => format(r.value), numeric: true }]} />
  return (
    <Tabs
      tabs={[
        { key: 'chart', title: t('Chart'), content: chart },
        { key: 'table', title: t('Table'), content: table },
      ]}
    />
  )
}
