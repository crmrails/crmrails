// UI building blocks. Use these instead of writing new styled components; their look is app/ui/crmrails.css (cr- classes),
// changed with `crmrails theme`. More blocks (PageHeader, EmptyState, Alert, toast, Dialog, Menu, Icon…) are in ./blocks.
import { useCallback, useEffect, useState, type ComponentType, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes, type ButtonHTMLAttributes } from 'react'
import type { Role } from '../db/auth'
import { CURRENCY, LOCALE, t } from '../i18n'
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

/** Load data once (and again when deps change). `reload()` refetches. */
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
  return { data, error, loading, reload }
}

/** Run an action (form submit, button) and keep its error to show. */
export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (...args: A) => {
    setBusy(true)
    setError(null)
    try {
      await fn(...args)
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

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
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

/** A day: date(row.createdAt) → '5/1/2026' (en) or '01.05.2026' (ru). */
export function date(d: string | number | Date) {
  return new Date(d).toLocaleDateString(LOCALE)
}

/** A day and time, in the viewer's time zone: dateTime(row.startsAt). */
export function dateTime(d: string | number | Date) {
  return new Date(d).toLocaleString(LOCALE, { dateStyle: 'short', timeStyle: 'short' })
}

/** A Date (or ISO string) as the value of <input type="datetime-local">, in local time. */
export function toLocalInput(d: string | number | Date | null | undefined) {
  if (d == null || d === '') return ''
  const x = new Date(d)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}T${pad(x.getHours())}:${pad(x.getMinutes())}`
}

/** The value of <input type="datetime-local"> (local time) as an ISO string for the server. */
export function fromLocalInput(value: string) {
  return new Date(value).toISOString()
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
