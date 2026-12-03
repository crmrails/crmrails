// UI building blocks. Use these instead of writing new styled components.
import { useCallback, useEffect, useState, type ComponentType, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes, type ButtonHTMLAttributes } from 'react'
import type { Role } from '../db/auth'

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

export function Table<T extends { id: number | string }>({ rows, columns, empty = 'Nothing here yet' }: { rows: T[] | undefined; columns: Column<T>[]; empty?: string }) {
  if (!rows) return <p className="muted">Loading…</p>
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
  const current = tabs.find((t) => t.key === active) ?? tabs[0]
  return (
    <div className="stack">
      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={t === current} className={t === current ? 'tab active' : 'tab'} onClick={() => setActive(t.key)}>
            {t.title}
          </button>
        ))}
      </div>
      {current?.content}
    </div>
  )
}

/** Format integer cents as money. */
export function money(cents: number, currency = 'USD') {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100)
}

export function date(d: string | number | Date) {
  return new Date(d).toLocaleDateString()
}
