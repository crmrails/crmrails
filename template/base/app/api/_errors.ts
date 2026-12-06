// The app's error log (app/db/errors.ts): what went wrong in production, for the owner and for the agent who fixes it.
//   errorWatch                                      app/api/index.ts: unhandled errors of routes (500) and slow requests
//   void recordError({ kind: 'job', place, error })  a failure outside a request (jobs, messages, payments, the start)
//   watchErrors()                                   server.ts: slow queries, crashes, pruning, the message to the owner
// The same problem again raises its count only (the fingerprint: kind, place, error class, the message without numbers,
// the first line of the app's code in the stack, the level). Stored: the method, the route pattern, the status, the error
// class, a cleaned message (app/api/_clean.ts: no e-mail, phone, token or secret value), the stack's lines in app files,
// the user's id and role. Never a request body, a header or a cookie. Writes go one at a time after the response, outside
// any transaction; they never throw, and a request never waits for them. The console gets the same cleaned text (logError).
// The owner hears of a new problem once (notify() kind 'problems'), then at most one message a day, never in quiet hours.
// .env: SLOW_REQUEST_MS (default 1500), SLOW_QUERY_MS (500), ERRORS_KEEP_DAYS (30), PROBLEMS_TO (e-mails to tell, comma
// separated; default the first admin; off: nobody), PROBLEMS_QUIET (default 22:00-08:00, APP_TZ). `crmrails help problems`.
import { and, asc, eq, getTableColumns, inArray, isNull, lt, max, sql } from 'drizzle-orm'
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import type { Context } from 'hono'
import { createHash } from 'node:crypto'
import { db, outsideTransaction, queryWatch } from '../db/client'
import { appErrors, users, type ProblemKind } from '../db/schema'
import { plainProblem } from '../problems'
import { LOCALE, t } from '../i18n'
import { notify, type Recipient } from './_notify'
import { cleanMessage, logError, sqlShape } from './_clean'

export { cleanMessage, sqlShape } from './_clean'

export type Problem = {
  kind: ProblemKind
  /** What failed: 'POST /api/deals/:id', a job's name, a channel, a payment provider. */
  place: string
  error?: unknown
  /** Instead of error: the message itself. */
  message?: string
  level?: 'error' | 'warning'
  status?: number
  /** Why, for the owner's words (app/problems.ts): 'key', 'refused', 'unreachable', 'signature'… */
  cause?: string
  detail?: Record<string, string | number>
  /** Who it happened to: a role ('manager', 'visitor', 'account') and a user id. */
  who?: { role: string; id?: number | null; orgId?: number | null }
}

const DAY = 24 * 3600_000
const slowRequestMs = () => Number(process.env.SLOW_REQUEST_MS) || 1500
const keepDays = () => Number(process.env.ERRORS_KEEP_DAYS) || 30
const testing = () => process.env.NODE_ENV === 'test'

/** The lines of the stack in the app's own files, as app/api/deals.ts:42:11. */
function appStack(e: unknown): string | null {
  const stack = typeof (e as Error)?.stack === 'string' ? (e as Error).stack! : ''
  const root = process.cwd() + '/'
  const lines = stack
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at ') && !l.includes('node_modules') && !l.includes('/app/api/_errors.ts') && /\/(app|deploy)\/|server\.ts/.test(l))
    .map((l) => l.split(root).join(''))
  return lines.slice(0, 8).join('\n') || null
}

const classOf = (e: unknown) => (e instanceof Error ? e.name || e.constructor?.name || 'Error' : e === undefined ? null : typeof e)

function fingerprintOf(p: Problem, errorClass: string | null, message: string, stack: string | null) {
  const general = message.replace(/\d+/g, 'N').replace(/(["'`]).*?\1/g, '…')
  // The file and function of the first app line, without line numbers: the same mistake after a deploy stays one problem.
  const frame = (stack ?? '').split('\n')[0].replace(/:\d+(:\d+)?\)?$/, '')
  return createHash('sha1').update([p.kind, p.place, errorClass, general, frame, p.who?.orgId ?? '', p.level ?? 'error'].join('|')).digest('hex')
}

let queue: Promise<unknown> = Promise.resolve()
let waiting = 0

/** Write a problem to the log, after what runs now and outside its transaction. Never throws; the promise is for tests. */
export function recordError(p: Problem): Promise<void> {
  // A storm (a crash loop, a flood of requests) keeps at most 200 writes waiting; the rest only show in the console.
  if (waiting >= 200) return Promise.resolve()
  waiting++
  return outsideTransaction(() => {
    const done = queue.then(() => write(p)).catch((e) => logError('[errors] could not record a problem:', e))
    queue = done.finally(() => waiting--)
    return done
  })
}

async function write(p: Problem) {
  const now = new Date()
  const raw = p.message ?? (p.error instanceof Error ? p.error.message : String(p.error ?? ''))
  const message = cleanMessage(raw) || '(no message)'
  const errorClass = classOf(p.error)
  const stack = appStack(p.error)
  // The place too is cleaned: a slow query's text is its place.
  p = { ...p, place: cleanMessage(p.place) }
  const fingerprint = fingerprintOf(p, errorClass, message, stack)
  const release = process.env.CRMRAILS_RELEASE ?? 'dev'
  const role = p.who?.role
  const userId = p.who?.id ?? null
  const [before] = await db.select().from(appErrors).where(eq(appErrors.fingerprint, fingerprint))
  if (!before) {
    const [made] = await db
      .insert(appErrors)
      .values({ fingerprint, kind: p.kind, level: p.level ?? 'error', place: p.place.slice(0, 200), status: p.status ?? null, errorClass, message, stack, cause: p.cause ?? null, detail: p.detail ?? null, roles: role ? [role] : [], userIds: userId ? [userId] : [], orgId: p.who?.orgId ?? null, release, lastRelease: release, firstSeen: now, lastSeen: now })
      .onConflictDoNothing()
      .returning({ id: appErrors.id })
    if (made) {
      if ((p.level ?? 'error') === 'error' && !testing()) void tellOwner().catch((e) => logError('[errors] could not tell the owner:', e))
      return
    }
  }
  const [row] = before ? [before] : await db.select().from(appErrors).where(eq(appErrors.fingerprint, fingerprint))
  if (!row) return
  const roles = role && !row.roles?.includes(role) ? [...(row.roles ?? []), role] : (row.roles ?? [])
  const ids = userId && !row.userIds?.includes(userId) && (row.userIds?.length ?? 0) < 20 ? [...(row.userIds ?? []), userId] : (row.userIds ?? [])
  // A problem marked fixed that happens again is open again, and new for the owner.
  const reopened = row.fixedAt ? { fixedAt: null, notifiedAt: null } : {}
  await db
    .update(appErrors)
    .set({ count: sql`${appErrors.count} + 1`, lastSeen: now, lastRelease: release, message, stack, detail: p.detail ?? row.detail, status: p.status ?? row.status, roles, userIds: ids, ...reopened })
    .where(eq(appErrors.id, row.id))
  if (row.fixedAt && (p.level ?? 'error') === 'error' && !testing()) void tellOwner().catch((e) => logError('[errors] could not tell the owner:', e))
}

/** Who a request was for: the role and id of the signed-in user, an outside account, or a visitor. */
function whoOf(c: Context) {
  const vars = c.var as Record<string, unknown>
  const user = vars.user as { id: number; role: string; orgId?: number } | undefined
  if (user) return { role: user.role, id: user.id, orgId: typeof user.orgId === 'number' ? user.orgId : null }
  return { role: vars.account ? 'account' : 'visitor' }
}

/**
 * app/api/index.ts: every request is timed; an unhandled error (500) and a request slower than SLOW_REQUEST_MS are
 * recorded after the answer. Errors the app throws on purpose (HTTPException: 400, 403, 404, 409) are not problems.
 */
export const errorWatch = createMiddleware(async (c, next) => {
  const started = performance.now()
  await next()
  const ms = Math.round(performance.now() - started)
  const place = `${c.req.method} ${c.req.routePath}`
  if (c.error && c.res.status >= 500 && !(c.error instanceof HTTPException && c.error.status < 500)) {
    void recordError({ kind: 'request', place, error: c.error, status: c.res.status, who: whoOf(c), detail: { ms } })
  } else if (ms > slowRequestMs()) {
    void recordError({ kind: 'slow-request', level: 'warning', place, message: `${place} took ${ms} ms (SLOW_REQUEST_MS ${slowRequestMs()})`, status: c.res.status, who: whoOf(c), detail: { ms } })
  }
})

/** Why a message could not be delivered, from the provider's answer ('resend answered 401: …'). */
export function deliveryCause(message: string): string {
  const status = Number(/answered (\d{3})/.exec(message)?.[1] ?? /\b(\d{3})\b/.exec(message)?.[1])
  if (status === 401 || status === 403) return 'key'
  if (status === 429) return 'limit'
  if (status >= 400 && status < 500) return 'refused'
  if (status >= 500 && status < 600) return 'service-down'
  return /no provider/.test(message) ? 'no-provider' : 'unreachable'
}

/** Quiet hours in APP_TZ (PROBLEMS_QUIET=22:00-08:00; "off" for none): the owner is not messaged then. */
function quiet(now: Date) {
  const span = process.env.PROBLEMS_QUIET ?? '22:00-08:00'
  const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(span)
  if (!m) return false
  const local = new Intl.DateTimeFormat('en-GB', { timeZone: process.env.APP_TZ || undefined, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now)
  const at = Number(local.slice(0, 2)) * 60 + Number(local.slice(3, 5))
  const from = Number(m[1]) * 60 + Number(m[2])
  const to = Number(m[3]) * 60 + Number(m[4])
  return from <= to ? at >= from && at < to : at >= from || at < to
}

/** Who hears about problems: PROBLEMS_TO, else the first admin (in an app with organizations only PROBLEMS_TO). */
async function owners(): Promise<Recipient[]> {
  const listed = (process.env.PROBLEMS_TO ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (listed.includes('off')) return []
  if (listed.length) return listed
  // An organization's admin runs one organization, not the app.
  if ('orgId' in getTableColumns(users)) return []
  const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).orderBy(asc(users.id)).limit(1)
  return admin ? [{ userId: admin.id }] : []
}

const shownTime = (d: Date) => new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short', timeZone: process.env.APP_TZ || undefined }).format(d)

/**
 * Tell the owner about open problems they have not heard of: right away when nothing was sent in the last day, else in
 * one message once a day has passed (a digest); never in quiet hours; warnings (slow pages) never. Called after a new
 * problem is recorded and every 10 minutes (watchErrors). Returns how many problems the message named.
 */
export async function tellOwner(now = new Date()): Promise<number> {
  if (quiet(now)) return 0
  const pending = await db
    .select()
    .from(appErrors)
    .where(and(isNull(appErrors.notifiedAt), isNull(appErrors.fixedAt), eq(appErrors.level, 'error')))
    .orderBy(asc(appErrors.firstSeen))
  if (!pending.length) return 0
  const [{ last }] = await db.select({ last: max(appErrors.notifiedAt) }).from(appErrors)
  if (last && now.getTime() - new Date(last).getTime() < DAY) return 0
  const to = await owners()
  if (!to.length) return 0
  // Claimed first: a second process (or a second call) does not send the same message.
  const claimed = await db
    .update(appErrors)
    .set({ notifiedAt: now })
    .where(and(inArray(appErrors.id, pending.map((p) => p.id)), isNull(appErrors.notifiedAt)))
    .returning()
  if (!claimed.length) return 0
  const lines = claimed.map((p) => {
    const plain = plainProblem(p)
    return `${plain.title}\n${t('First on {time}; times: {n}', { time: shownTime(p.firstSeen), n: p.count })}\n${plain.todo}`
  })
  const subject = claimed.length === 1 ? t('A problem in the app: {title}', { title: plainProblem(claimed[0]).title }) : t('Problems in the app: {n}', { n: claimed.length })
  const text = `${lines.join('\n\n')}\n\n${t('Every problem and its details for your developer are on the Problems page.')}`
  for (const person of to) await notify(person, { kind: 'problems', subject: subject.slice(0, 150), text, link: '/problems' })
  return claimed.length
}

/** Rows not seen for ERRORS_KEEP_DAYS go. */
export async function pruneErrors(now = new Date()) {
  await db.delete(appErrors).where(lt(appErrors.lastSeen, new Date(now.getTime() - keepDays() * DAY)))
}

let timer: ReturnType<typeof setInterval> | undefined

/**
 * server.ts, once: slow queries (SLOW_QUERY_MS) become warnings, a crash or a failed background promise becomes a
 * problem, and every 10 minutes old rows go and the owner is told what is new. Off under NODE_ENV=test.
 */
export function watchErrors() {
  if (timer || testing()) return
  queryWatch.onSlow = (text, ms) => {
    // The log's own writes are not timed into it.
    if (/["`]errors["`]/.test(text)) return
    // Values written into the SQL itself (sql.raw, inline literals) never reach the log: strings and numbers become ?.
    const query = cleanMessage(sqlShape(text)).slice(0, 300)
    void recordError({ kind: 'slow-query', level: 'warning', place: query.slice(0, 120), message: `${Math.round(ms)} ms: ${query}`, detail: { ms: Math.round(ms) } })
  }
  process.on('unhandledRejection', (e) => {
    logError('[errors] a background task failed:', e)
    void recordError({ kind: 'background', place: 'background', error: e })
  })
  process.on('uncaughtException', (e) => {
    logError('[errors] the app stopped on an error:', e)
    void recordError({ kind: 'background', place: 'crash', error: e }).finally(() => process.exit(1))
  })
  const tick = () => {
    void pruneErrors().catch(() => {})
    void tellOwner().catch((e) => logError('[errors] could not tell the owner:', e))
  }
  tick()
  timer = setInterval(tick, 10 * 60_000)
  timer.unref?.()
}
