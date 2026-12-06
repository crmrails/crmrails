// The pieces of app/ui/kit.tsx crmrails 0.9 wrote, which ensureDates (src/lib/upgrade.mjs) replaces where untouched.
// ---- queries ----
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

// ---- input ----
export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`cr-input ${props.className ?? ''}`} />
}

// ---- times ----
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

// ---- end ----
