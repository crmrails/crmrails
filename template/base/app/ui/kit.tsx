// UI building blocks. Use these instead of writing new styled components.
import { useCallback, useEffect, useState, type ComponentType, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes, type ButtonHTMLAttributes } from 'react'
import type { Role } from '../db/auth'
import { LANG, LOCALE, t } from '../i18n'

/**
 * A page of the app.
 * path — '/contacts', or with parameters '/contacts/:id' (read them with useParams() from ./App; never in the nav).
 * public: true — open to anyone without signing in, shown without navigation (forms for clients, booking, landing).
 * portal: true — for customer accounts of the portal pack, shown inside the portal, never to staff.
 * role — only users with this role see it. hidden — reachable by link but not in the navigation.
 */
export type Page = { path: string; title: string; component: ComponentType; role?: Role; hidden?: boolean; public?: boolean; portal?: boolean }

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

export function Button({ variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' }) {
  return <button {...props} className={`btn btn-${variant} ${props.className ?? ''}`} />
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`input ${props.className ?? ''}`} />
}

export function Select({ options, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { options: { value: string | number; label: string }[] }) {
  return (
    <select {...props} className={`input ${props.className ?? ''}`}>
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}

export function Card({ title, actions, children }: { title?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="card">
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          <div className="row">{actions}</div>
        </header>
      )}
      {children}
    </section>
  )
}

export function Badge({ children, tone = 'neutral' }: { children: ReactNode; tone?: 'neutral' | 'good' | 'bad' | 'info' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>
}

export function ErrorText({ error }: { error: string | null | undefined }) {
  return error ? <p className="error">{error}</p> : null
}

export type Column<T> = { key: string; title: string; render: (row: T) => ReactNode }

export function Table<T extends { id: number | string }>({ rows, columns, empty = t('Nothing here yet') }: { rows: T[] | undefined; columns: Column<T>[]; empty?: string }) {
  if (!rows) return <p className="muted">{t('Loading…')}</p>
  if (!rows.length) return <p className="muted">{empty}</p>
  return (
    <table className="table">
      <thead>
        <tr>
          {columns.map((c) => (
            <th key={c.key}>{c.title}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            {columns.map((c) => (
              <td key={c.key}>{c.render(r)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** Page through a list: <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />; nothing when it all fits. */
export function Pager({ offset, limit, total, onMove }: { offset: number; limit: number; total: number | undefined; onMove: (offset: number) => void }) {
  if (!total || (offset === 0 && total <= limit)) return null
  return (
    <div className="row">
      <span className="muted">{t('{from}–{to} of {total}', { from: Math.min(offset + 1, total), to: Math.min(offset + limit, total), total })}</span>
      <Button type="button" variant="ghost" disabled={offset === 0} onClick={() => onMove(Math.max(0, offset - limit))}>
        {t('Previous')}
      </Button>
      <Button type="button" variant="ghost" disabled={offset + limit >= total} onClick={() => onMove(offset + limit)}>
        {t('Next')}
      </Button>
    </div>
  )
}

/** Label/value pairs for a record page. */
export function DetailList({ items }: { items: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="details">
      {items.map((i) => (
        <div key={i.label}>
          <dt>{i.label}</dt>
          <dd>{i.value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Tabs on a record page: <Tabs tabs={[{ key: 'deals', title: 'Deals', content: <DealsOf id={id} /> }]} /> */
export function Tabs({ tabs }: { tabs: { key: string; title: string; content: ReactNode }[] }) {
  const [active, setActive] = useState(tabs[0]?.key)
  const current = tabs.find((tab) => tab.key === active) ?? tabs[0]
  return (
    <div className="stack">
      <div className="tabs" role="tablist">
        {tabs.map((tab) => (
          <button key={tab.key} type="button" role="tab" aria-selected={tab === current} className={tab === current ? 'tab active' : 'tab'} onClick={() => setActive(tab.key)}>
            {tab.title}
          </button>
        ))}
      </div>
      {current?.content}
    </div>
  )
}

/** The currency money() uses when none is given: RUB in a Russian app, USD otherwise. */
export const DEFAULT_CURRENCY = LANG === 'ru' ? 'RUB' : 'USD'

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
    <span className="row">
      {file.mime.startsWith('image/') ? (
        <a href={href} target="_blank" rel="noreferrer">
          <img src={href} alt={file.name} style={{ maxWidth: 160, maxHeight: 120, display: 'block' }} />
        </a>
      ) : (
        <a href={href}>{file.name}</a>
      )}
      {more > 0 && <span className="muted">+{more}</span>}
    </span>
  )
}

/** The files of one field on a record page: each file (images as a preview) with Remove, and a picker that uploads at once. */
export function FileField({ files, href, accept, onUpload, onRemove, error }: { files: { name: string; mime: string }[]; href: (n: number) => string; accept?: string; onUpload?: (file: File) => void; onRemove?: (n: number) => void; error?: string | null }) {
  return (
    <div className="stack">
      {files.map((file, n) => (
        <div key={n} className="row">
          <FileLink href={href(n)} file={file} />
          {onRemove && (
            <Button type="button" variant="ghost" onClick={() => onRemove(n)}>
              {t('Remove')}
            </Button>
          )}
        </div>
      ))}
      {onUpload && (
        <input
          type="file"
          accept={accept}
          onChange={(e) => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) onUpload(file)
          }}
        />
      )}
      <ErrorText error={error} />
    </div>
  )
}
