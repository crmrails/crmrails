// The app's error log (app/db/errors.ts) as one JSON line, for `crmrails logs` and `crmrails ship` (status, and the check
// of a new release). Runs in the app folder, in a release on a server, or inside a container (Fly: fly ssh console).
//   bun deploy/errors.ts [--since <seconds | ISO time | release id>] [--all] [--limit 100] [--settle <seconds>]
//   --since: problems seen since then (a release id 20261205T091200Z: since that deploy); --all: fixed ones too;
//   --settle: wait first, so what a new release records in its first seconds is in.
// Reads only: never runs migrations, never changes a row, never makes a database that is not there.
import { and, desc, gte, isNull, max } from 'drizzle-orm'
import { existsSync } from 'node:fs'
import { cleanMessage } from '../app/api/_clean'

const arg = (name: string) => {
  const at = process.argv.indexOf(name)
  return at > 0 ? process.argv[at + 1] : undefined
}

/** 3600 (seconds ago), 2026-12-05T09:12:00Z, or a release id 20261205T091200Z. */
function sinceOf(value: string | undefined): Date | null {
  if (!value) return null
  if (/^\d+$/.test(value)) return new Date(Date.now() - Number(value) * 1000)
  const release = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value)
  if (release) return new Date(`${release[1]}-${release[2]}-${release[3]}T${release[4]}:${release[5]}:${release[6]}Z`)
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) throw new Error(`--since ${value}: seconds, an ISO time or a release id`)
  return at
}

const since = sinceOf(arg('--since'))
const limit = Math.min(Number(arg('--limit')) || 100, 500)
const settle = Number(arg('--settle')) || 0
if (settle > 0) await Bun.sleep(settle * 1000)

const release = process.env.CRMRAILS_RELEASE ?? 'dev'
const empty = (why: string) => JSON.stringify({ ok: true, release, since: since?.toISOString() ?? null, problems: [], note: `no problems recorded yet: ${why}` })
// No database file yet (a folder where the app never ran): opening it would make an empty one, so it is not opened.
const sqliteApp = (await Bun.file(new URL('../app/db/client.ts', import.meta.url)).text()).includes('bun:sqlite')
const file = sqliteApp ? (process.env.DATABASE_PATH ?? 'data.db') : /^pglite:(.*)$/.exec(process.env.DATABASE_URL ?? 'pglite:./data.pglite')?.[1]
if (file && file !== 'memory' && !existsSync(file)) {
  console.log(empty('there is no database here yet (the app makes it when it first starts: bun run dev)'))
  process.exit(0)
}
const { db, closeDb } = await import('../app/db/client')
const schema = await import('../app/db/schema')
if (!('appErrors' in schema)) {
  console.log(JSON.stringify({ ok: false, release, error: 'this app has no error log (app/db/errors.ts): it was made before crmrails 0.10' }))
  process.exit(1)
}
const { appErrors } = schema
try {
  const rows = await db
    .select()
    .from(appErrors)
    .where(and(since ? gte(appErrors.lastSeen, since) : undefined, process.argv.includes('--all') ? undefined : isNull(appErrors.fixedAt)))
    .orderBy(desc(appErrors.lastSeen))
    .limit(limit)
  const problems = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    level: r.level,
    place: r.place,
    status: r.status,
    errorClass: r.errorClass,
    message: r.message,
    stack: r.stack,
    cause: r.cause,
    detail: r.detail,
    count: r.count,
    roles: r.roles ?? [],
    people: r.userIds?.length ?? 0,
    firstSeen: r.firstSeen.toISOString(),
    lastSeen: r.lastSeen.toISOString(),
    release: r.release,
    lastRelease: r.lastRelease,
    fixed: !!r.fixedAt,
    new: !!since && r.firstSeen >= since,
    notified: !!r.notifiedAt,
  }))
  // The last message to the owner about problems: the app sends at most one a day (app/api/_errors.ts tellOwner).
  const [{ last }] = await db.select({ last: max(appErrors.notifiedAt) }).from(appErrors)
  console.log(JSON.stringify({ ok: true, release, since: since?.toISOString() ?? null, lastNotified: last ? new Date(last).toISOString() : null, problems }))
} catch (e) {
  // No table yet: the migration that makes it has not run on this database. drizzle wraps the driver's error ('Failed
  // query: …'), so the reason is in a cause.
  const messages: string[] = []
  for (let x: unknown = e, i = 0; x && i < 5; x = (x as { cause?: unknown }).cause, i++) messages.push(String((x as Error)?.message ?? x))
  const missing = messages.some((m) => /no such table|does not exist/.test(m))
  const last = messages[messages.length - 1] ?? String(e)
  console.log(missing ? empty('the database has no error log yet (its migration runs when the app starts)') : JSON.stringify({ ok: false, release, error: cleanMessage(last).split('\n')[0] }))
} finally {
  await closeDb()
}
