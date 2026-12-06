// crmrails route probe. Run by `crmrails check` as: bun <crmrails>/src/probe/probe.ts <app root>
// with cwd = app root and DATABASE_PATH=':memory:'. Loads the app's routers and calls them for real:
//   access    — every route of a protected file answers 401/403 without a session (and with the wrong kind of session);
//   ownership — rows owned by manager A never reach manager B (GET), and B cannot PATCH/DELETE them, nor through a join from a
//               row of B's own linked to A's (planted in the database: tasks given to B, deals an admin moved); planted rows with
//               dates also get copies dated yesterday, a month, 40 days and a year ago, tomorrow, in 3 days and next month,
//               so a hand-written filter by a date relative to now (overdue, next 7 days) still meets them;
//   portal    — rows of portal account A never reach portal account B;
//   rights    — app/rights.ts is the one table of rights: every role of ROLES is in it (else the role gets nothing and check
//               says so), it names real tables and columns, and every table with an owner is given to some role;
//   matrix    — a person of each role (manager B for managers) calls every staff route: a table router refuses what the
//               role may not do (403), no answer carries a column of a planted row the role may not see (each row's text
//               has a tag of its own, so a marker in JSON, a CSV, a PDF, a ZIP or an .xlsx — opened first — names the row and
//               the column; hidden number columns get numbers of their own), no call changes a row it may not change, and
//               no message goes to a person of a row it may not see; A's rows linked to B's (the deals of B's company that
//               A owns) are planted for it; account A of each kind never gets a hidden field or a staff row;
//   accounts  — each kind of account (crmrails add accounts): account B never reads, changes or adds to the rows of
//               account A's record (GET /summary: never A's record); accounts never open staff routes, staff never open
//               account routes, nor one kind another's;
//   tenants   — in an app with organizations, rows of organization A never reach an admin or a manager of organization B,
//               and no route they call changes them;
//   public    — public GET routes (app/api files marked crmrails:public, and app/site/*.ts) never return to a visitor a row of
//               an owned table, nor of a shared (staff-only) table unless app/db marks it `// crmrails:public-read: <table>`;
//               they are called bare and with ?date=<today>&<link>Id=<seeded row> for every link column; a public-read table
//               with `// crmrails:public-fields: <table>.<column> …` gets a private value in every other text column, and a
//               public GET that returns one fails;
//   files     — every column marked `// crmrails:files: <table>.<column>` in app/db gets a real file in the planted row (and in
//               the rows of account A's record); no GET route sends its bytes to manager B (owned rows), a visitor (public
//               routes), another customer (portal routes), a staff role outside its rows or account B (account routes);
//   empty edits — a PATCH/PUT with the body {} on manager A's own row answers 4xx, never a server error;
//   bulk      — routes ending in /bulk (crmrails add bulk), called by manager B with the ids of manager A's rows, change none of
//               them; comments on records (// crmrails:comments: in app/db) carry the canary of the record they belong to;
//   reports   — GET routes of report files (`// crmrails:report` at the top, or a file named like report/dashboard/stats)
//               answer manager B (and organization B) the same before and after manager A (organization A) adds rows:
//               sums and counts carry no canary text, so a leak shows only as a changed number;
//   migrations-on-data — each migration also applies to a database that already has a row in every table;
//   classes   — each `crmrails add classes` table: teacher B never sees, changes or adds to the classes of teacher A (nor their
//               people), and public and account routes never show a visitor the name, e-mail or phone of someone with a place;
//               the places of an account's record join the accounts probe (account B never sees or cancels account A's place);
//   hooks     — every incoming webhook (`// crmrails:hook <source> <ENV>` at the top, crmrails add hook): a wrong or missing
//               secret answers 401/404 and changes nothing, one address is rate-limited before the secret is checked, and
//               a good delivery (built from imports/<source>.json) is answered without rows, ids or other records' text.
//   payments  — crmrails add payments: with a fake provider in place of the real one (no network), every payment route is
//               called with a body that names a cheaper amount (what is charged and stored must be the row's own), the
//               pages the payer comes back to are called with "paid" in the query (nothing may become paid), every provider's
//               webhook is posted without and with a wrong signature (nothing may change), a genuine delivery twice
//               (counted once) and one with another amount (not paid). Managers and accounts kept apart: as above.
//   counts    — every staff GET route without :params (not only reports) answers manager B and each role the same before
//               and after manager A adds rows to a table they may not see every row of;
//   bounds    — a total with --min/--max: every staff route that takes an id, called by the owner on the child rows of a
//               parent at its bound (delete, other amount, other sign, other parent), leaves it inside;
//   owners    — a route that sets ownerId moves the rows that belong to the moved ones (a required link), checked in the code
//               and by calling it as an admin on planted rows (OWNER_STAYS in app/rights.ts lists exceptions);
//   lookups   — public routes given one row's e-mail, phone or number answer about it, never about its sibling's rows;
//   admin only — every route of a router ADMIN_ONLY in app/rights.ts lists (app/api/changes.ts always) answers 401/403/404
//               to a manager, every other role, every kind of account and a visitor, reads and writes alike;
//               a row planted in each table it lists (the error log, appErrors) is neither shown nor changed by any
//               route to them (with organizations, nor to another organization's admin);
//   jobs      — reminders and jobs run on planted rows (a deactivated user owning copies when users has such a column);
//               every message's recipient may see every planted row it names.
// A row the probe cannot plant is an error: its table would be checked by nothing.
// Prints one JSON object: { errors, warnings, stats }. Nothing here is copied into the app.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { createHash, createHmac } from 'node:crypto'
import { decodeBody } from './decode'
import { MARK_RE, markersIn, rightsKit, type Actor, type Rights } from './rights'
import { leakProbes } from './leaks'

type Issue = { check: string; file?: string; line?: number; message: string; fix?: string }
type Route = { method: string; path: string }
type Router = { routes: Route[]; request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> | Response }
type Kind = 'staff' | 'public' | 'portal' | 'account'

const root = process.argv[2] ?? process.cwd()
// A Postgres app (crmrails.json "db": "postgres") runs on PGlite in memory: Postgres in this process, no server.
const pg = (() => {
  try {
    return JSON.parse(readFileSync(join(root, 'crmrails.json'), 'utf8')).db === 'postgres'
  } catch {
    return false
  }
})()
process.env.DATABASE_PATH = ':memory:'
if (pg) process.env.DATABASE_URL = 'pglite:memory'
const errors: Issue[] = []
const warnings: Issue[] = []
const stats: { files: number; routes: number; seeded: string[]; shared: string[]; creatorEdit: string[]; orgSeeded?: string[]; roles?: string[]; accounts?: string[]; uploads?: string[]; reports: string[]; signin?: string[]; hooks?: string[]; bulk?: string[]; classes?: string[]; payments?: string[]; invoices?: string[]; notifications?: string[]; bounds?: string[]; owners?: string[]; lookups?: string[]; jobs?: string[]; adminOnly?: string[] } = { files: 0, routes: 0, seeded: [], shared: [], creatorEdit: [], reports: [] }
// Files the probe wrote into the app's UPLOADS_DIR; removed when it ends.
let plantedDir: string | null = null
// Each probe request comes from its own address, so rate limits never hide a leak (an attacker rotates IPs too).
let probeIp = 0
const env = () => ({ ip: `crmrails-probe-${++probeIp}` })
// Handlers really run during the probe; nothing may reach the network (payment, mail and other outside services).
const blockedCalls = new Set<string>()
globalThis.fetch = ((input: unknown) => {
  blockedCalls.add(String(input instanceof Request ? input.url : input).slice(0, 120))
  return Promise.reject(new Error('crmrails check: network calls are blocked during the probe'))
}) as unknown as typeof fetch
const CANARY = 'crmrails-canary'
// Rows of organization A that are not owned by one person (shared tables, the team): a leak only to another organization.
const ORG_CANARY = 'crmrails-orgcanary'
const NEUTRAL = 'crmrails-probe'
// Rows of shared tables: every signed-in user may see them, a visitor may not (unless the table is marked public-read).
const STAFF_ONLY = 'crmrails-staffonly'
// Text columns of a public-read table that `// crmrails:public-fields: <table>.<column> …` does not list: staff-only.
const PRIVATE = 'crmrails-private'

const hashedGuards = new Map<string, boolean>()
/**
 * The id of a session row for the cookie value `raw`: its SHA-256 where the guard `file` looks sessions up by hash
 * (hashToken(sid), crmrails 0.10), else `raw` (an app not upgraded yet; the signin probe flags it).
 */
function sessionRowId(file: string, raw: string) {
  if (!hashedGuards.has(file)) {
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {}
    hashedGuards.set(file, /[sS]essions\.id,\s*hashToken\(sid\)/.test(text))
  }
  return hashedGuards.get(file) ? createHash('sha256').update(raw).digest('hex') : raw
}

/** Tables visitors may read: `// crmrails:public-read: products, product_images` anywhere in app/db/*.ts (SQL or export names). */
/** Tables named in `// crmrails:<marker>: a, b` comments anywhere in app/db/*.ts (SQL or export names). */
export function markedTables(dbDir: string, marker: string): Set<string> {
  const out = new Set<string>()
  if (!existsSync(dbDir)) return out
  const re = new RegExp(`\\/\\/\\s*crmrails:${marker}:\\s*([^\\n]+)`, 'g')
  for (const name of readdirSync(dbDir)) {
    if (!name.endsWith('.ts')) continue
    for (const m of readFileSync(join(dbDir, name), 'utf8').matchAll(re)) for (const t of m[1].split(/[,\s]+/)) if (t) out.add(t.trim())
  }
  return out
}

export function publicReadTables(dbDir: string): Set<string> {
  const out = new Set<string>()
  if (!existsSync(dbDir)) return out
  for (const name of readdirSync(dbDir)) {
    if (!name.endsWith('.ts')) continue
    for (const m of readFileSync(join(dbDir, name), 'utf8').matchAll(/\/\/\s*crmrails:public-read:\s*([^\n]+)/g)) {
      for (const t of m[1].split(/[,\s]+/)) if (t) out.add(t.trim())
    }
  }
  return out
}

/** A report file: `// crmrails:report` among the comment lines at the top, or a name that says it counts things. */
export function isReportFile(file: string, text: string): boolean {
  const head: string[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!t.startsWith('//')) break
    head.push(t)
  }
  return /\/\/\s*crmrails:report\b/.test(head.join('\n')) || /report|dashboard|stat|analytic|summar/i.test(file.split('/').pop() ?? '')
}

/** Comment lines at the top of the file: that is where crmrails:public / crmrails:portal / crmrails:account <kind> must be. */
export function headerKind(text: string): Kind {
  return headerOf(text).kind
}

/** The kind of a file and, for `// crmrails:account <kind>`, which kind of account it is for. */
export function headerOf(text: string): { kind: Kind; account?: string } {
  const head: string[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!t.startsWith('//')) break
    head.push(t)
  }
  const h = head.join('\n')
  if (/\/\/\s*crmrails:(public|hook)\b/.test(h)) return { kind: 'public' }
  if (/\/\/\s*crmrails:portal\b/.test(h)) return { kind: 'portal' }
  const account = h.match(/\/\/\s*crmrails:account\s+(\w+)/)
  if (account) return { kind: 'account', account: account[1] }
  return { kind: 'staff' }
}

function lineOfRoute(text: string, method: string, path: string): number {
  const esc = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\.(${method.toLowerCase()}|on)\\(\\s*(\\[[^\\]]*\\]\\s*,\\s*)?['"\`]${esc}['"\`]`)
  let m = text.match(re)
  if (!m) m = text.match(new RegExp(`['"\`]${esc}['"\`]`))
  return m?.index === undefined ? 1 : text.slice(0, m.index).split('\n').length
}

/** app/api/serviceOrders.ts or service-orders.ts → service_orders */
const sqlName = (file: string) =>
  file
    .replace(/^app\/api\//, '')
    .replace(/\.ts$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase()

const fill = (path: string, value: string) => path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, value).replace(/\*/g, 'x')
/** The first path parameter is `value`, the others 0: '/:id/photos/:n' → '/7/photos/0' (the first file of row 7). */
const fillFirst = (path: string, value: string) => {
  let i = 0
  return path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, () => (i++ === 0 ? value : '0')).replace(/\*/g, 'x')
}

const isRouter = (v: unknown): v is Router =>
  !!v && typeof (v as Router).request === 'function' && Array.isArray((v as Router).routes) && typeof (v as { fetch?: unknown }).fetch === 'function'

async function main() {
  const client = await import(join(root, 'app', 'db', 'client.ts'))
  const db = client.db
  const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
  // Postgres: each migration is replayed on data inside one transaction that is rolled back, before the real ones run.
  if (pg) {
    try {
      await migrationsOnDataPg(db, orm)
    } catch (e) {
      warnings.push({ check: 'migrations', message: `could not replay migrations on data: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
    }
  }
  await client.runMigrations()
  const schema = await import(join(root, 'app', 'db', 'schema.ts'))
  const core = await import(Bun.resolveSync(pg ? 'drizzle-orm/pg-core' : 'drizzle-orm/sqlite-core', root + '/'))

  // ---- load routers ------------------------------------------------------------------
  const apiDir = join(root, 'app', 'api')
  const indexText = existsSync(join(apiDir, 'index.ts')) ? readFileSync(join(apiDir, 'index.ts'), 'utf8') : ''
  const mountOf = (exportName: string) => indexText.match(new RegExp(`\\.route\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*,\\s*${exportName}\\s*\\)`))?.[1] ?? ''
  const files: { file: string; text: string; kind: Kind; account?: string; routers: Router[]; mount: Map<Router, string> }[] = []
  for (const name of readdirSync(apiDir).sort()) {
    if (!name.endsWith('.ts') || name === 'index.ts' || name.startsWith('_') || name.endsWith('.test.ts')) continue
    const file = `app/api/${name}`
    const text = readFileSync(join(apiDir, name), 'utf8')
    try {
      const mod = await import(join(apiDir, name))
      const entries = Object.entries(mod).filter(([, v]) => isRouter(v)) as [string, Router][]
      files.push({ file, text, ...headerOf(text), routers: entries.map(([, v]) => v), mount: new Map(entries.map(([k, v]) => [v, mountOf(k)])) })
    } catch (e) {
      errors.push({ check: 'probe', file, line: 1, message: `could not load the file: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the error; run bunx crmrails check again' })
    }
  }
  // Server-rendered public pages (app/site/*.ts) are mounted in server.ts, not in app/api/index.ts.
  const siteDir = join(root, 'app', 'site')
  if (existsSync(siteDir)) {
    for (const name of readdirSync(siteDir).sort()) {
      if (!name.endsWith('.ts') || name.startsWith('_') || name.endsWith('.test.ts')) continue
      const file = `app/site/${name}`
      const text = readFileSync(join(siteDir, name), 'utf8')
      try {
        const mod = await import(join(siteDir, name))
        const routers = Object.values(mod).filter((v) => isRouter(v)) as Router[]
        files.push({ file, text, kind: 'public', routers, mount: new Map() })
      } catch (e) {
        errors.push({ check: 'probe', file, line: 1, message: `could not load the file: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the error; run bunx crmrails check again' })
      }
    }
  }
  const routesOf = (f: (typeof files)[number]) => {
    const seen = new Set<string>()
    const out: { router: Router; method: string; path: string; shown: string }[] = []
    for (const router of f.routers) {
      for (const r of router.routes) {
        if (r.method === 'ALL' || r.method === 'HEAD' || r.method === 'OPTIONS') continue
        const key = `${r.method} ${r.path}`
        if (seen.has(key)) continue
        seen.add(key)
        const mount = f.mount.get(router) ?? ''
        out.push({ router, method: r.method, path: r.path, shown: mount ? mount + (r.path === '/' ? '' : r.path) : r.path })
      }
    }
    return out
  }
  stats.files = files.length
  // Payments (crmrails add payments): a fake provider takes the place of the real one for the whole probe, so routes that
  // start a payment run without the network, and the payments probe below can sign webhooks.
  const payMod = existsSync(join(apiDir, '_payments.ts')) ? await import(join(apiDir, '_payments.ts')).catch(() => null) : null
  const fakePay = payMod?.providers ? fakeProvider() : null
  if (fakePay) {
    payMod.providers[fakePay.provider.name] = fakePay.provider
    process.env.PAYMENTS_PROVIDER = fakePay.provider.name
  }

  // Notifications (crmrails add notifications): while manager B or account B calls a route, no message may go to a
  // person of manager A's side (account A's e-mail, its Telegram chat or phone, planted below). Checked on every call.
  const outboxWatch: { cookies: Set<string>; to: Set<string>; flagged: Set<string> } = { cookies: new Set(), to: new Set(), flagged: new Set() }
  // The role matrix watches the outbox too: while a person calls a route, the app may message only people of rows that
  // person may see, and each recipient only about rows the recipient may see (set up below with the rights table).
  const outboxActors = new Map<string, Actor>()
  let deactivatedId: number | null = null
  let messageLeak: ((m: Record<string, unknown>, sender: Actor) => Promise<string | null>) | null = null
  const outboxTop = async () => (schema.mailOutbox ? ((await db.select({ id: schema.mailOutbox.id }).from(schema.mailOutbox).orderBy(orm.desc(schema.mailOutbox.id)).limit(1))[0]?.id ?? 0) : 0)
  const call = async (router: Router, method: string, path: string, cookie?: string, json?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    const watched = !!cookie && method !== 'GET' && (outboxWatch.cookies.has(cookie) || outboxActors.has(cookie)) && !!schema.mailOutbox
    const top = watched ? await outboxTop() : 0
    try {
      const res = await router.request(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(json ?? {}) }, env())
      // PDFs, ZIPs (and .xlsx), gzip: opened, so the text inside is searched like any other answer.
      const out = { status: res.status, text: decodeBody(new Uint8Array(await res.arrayBuffer())) }
      if (watched && outboxWatch.cookies.has(cookie!)) await outboxLeak(router, method, path, top)
      if (watched && outboxActors.has(cookie!) && messageLeak) await outboxRights(router, method, path, top, outboxActors.get(cookie!)!)
      return out
    } catch (e) {
      return { status: 500, text: String(e) }
    }
  }
  /** The route of a file a call reached: its path with :params as any one segment. */
  function routeOfCall(f: (typeof files)[number], router: Router, method: string, path: string) {
    const bare = path.split('?')[0]
    const all = routesOf(f).filter((r) => r.router === router && r.method === method)
    return all.find((r) => new RegExp(`^${r.path.replace(/:[A-Za-z0-9_]+(\{[^}]*\})?\??/g, '[^/]+').replace(/\*/g, '.*')}$`).test(bare)) ?? all.find((r) => fill(r.path, 'x').split('/').length === bare.split('/').length)
  }
  /** A message a call sent to someone the caller may not reach, or about rows its recipient may not see. */
  async function outboxRights(router: Router, method: string, path: string, top: number, actor: Actor) {
    const rows = await db.select().from(schema.mailOutbox).where(orm.gt(schema.mailOutbox.id, top))
    for (const m of rows) {
      const why = await messageLeak!(m, actor)
      if (!why) continue
      const f = files.find((x) => x.routers.includes(router))
      const route = f ? routeOfCall(f, router, method, path) : undefined
      const key = `${f?.file} ${method} ${route?.path ?? path}`
      if (outboxWatch.flagged.has(key)) return
      outboxWatch.flagged.add(key)
      errors.push({ check: 'rights', file: f?.file, line: f && route ? lineOfRoute(f.text, method, route.path) : 1, message: `${method} ${route?.shown ?? path} called by ${actor.label} ${why}`, fix: 'pick recipients and what a message says with the same filters as the lists: visibleTo(c.get(\'user\'), <table>.ownerId) on every table the query reads (also the contacts it e-mails)' })
      return
    }
  }
  /** A message manager B's (or account B's) call sent to a person of A's side: an error naming the route. */
  async function outboxLeak(router: Router, method: string, path: string, top: number) {
    const rows = await db.select().from(schema.mailOutbox).where(orm.gt(schema.mailOutbox.id, top))
    const hit = rows.find((r: { to: string }) => outboxWatch.to.has(r.to))
    if (!hit) return
    const f = files.find((x) => x.routers.includes(router))
    const route = f ? routeOfCall(f, router, method, path) : undefined
    const key = `${f?.file} ${method} ${route?.path ?? path}`
    if (outboxWatch.flagged.has(key)) return
    outboxWatch.flagged.add(key)
    errors.push({
      check: 'notifications',
      file: f?.file,
      line: f && route ? lineOfRoute(f.text, method, route.path) : 1,
      message: `${method} ${route?.shown ?? path} called by someone who may not see the record sent a ${hit.channel ?? 'email'} message to a person of another manager's record`,
      fix: 'check the record with assertVisible (or mine() for accounts) before notify(); notify only people of rows the caller may see',
    })
  }

  // ---- sessions: two managers, and two portal accounts when the portal pack is installed ----
  const tables = Object.entries(schema).filter(([, v]) => orm.is(v, pg ? core.PgTable : core.SQLiteTable)) as [string, any][]
  const tableByName = new Map(tables.map(([, t]) => [orm.getTableName(t), t]))
  const users = schema.users
  const sessions = schema.sessions
  let guard: { SESSION_COOKIE?: string } = {}
  try {
    guard = await import(join(apiDir, '_guard.ts'))
  } catch {}
  const sid = guard.SESSION_COOKIE ?? 'sid'
  const later = new Date(Date.now() + 3600_000)
  // Organizations (crmrails create --tenants): managers A and B work in organization A; X (admin) and Y (manager) in B.
  const organizations = schema.organizations
  const tenant = !!organizations && 'orgId' in (orm.getTableColumns(users) as Record<string, unknown>)
  const org = async (slug: string, name: string) => (tenant ? ((await db.insert(organizations).values({ name, slug }).returning())[0].id as number) : undefined)
  const orgA = await org('probe-a', `${ORG_CANARY}-organizations`)
  const orgB = await org('probe-b', 'Probe organization B')
  const manager = async (n: string, { role = 'manager', orgId = orgA }: { role?: string; orgId?: number } = {}) => {
    const name = tenant && orgId === orgA ? `${ORG_CANARY}-users ${n}` : `Probe ${n}`
    const [u] = await db.insert(users).values({ email: `probe-${n}@crmrails.invalid`, name, passwordHash: 'x', role, ...(tenant ? { orgId } : {}) }).returning()
    const id = crypto.randomUUID()
    const row = sessionRowId(join(apiDir, '_guard.ts'), id)
    await db.insert(sessions).values({ id: row, userId: u.id, expiresAt: later })
    return { id: u.id as number, cookie: `${sid}=${id}`, session: row }
  }
  const A = await manager('a')
  const B = await manager('b')

  // ---- canary rows -------------------------------------------------------------------
  // Only rows that someone owns carry the canary text: tables with ownerId (staff) or with contactId and
  // no createdBy (a customer's rows). Parents created only to satisfy a foreign key (shared tables, lookups)
  // get neutral text, so a shared list that shows them is not a leak.
  const seeded = new Map<any, Record<string, unknown>>()
  const canaryRows: Record<string, unknown>[] = []
  // Every row of organization A, in insertion order (parents first): what the tenant probe watches.
  const orgRows: { table: any; id: unknown }[] = []
  const inProgress = new Set<any>()
  // Accounts of people outside the company (crmrails add accounts): crmrails.json "accounts" names each kind and its record table.
  type ClassesConfig = { key?: string; enrollments: string; series?: string; capacityKey?: string; teacher?: string; teacherKey?: string; teacherUser?: string; path?: string; accounts?: string; recordKey?: string }
  type InvoicesConfig = { customer: string; accounts?: string; monthly?: Record<string, { job?: string; link?: string; plant?: Record<string, unknown> }> }
  let config: { entities?: Record<string, unknown>; bookings?: Record<string, unknown>; classes?: Record<string, ClassesConfig>; invoices?: InvoicesConfig; accounts?: Record<string, { record: string; recordKey: string; sees: { table: string; by: string }[]; reads: string[] }> } = {}
  try {
    config = JSON.parse(readFileSync(join(root, 'crmrails.json'), 'utf8'))
  } catch {}
  // Places in classes (crmrails add classes --accounts <kind>) are rows an account sees through its record, like --sees.
  const classSees = (kind: string) =>
    Object.entries(config.classes ?? {})
      .filter(([plural, x]) => x.accounts === kind && x.recordKey && schema[x.enrollments] && schema[plural])
      .map(([plural, x]) => ({ table: x.enrollments, by: x.recordKey!, classes: plural, key: x.key ?? `${plural.replace(/es$|s$/, '')}Id` }))
  // Invoices of an account's record (crmrails add invoices --accounts <kind>): sent ones, as the account sees them.
  const invoiceSees = (kind: string) =>
    config.invoices?.accounts === kind && schema.invoices && schema.invoiceLines
      ? [
          { table: 'invoices', by: 'customerId', plant: { status: 'sent' } },
          { table: 'invoiceLines', by: 'customerId', plant: {} },
        ]
      : []
  const accountKinds = Object.entries(config.accounts ?? {}).filter(([k]) => schema[`${k}Accounts`] && schema[`${k}Sessions`])
  const accountTables = new Set(accountKinds.flatMap(([k]) => [schema[`${k}Accounts`], schema[`${k}Sessions`], schema[`${k}Invites`]]).filter(Boolean))
  const skipTable = (t: any) => [users, sessions, organizations].includes(t) || orm.getTableName(t).startsWith('portal_') || accountTables.has(t)
  const hasOrg = (t: any) => tenant && 'orgId' in (orm.getTableColumns(t) as Record<string, unknown>)
  const publicRead = publicReadTables(join(root, 'app', 'db'))
  const isPublicRead = (t: any) => publicRead.has(orm.getTableName(t)) || tables.some(([exp, tt]) => tt === t && publicRead.has(exp))
  // Public-read tables whose visitors see only some columns (crmrails add catalog): table → the column keys listed.
  const publicFields = new Map<any, Set<string>>()
  for (const spec of markedTables(join(root, 'app', 'db'), 'public-fields')) {
    const [name, col] = spec.split('.')
    const t = name && col ? (schema[name] ?? tableByName.get(name)) : undefined
    if (!t) continue
    const cols = orm.getTableColumns(t) as Record<string, any>
    const key = col in cols ? col : Object.entries(cols).find(([, c]) => c.name === col)?.[0]
    if (key) publicFields.set(t, new Set([...(publicFields.get(t) ?? []), key]))
  }
  // Comments on records (crmrails add comments): `// crmrails:comments: dealComments.dealId` in app/db marks a table whose
  // rows belong to the row their link points at. When that row is owned, they carry the canary like owned rows: manager B
  // must not read or delete the comments of manager A's deal.
  const commentParents = new Map<any, any>()
  for (const spec of markedTables(join(root, 'app', 'db'), 'comments')) {
    const [name, key] = spec.split('.')
    const t = schema[name] ?? tableByName.get(name)
    const col = t && key ? (orm.getTableColumns(t) as Record<string, any>)[key] : undefined
    const fk = col ? core.getTableConfig(t).foreignKeys.find((f: any) => f.reference().columns[0] === col) : undefined
    const parent = fk?.reference().foreignTable
    if (parent && 'ownerId' in (orm.getTableColumns(parent) as Record<string, unknown>)) commentParents.set(t, parent)
  }
  const isOwnedTable = (t: any) => {
    const cols = orm.getTableColumns(t) as Record<string, unknown>
    return 'ownerId' in cols || ('contactId' in cols && !('createdBy' in cols)) || commentParents.has(t)
  }

  /** A row the probe could not plant hides its table from every check: an error, not a warning. */
  const plantFix = (name: string) => `the probe fills every column itself (text, numbers, now, links to rows it planted); make the column that refused optional or give it a default, and keep business rules in the API (409) rather than in a CHECK of app/db; until then nothing is checked on ${name}`

  // ---- app/rights.ts: who may do what with each table, for every role (ROLES in app/db/auth.ts) and account kind ----
  const expOf = (t: any) => tables.find(([, tt]) => tt === t)?.[0]
  let RIGHTS: Record<string, Rights> = {}
  let ACCOUNT_RIGHTS: Record<string, { record: string; rights: Rights }> = {}
  let OWNER_STAYS: string[] = []
  let GLOBAL_UNIQUE: string[] = []
  let ADMIN_ONLY: string[] = []
  let ROW_RULES: Record<string, (user: any, table: string) => unknown> = {}
  const rightsFile = join(root, 'app', 'rights.ts')
  const hasRights = existsSync(rightsFile)
  if (hasRights) {
    try {
      const m = await import(rightsFile)
      RIGHTS = m.RIGHTS ?? {}
      ACCOUNT_RIGHTS = m.ACCOUNT_RIGHTS ?? {}
      OWNER_STAYS = m.OWNER_STAYS ?? []
      GLOBAL_UNIQUE = m.GLOBAL_UNIQUE ?? []
      ADMIN_ONLY = m.ADMIN_ONLY ?? []
      ROW_RULES = existsSync(join(apiDir, '_rights.ts')) ? ((await import(join(apiDir, '_rights.ts'))).ROW_RULES ?? {}) : {}
    } catch (e) {
      errors.push({ check: 'rights', file: 'app/rights.ts', line: 1, message: `could not load app/rights.ts: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the error; run bunx crmrails check again' })
    }
  } else {
    errors.push({ check: 'rights', message: 'app/rights.ts is missing: this app was made before crmrails kept rights in one table, and a new role there may get every row', fix: 'run bunx crmrails upgrade (it writes app/rights.ts from crmrails.json and wires it in; crmrails help rights)' })
  }
  const roleNames: string[] = [...new Set([...((orm.getTableColumns(users) as Record<string, any>).role?.enumValues ?? []), ...Object.keys(RIGHTS)])]
  const rightsLine = (needle: string) => {
    if (!hasRights) return 1
    const lines = readFileSync(rightsFile, 'utf8').split('\n')
    const i = lines.findIndex((l) => l.includes(needle))
    return i >= 0 ? i + 1 : 1
  }
  const fixRole = (r: string) => `ask the user what a ${r} may do, then add ${r}: { <table>: { rows: 'own', can: WORK } } to RIGHTS in app/rights.ts (${r}: {} gives nothing on purpose; crmrails help rights)`
  if (hasRights) {
    for (const r of roleNames) if (!(r in RIGHTS)) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('// crmrails:rights'), message: `role ${r} (ROLES in app/db/auth.ts) is not in RIGHTS, so it gets nothing; every role is declared there`, fix: fixRole(r) })
    const checkRights = (who: string, rights: Rights) => {
      for (const [exp, r] of Object.entries(rights ?? {})) {
        if (exp === '*') continue
        const t = schema[exp]
        if (!t || !orm.is(t, pg ? core.PgTable : core.SQLiteTable)) {
          errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine(`${exp}:`), message: `${who} names ${exp}, which app/db/schema.ts does not export`, fix: `use the table's name as exported from app/db/schema.ts (${tables.filter(([, x]) => !skipTable(x)).map(([e]) => e).slice(0, 12).join(', ')})` })
          continue
        }
        const cols = orm.getTableColumns(t) as Record<string, unknown>
        if (!['own', 'all', 'none', 'id'].includes(r.rows) && !(r.rows in cols) && !(r.rows in ROW_RULES)) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine(`${exp}:`), message: `${who}: ${exp} rows '${r.rows}' is neither own, all, none, a column of ${exp} nor a rule in ROW_RULES`, fix: `use a column of ${exp} that links to users (rows: 'assigneeId'), or add ${r.rows} to ROW_RULES in app/api/_rights.ts` })
        if (r.rows === 'own' && !('ownerId' in cols) && !('userId' in cols)) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine(`${exp}:`), message: `${who}: ${exp} has no ownerId, so rows: 'own' gives no rows`, fix: `use rows: 'all' (a shared table) or a column of ${exp} that links to users` })
        for (const h of r.hide ?? []) if (!(h in cols)) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine(`${exp}:`), message: `${who}: ${exp} hides ${h}, which is not a column of ${exp}`, fix: `name columns as in app/db (${Object.keys(cols).join(', ')})` })
        for (const sh of r.shows ?? []) {
          const [st, sf] = sh.split('.')
          if (!schema[st] || (sf !== '*' && !(sf in (orm.getTableColumns(schema[st]) as Record<string, unknown>)))) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine(`${exp}:`), message: `${who}: ${exp} shows ${sh}, which is not <table>.<column> of app/db`, fix: "write shows: ['contacts.name'] with the table's name from app/db/schema.ts" })
        }
      }
    }
    for (const [r, given] of Object.entries(RIGHTS)) checkRights(`RIGHTS.${r}`, given)
    for (const [k, a] of Object.entries(ACCOUNT_RIGHTS)) checkRights(`ACCOUNT_RIGHTS.${k}`, a.rights)
    // A table with an owner that no role but admin is given: visibleTo shows managers none of it. Say so, once per table.
    if (roleNames.includes('manager') && RIGHTS.manager) {
      for (const [exp, t] of tables) {
        if (skipTable(t) || !('ownerId' in (orm.getTableColumns(t) as Record<string, unknown>))) continue
        if (Object.entries(RIGHTS).some(([r, g]) => r !== 'admin' && g && exp in g)) continue
        errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('// crmrails:rights-manager'), message: `${exp} has an owner (ownerId), but app/rights.ts gives no role but admin anything on it: managers see none of it`, fix: `add ${exp}: { rows: 'own', can: WORK } to manager in app/rights.ts (or rows: 'none', can: [] if managers must not see it; ask the user)` })
      }
    }
  }
  // Tables the rights table speaks about: what is owned, what it lists, what generators made.
  const governed = new Set<string>()
  for (const [exp, t] of tables) if (!skipTable(t) && 'ownerId' in (orm.getTableColumns(t) as Record<string, unknown>)) governed.add(exp)
  for (const g of [...Object.values(RIGHTS), ...Object.values(ACCOUNT_RIGHTS).map((a) => a.rights)]) for (const exp of Object.keys(g ?? {})) if (exp !== '*' && schema[exp] && exp !== 'activities') governed.add(exp)
  for (const exp of [...Object.keys(config.entities ?? {}), ...Object.keys(config.bookings ?? {}), ...Object.keys(config.classes ?? {})]) if (schema[exp]) governed.add(exp)
  const commentLinks = new Map<string, [string, string]>()
  for (const [t, parent] of commentParents) {
    const spec = [...markedTables(join(root, 'app', 'db'), 'comments')].find((x) => schema[x.split('.')[0]] === t || tableByName.get(x.split('.')[0]) === t)
    const exp = expOf(t)
    const pexp = expOf(parent)
    if (spec && exp && pexp) commentLinks.set(exp, [pexp, spec.split('.')[1]])
  }
  const numberMarks = new Map<string, [string, string, number]>()

  // Every planted row's text carries a tag of its own (…deals.title-t12): a marker found in any answer leads back to one
  // row and one column, and app/rights.ts says who may see it (the rights probes below).
  let nextTag = 0
  const tagRows = new Map<number, { exp: string; id: unknown }>()
  const tagOfRow = new Map<Record<string, unknown>, number>()
  async function seed(table: any, overrides: Record<string, unknown> = {}, { canary = isOwnedTable(table) }: { canary?: boolean } = {}): Promise<Record<string, unknown>> {
    if (seeded.has(table) && !Object.keys(overrides).length) return seeded.get(table)!
    if (inProgress.has(table)) throw new Error(`circular reference through ${orm.getTableName(table)}`)
    inProgress.add(table)
    const tag = ++nextTag
    try {
      const name = orm.getTableName(table)
      // Rows of organization A carry ORG_CANARY; the visitor probe also reads it as staff-only on shared tables.
      const mark = `${canary ? CANARY : hasOrg(table) ? ORG_CANARY : isPublicRead(table) ? NEUTRAL : STAFF_ONLY}-${name}`
      const cols = orm.getTableColumns(table) as Record<string, any>
      const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
      const fkFor = new Map<string, { parent: any; column: any }>()
      for (const fk of core.getTableConfig(table).foreignKeys) {
        const ref = fk.reference()
        if (ref.columns.length === 1) fkFor.set(keyOf.get(ref.columns[0])!, { parent: ref.foreignTable, column: ref.foreignColumns[0] })
      }
      const row: Record<string, unknown> = {}
      for (const [key, col] of Object.entries(cols)) {
        if (key in overrides) {
          row[key] = overrides[key]
          continue
        }
        if (col.primary && col.dataType === 'number') continue
        if (key === 'ownerId' || key === 'createdBy') {
          row[key] = A.id
          continue
        }
        if (key === 'orgId' && tenant) {
          row[key] = orgA
          continue
        }
        const fk = fkFor.get(key)
        if (fk) {
          if (fk.parent === users) row[key] = A.id
          else if (fk.parent === table) continue
          else {
            try {
              const parent = await seed(fk.parent)
              row[key] = parent[[...Object.entries(orm.getTableColumns(fk.parent) as Record<string, any>)].find(([, c]) => c === fk.column)![0]]
            } catch (e) {
              if (col.notNull) throw e
            }
          }
          continue
        }
        if (col.primary) {
          row[key] = crypto.randomUUID()
          continue
        }
        if (col.enumValues?.length) {
          if (col.notNull && !col.hasDefault) row[key] = col.enumValues[0]
          continue
        }
        // A text column visitors may not see (not in // crmrails:public-fields): a value of its own, watched on public routes.
        const own = `${col.dataType === 'string' && publicFields.has(table) && !publicFields.get(table)!.has(key) ? `${PRIVATE}-${name}` : mark}.${key}-t${tag}`
        switch (col.dataType) {
          case 'string':
            row[key] = col.isUnique ? `${own}-${crypto.randomUUID().slice(0, 8)}` : own
            break
          case 'date':
            if (!col.hasDefault) row[key] = new Date()
            break
          case 'boolean':
            if (!col.hasDefault) row[key] = false
            break
          case 'number':
            if (!col.hasDefault && col.notNull) row[key] = 1
            break
          case 'bigint':
            if (!col.hasDefault && col.notNull) row[key] = 1n
            break
          case 'json':
            row[key] = { probe: own }
            break
          case 'buffer':
            if (col.notNull) row[key] = Buffer.from(own)
            break
          default:
            if (col.notNull && !col.hasDefault) row[key] = own
        }
      }
      const [inserted] = await db.insert(table).values(row).returning()
      const exp = tables.find(([, t]) => t === table)?.[0]
      if (exp && inserted && 'id' in inserted) {
        tagRows.set(tag, { exp, id: inserted.id })
        tagOfRow.set(inserted, tag)
      }
      if (hasOrg(table) && inserted.orgId === orgA) orgRows.push({ table, id: inserted.id })
      if (!Object.keys(overrides).length) {
        seeded.set(table, inserted)
        if (canary) {
          canaryRows.push(inserted)
          stats.seeded.push(name)
        }
      }
      return inserted
    } finally {
      inProgress.delete(table)
    }
  }

  const owned = tables.filter(([, t]) => ('ownerId' in orm.getTableColumns(t) || commentParents.has(t)) && !skipTable(t))
  for (const [, t] of owned) {
    try {
      await seed(t)
    } catch (e) {
      errors.push({ check: 'ownership', message: `could not seed ${orm.getTableName(t)}; leak probe skipped (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
    }
  }
  // Organization A also gets a row in every other table that has orgId (shared tables, the activity log).
  for (const [, t] of tables.filter(([, t]) => hasOrg(t) && !skipTable(t) && !seeded.has(t))) {
    try {
      await seed(t)
    } catch (e) {
      errors.push({ check: 'tenants', message: `could not seed ${orm.getTableName(t)}; organization probe skipped for it (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
    }
  }
  if (tenant) stats.orgSeeded = [...new Set(orgRows.map((r) => orm.getTableName(r.table) as string))]

  // Shared tables (no owner) get a staff-only row too, so a public route that hands them to visitors is caught.
  // In a tenant app the loop above has seeded them already (as organization A's rows); they are watched all the same.
  const sharedSeeded: string[] = []
  for (const [, t] of tables) {
    if (skipTable(t) || (seeded.has(t) && !hasOrg(t)) || isOwnedTable(t) || isPublicRead(t)) continue
    try {
      await seed(t)
      sharedSeeded.push(orm.getTableName(t))
      stats.shared.push(orm.getTableName(t))
    } catch (e) {
      errors.push({ check: 'public', message: `could not seed ${orm.getTableName(t)}; public leak probe skipped for it (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
    }
  }

  // Portal accounts: A is linked to the canary contact, B to a contact of its own.
  let portal: { A: string; B: string } | null = null
  const contactsTable = tableByName.get('contacts')
  if (schema.portalAccounts && schema.portalSessions && contactsTable) {
    try {
      let mod: { PORTAL_COOKIE?: string } = {}
      try {
        mod = await import(join(apiDir, '_portal.ts'))
      } catch {}
      const psid = mod.PORTAL_COOKIE ?? 'psid'
      const contactA = seeded.get(contactsTable) ?? (await seed(contactsTable))
      const [contactB] = await db.insert(contactsTable).values({ name: 'Probe portal B', ownerId: B.id }).returning()
      const account = async (contactId: unknown, n: string) => {
        const [acc] = await db.insert(schema.portalAccounts).values({ contactId, email: `portal-${n}@crmrails.invalid`, passwordHash: 'x' }).returning()
        const id = crypto.randomUUID()
        await db.insert(schema.portalSessions).values({ id, accountId: acc.id, expiresAt: later })
        return `${psid}=${id}`
      }
      portal = { A: await account(contactA.id, 'a'), B: await account(contactB.id, 'b') }
      // Rows that point at contact A (via contactId) are portal account A's data.
      for (const [, t] of tables) {
        if (skipTable(t) || seeded.has(t) || !isOwnedTable(t) || !('contactId' in orm.getTableColumns(t))) continue
        try {
          await seed(t)
        } catch (e) {
          errors.push({ check: 'portal', message: `could not seed ${orm.getTableName(t)}; portal leak probe skipped (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
        }
      }
    } catch (e) {
      warnings.push({ check: 'portal', message: `could not create portal probe accounts: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
    }
  }

  // Accounts (crmrails add accounts): for each kind, account A belongs to the planted (canary) row of its record table and
  // account B to a row of its own. Each table the kind sees gets one more canary row linked to A's record.
  type AccountProbe = { kind: string; cookieA: string; cookieB: string; accountA: Record<string, unknown>; recordTable: any; record: string; recordKey: string; recordA: Record<string, unknown>; sees: { table: string; by: string }[]; rows: [any, Record<string, unknown>][] }
  const accountProbes: AccountProbe[] = []
  for (const [kind, cfg] of accountKinds) {
    const recordTable = schema[cfg.record]
    if (!recordTable) {
      warnings.push({ check: 'accounts', message: `crmrails.json: the ${kind} accounts belong to ${cfg.record}, which app/db/schema.ts does not export; their probe is skipped` })
      continue
    }
    try {
      let mod: { COOKIE?: string } = {}
      try {
        mod = await import(join(apiDir, `_${kind}.ts`))
      } catch {}
      const cookieName = mod.COOKIE ?? `${kind}_sid`
      const recordCols = orm.getTableColumns(recordTable) as Record<string, unknown>
      const recordA = seeded.get(recordTable) ?? (await seed(recordTable))
      const ownerKey = 'ownerId' in recordCols ? 'ownerId' : 'createdBy' in recordCols ? 'createdBy' : null
      const recordB = await seed(recordTable, { id: undefined, ...(ownerKey ? { [ownerKey]: B.id } : {}) }, { canary: false })
      const account = async (record: Record<string, unknown>, name: string, email: string) => {
        const [row] = await db.insert(schema[`${kind}Accounts`]).values({ [cfg.recordKey]: record.id, email, name, passwordHash: 'x' }).returning()
        const id = crypto.randomUUID()
        await db.insert(schema[`${kind}Sessions`]).values({ id: sessionRowId(join(apiDir, `_${kind}.ts`), id), accountId: row.id, expiresAt: later })
        return { row, cookie: `${cookieName}=${id}` }
      }
      const a = await account(recordA, `${CANARY}-${kind}`, `${CANARY}-${kind}-a@crmrails.invalid`)
      const b = await account(recordB, `Probe ${kind} B`, `probe-${kind}-b@crmrails.invalid`)
      const rows: [any, Record<string, unknown>][] = []
      const sees = [...(cfg.sees ?? []), ...classSees(kind), ...invoiceSees(kind)]
      for (const s of sees) {
        if (!schema[s.table]) continue
        try {
          // A place goes in a class of its own that starts later (one place per record and class; a started class is closed).
          const own = 'classes' in s ? { [s.key]: (await seed(schema[s.classes], { startsAt: new Date(Date.now() + 3 * 86400_000), endsAt: new Date(Date.now() + 3 * 86400_000 + 3600_000) }, { canary: false })).id, startsAt: new Date(Date.now() + 3 * 86400_000) } : {}
          // A line of an invoice goes on an invoice of the same record (account A's own document).
          const onDoc = s.table === 'invoiceLines' ? { invoiceId: rows.find(([t]) => t === schema.invoices)?.[1].id } : {}
          rows.push([schema[s.table], await seed(schema[s.table], { [s.by]: recordA.id, ...own, ...('plant' in s ? s.plant : {}), ...onDoc }, { canary: true })])
        } catch (e) {
          errors.push({ check: 'accounts', message: `could not seed ${s.table} for ${kind} A; its probe is skipped (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(s.table) })
        }
      }
      accountProbes.push({ kind, cookieA: a.cookie, cookieB: b.cookie, accountA: a.row, recordTable, record: cfg.record, recordKey: cfg.recordKey, recordA, sees, rows })
      stats.accounts = [...(stats.accounts ?? []), kind]
    } catch (e) {
      warnings.push({ check: 'accounts', message: `could not create ${kind} probe accounts: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
    }
  }

  // Notifications: account A of each kind wants everything by Telegram (or SMS) at a chat and phone nobody else has.
  const notifyMod = config.notifications && schema.notifyContacts && existsSync(join(apiDir, '_notify.ts')) ? await import(join(apiDir, '_notify.ts')).catch(() => null) : null
  if (notifyMod && schema.mailOutbox) {
    const channels: string[] = (config.notifications as { channels?: string[] }).channels ?? []
    const kinds: string[] = typeof notifyMod.KINDS === 'function' ? notifyMod.KINDS().map((k: { key: string }) => k.key) : ['reminder', 'booking', 'assignment']
    const via = channels.includes('telegram') ? 'telegram' : 'sms'
    outboxWatch.cookies.add(B.cookie)
    for (const p of accountProbes) {
      const chat = `${CANARY}-chat-${p.kind}`
      const phone = `+1555${String(Date.now()).slice(-7)}${accountProbes.indexOf(p)}`
      await db.insert(schema.notifyContacts).values({ person: p.kind, personId: p.accountA.id, choices: Object.fromEntries(kinds.map((k) => [k, via])), telegramChatId: chat, phone, phoneVerifiedAt: new Date() })
      for (const x of [chat, phone, String(p.accountA.email)]) outboxWatch.to.add(x)
      outboxWatch.cookies.add(p.cookieB)
    }
  }

  // Hidden number columns (app/rights.ts hide: ['amountCents']) get a number of their own in the planted rows; answers are
  // searched for its digits with the separators taken out (80120037 as 801,200.37 or 801 200,37).
  let numberSeq = 0
  for (const g of [...Object.values(RIGHTS), ...Object.values(ACCOUNT_RIGHTS).map((a) => a.rights)]) {
    for (const [exp, r] of Object.entries(g ?? {})) {
      for (const h of r.hide ?? []) {
        const t = schema[exp]
        const col = t ? (orm.getTableColumns(t) as Record<string, any>)[h] : undefined
        if (!col || (col.dataType !== 'number' && col.dataType !== 'bigint')) continue
        for (const [tt, row] of seeded) {
          const tag = tt === t ? tagOfRow.get(row) : undefined
          if (!tag || [...numberMarks.values()].some(([e, f, g2]) => e === exp && f === h && g2 === tag)) continue
          const n = Number(`8${String(tag % 1000).padStart(3, '0')}${String(++numberSeq % 100).padStart(2, '0')}7`)
          try {
            await db.update(t).set({ [h]: col.dataType === 'bigint' ? BigInt(n) : n }).where(orm.eq(t.id, row.id))
            row[h] = n
            numberMarks.set(String(n), [exp, h, tag])
          } catch {}
        }
      }
    }
  }

  // The activity log tells what happened to each planted row: a line per owned row whose summary carries the row's tag, so
  // a timeline, an activity page, a search or an export that shows it to someone who may not see the row is caught.
  if (schema.activities) {
    const cols = orm.getTableColumns(schema.activities) as Record<string, unknown>
    if (['userId', 'entity', 'entityId', 'summary'].every((k) => k in cols)) {
      for (const row of canaryRows) {
        const tag = tagOfRow.get(row)
        const planted = tag ? tagRows.get(tag) : undefined
        if (!planted || !governed.has(planted.exp) || commentLinks.has(planted.exp) || typeof row.id !== 'number') continue
        const singular = (config.entities?.[planted.exp] as { singular?: string } | undefined)?.singular ?? planted.exp.replace(/ies$/, 'y').replace(/s$/, '')
        try {
          await db.insert(schema.activities).values({ userId: A.id, entity: singular, entityId: row.id, action: 'updated', summary: `${CANARY}-${orm.getTableName(schema[planted.exp])}.activity-t${tag}`, ...('orgId' in cols && tenant ? { orgId: orgA } : {}) })
        } catch {}
      }
    }
  }

  // ---- dated copies: rows planted "now" never meet a filter by a date relative to now (overdue, next 7 days, last month) ----
  // Every planted row with a date column gets copies whose dates are moved together into the past and the future; each
  // copy keeps the row's text (its canary), links and enum values, and gets new values in unique columns. They are not in
  // the id lists (routes with :id are called with the planted rows only): the GET probes find them by their text.
  // A child of a total with --min/--max gets a parent of its own per copy, so no planted parent's total moves.
  const boundedLinks = new Map<any, { link: string; parent: any }[]>()
  for (const x of Object.values((config as { totals?: Record<string, { table: string; child: string; link: string; min?: number; max?: number }> }).totals ?? {})) {
    if ((x.min === undefined && x.max === undefined) || !schema[x.child] || !schema[x.table]) continue
    boundedLinks.set(schema[x.child], [...(boundedLinks.get(schema[x.child]) ?? []), { link: x.link, parent: schema[x.table] }])
  }
  const uniqueKeys = (t: any) => {
    const cols = orm.getTableColumns(t) as Record<string, any>
    const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
    const out = new Set(Object.entries(cols).filter(([, c]) => c.isUnique).map(([k]) => k))
    for (const ix of core.getTableConfig(t).indexes) if (ix.config.unique) for (const c of ix.config.columns) if (keyOf.has(c)) out.add(keyOf.get(c)!)
    return out
  }
  const DAY = 86_400_000
  const months = (n: number) => (d: Date) => {
    const out = new Date(d)
    out.setMonth(out.getMonth() + n, Math.min(d.getDate(), 28))
    return out
  }
  // Yesterday, a month ago (in the calendar month before), 40 days ago (past a 30-day window), a year ago; tomorrow,
  // in 3 days (inside "next 7 days"), next month.
  const shifts = [(d: Date) => new Date(d.getTime() - DAY), months(-1), (d: Date) => new Date(d.getTime() - 40 * DAY), months(-12), (d: Date) => new Date(d.getTime() + DAY), (d: Date) => new Date(d.getTime() + 3 * DAY), months(1)]
  const plantDated = async (t: any, row: Record<string, unknown>, canary: boolean) => {
    const cols = orm.getTableColumns(t) as Record<string, any>
    const dates = Object.keys(cols).filter((k) => cols[k].dataType === 'date' && row[k] instanceof Date)
    if (!dates.length || !('id' in cols)) return
    const unique = uniqueKeys(t)
    const fks = new Set(core.getTableConfig(t).foreignKeys.map((fk: any) => Object.entries(cols).find(([, c]) => c === fk.reference().columns[0])?.[0]))
    const orgBefore = orgRows.length
    for (const shift of shifts) {
      const copy: Record<string, unknown> = { ...row }
      if (cols.id.primary && cols.id.dataType === 'number') delete copy.id
      else copy.id = crypto.randomUUID()
      for (const k of dates) copy[k] = shift(row[k] as Date)
      for (const k of unique) {
        if (fks.has(k) || ['id', 'ownerId', 'createdBy', 'orgId'].includes(k) || dates.includes(k)) continue
        const v = row[k]
        if (typeof v === 'string') copy[k] = `${v.replace(/-[0-9a-f]{8}$/, '')}-${crypto.randomUUID().slice(0, 8)}`
        else if (typeof v === 'number') copy[k] = 1_000_000 + Math.floor(Math.random() * 1_000_000_000)
      }
      try {
        for (const b of boundedLinks.get(t) ?? []) {
          const parentRow = seeded.get(b.parent)
          copy[b.link] = (await seed(b.parent, { id: undefined }, { canary: !!parentRow && canaryRows.includes(parentRow) })).id
        }
        await seed(t, copy, { canary })
      } catch {} // a copy the table refuses (a check, a unique index on other columns) is skipped; the planted row stays
    }
    orgRows.splice(orgBefore) // the tenant probe calls :id routes with orgRows; the copies are found by their text
  }
  for (const [t, row] of [...seeded.entries()]) if (!skipTable(t)) await plantDated(t, row, canaryRows.includes(row))
  for (const p of accountProbes) for (const [t, row] of p.rows) await plantDated(t, row, true)

  // ---- files: a real file in every column marked `// crmrails:files: <table>.<column>` (`[]`: a list of files) ----
  // The bytes carry the row's mark (so the leak probes below see them like any other text of the row) and a token of their own.
  const planted: { label: string; token: string; owned: boolean; publicRead: boolean; id: string }[] = []
  const fileColumns = markedTables(join(root, 'app', 'db'), 'files')
  if (fileColumns.size) {
    let uploads: string | undefined
    try {
      uploads = (await import(join(apiDir, '_files.ts'))).UPLOADS_DIR
    } catch {}
    for (const spec of fileColumns) {
      const m = spec.match(/^(\w+)\.(\w+)(\[\])?$/)
      const t = m ? (schema[m[1]] ?? tableByName.get(m[1])) : undefined
      const row = t ? seeded.get(t) : undefined
      if (!uploads || !m || !t || !(m[2] in (orm.getTableColumns(t) as Record<string, unknown>)) || !row) {
        warnings.push({ check: 'files', message: `could not plant a file for "${spec}" (crmrails:files in app/db); file download probe skipped for it`, fix: !uploads ? 'app/api/_files.ts must export UPLOADS_DIR' : 'write the marker as // crmrails:files: <table>.<column>, with [] after a column that holds a list of files' })
        continue
      }
      const name = orm.getTableName(t)
      const owned = isOwnedTable(t)
      const token = `crmrails-file-${crypto.randomUUID().slice(0, 8)}`
      const text = `%PDF-1.4\n${owned ? CANARY : hasOrg(t) ? ORG_CANARY : isPublicRead(t) ? NEUTRAL : STAFF_ONLY}-${name}.${m[2]}-t${tagOfRow.get(row) ?? 0} ${token}\n`
      plantedDir = join(uploads, 'crmrails-probe')
      mkdirSync(plantedDir, { recursive: true })
      // Two files in a list, so that a route reading file 1 is probed too.
      const stored = (m[3] ? [0, 1] : [0]).map((n) => {
        const path = `crmrails-probe/${crypto.randomUUID()}.pdf`
        writeFileSync(join(uploads, path), text)
        return { path, name: `probe-${n}.pdf`, mime: 'application/pdf', size: text.length }
      })
      const value = m[3] ? stored : stored[0]
      await db.update(t).set({ [m[2]]: value }).where(orm.eq(t.id, row.id))
      row[m[2]] = value // the probes that put a changed row back restore the file too
      planted.push({ label: `${m[1]}.${m[2]}`, token, owned, publicRead: isPublicRead(t), id: String(row.id) })
      // The rows linked to account A's record (crmrails add accounts) get the file too: account B must not download it.
      for (const p of accountProbes) {
        for (const [at, arow] of p.rows) {
          if (at !== t) continue
          await db.update(t).set({ [m[2]]: value }).where(orm.eq(t.id, arow.id))
          arow[m[2]] = value
        }
      }
    }
    stats.uploads = planted.map((p) => p.label)
  }

  const canaryIds = [...new Set(canaryRows.map((r) => String(r.id)).filter((v) => v !== 'undefined'))]
  // The planted rows as they are in the database now: a PATCH or DELETE that answers 2xx is a leak only if one of them
  // changed (ids repeat across tables, and a shared table that every manager may edit can have a row with the same id).
  const canaryTables = [...seeded.entries()].filter(([t, r]) => canaryRows.includes(r) && 'id' in orm.getTableColumns(t))
  const canaryState = async () => {
    const rows: unknown[] = []
    for (const [t, r] of canaryTables) rows.push((await db.select().from(t).where(orm.eq(t.id, r.id)))[0] ?? null)
    return JSON.stringify(rows)
  }
  // Public GET routes are also called with ?date=<today>&<link>Id=<seeded row> for every link column (masterId=…),
  // so a route that reads rows only when asked (the free slots of one master on one day) is probed with the planted rows.
  const asked = new URLSearchParams({ date: new Date().toISOString().slice(0, 10) })
  for (const [, t] of tables) {
    const cols = Object.entries(orm.getTableColumns(t) as Record<string, unknown>)
    for (const fk of core.getTableConfig(t).foreignKeys) {
      const ref = fk.reference()
      const parent = ref.columns.length === 1 && ref.foreignTable !== users ? seeded.get(ref.foreignTable) : undefined
      const key = cols.find(([, c]) => c === ref.columns[0])?.[0]
      if (parent && key && !asked.has(key)) asked.set(key, String(parent.id))
    }
  }
  const leaked = (text: string) => text.includes(CANARY)

  // Body for PATCH: the first required text field of the table named like the file, else of any canary table.
  const patchBodies = (file: string) => {
    const base = sqlName(file)
    const all = [...seeded.entries()].filter(([, r]) => canaryRows.includes(r)).map(([t]) => t)
    const own = all.filter((t) => orm.getTableName(t) === base || orm.getTableName(t) === base.replace(/^portal_/, ''))
    const bodies: Record<string, string>[] = []
    for (const t of own.length ? own : all) {
      const text = Object.entries(orm.getTableColumns(t) as Record<string, any>).find(([, c]) => c.dataType === 'string' && !c.enumValues?.length && !c.primary && c.notNull)
      if (text) bodies.push({ [text[0]]: `${CANARY}-edited` })
    }
    return bodies.length ? bodies.slice(0, 3) : [{}]
  }

  const fixAccess = 'register the route after .use("*", requireUser), or add requireUser/requireRole to it; if the user wants it open to anyone, put // crmrails:public on the first line of the file'
  const fixPortalAccess = 'register the route after .use("*", requirePortal) from ./_portal'
  const fixAccountAccess = (kind?: string) => `register the route after .use('*', requireAccount) from ./_${kind ?? '<kind>'}, and put // crmrails:account ${kind ?? '<kind>'} on the first line`

  for (const f of files) {
    const routes = routesOf(f)
    stats.routes += routes.length
    if (f.kind === 'public') continue // no session needed; their GET routes are leak-probed below
    // (a) access
    for (const r of routes) {
      const line = lineOfRoute(f.text, r.method, r.path)
      const path = fill(r.path, '1')
      const anon = await call(r.router, r.method, path)
      if (anon.status !== 401 && anon.status !== 403) {
        errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${anon.status} without sign-in`, fix: f.kind === 'portal' ? fixPortalAccess : f.kind === 'account' ? fixAccountAccess(f.account) : fixAccess })
        continue
      }
      if (f.kind === 'staff') {
        for (const p of accountProbes) {
          const res = await call(r.router, r.method, path, p.cookieA)
          if (res.status === 401 || res.status === 403) continue
          errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${res.status} to a ${p.kind} account (someone outside the company)`, fix: fixAccess })
          break
        }
      }
      if (f.kind === 'account') {
        const others = [{ cookie: A.cookie, who: 'a staff session' }, ...accountProbes.filter((p) => p.kind !== f.account).map((p) => ({ cookie: p.cookieA, who: `a ${p.kind} account` }))]
        for (const o of others) {
          const res = await call(r.router, r.method, path, o.cookie)
          if (res.status === 401 || res.status === 403) continue
          errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${res.status} to ${o.who}; these routes are for ${f.account} accounts only`, fix: fixAccountAccess(f.account) })
          break
        }
      }
      if (f.kind === 'staff' && portal) {
        const res = await call(r.router, r.method, path, portal.A)
        if (res.status !== 401 && res.status !== 403) errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${res.status} to a portal (customer) session`, fix: fixAccess })
      }
      if (f.kind === 'portal') {
        const res = await call(r.router, r.method, path, A.cookie)
        if (res.status !== 401 && res.status !== 403) errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${res.status} to a staff session; portal endpoints are for portal accounts only`, fix: fixPortalAccess })
      }
    }
  }

  // (a2) an edit with nothing in it, sent by the owner of the row: a 4xx says what is wrong, a 500 says nothing.
  const fixEmpty = "answer 400 when the body has no fields: if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })"
  for (const f of files) {
    if (f.kind !== 'staff') continue
    for (const r of routesOf(f)) {
      if ((r.method !== 'PATCH' && r.method !== 'PUT') || !r.path.includes(':')) continue
      for (const id of canaryIds) {
        const res = await call(r.router, r.method, fill(r.path, id), A.cookie, {})
        if (res.status < 500) continue
        errors.push({ check: 'input', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} answers ${res.status} to an empty body {} from the row's owner`, fix: fixEmpty })
        break
      }
    }
  }

  // (b) ownership / portal / public leaks: reads first, then edits, then deletes (a leaky delete removes the canary).
  const viewer = (kind: Kind) => (kind === 'portal' ? portal?.B : kind === 'staff' ? B.cookie : undefined)
  const exportOf = (sql: string) => tables.find(([, t]) => orm.getTableName(t) === sql)?.[0]
  const tableFor = (file: string) => {
    const base = sqlName(file)
    return exportOf(base) ?? exportOf(base.replace(/^portal_/, ''))
  }
  /** The table whose canary row is in the response: the one named like the file if it is there, else the first. */
  const leakedTable = (text: string, file: string) => {
    const names = [...new Set([...text.matchAll(/crmrails-canary-(\w+)/g)].map((m) => m[1]))].filter((n) => n !== 'edited' && exportOf(n))
    const own = tableFor(file)
    const hit = names.find((n) => exportOf(n) === own) ?? names[0]
    return hit ? exportOf(hit) : undefined
  }
  const contactsExport = exportOf('contacts')
  const exportNameOfTable = (t: any) => tables.find(([, tt]) => tt === t)?.[0] ?? orm.getTableName(t)
  /** A fix that names only columns that exist. */
  const leakFix = (kind: Kind, exp: string | undefined) => {
    const cols = exp ? (orm.getTableColumns(schema[exp]) as Record<string, unknown>) : {}
    if (exp && kind === 'portal' && 'contactId' in cols) return `filter the query (or join) that reads ${exp} with mine(c.get('account'), ${exp}.contactId) from ./_portal`
    if (exp && kind === 'staff' && 'ownerId' in cols) return `add visibleTo(c.get("user"), ${exp}.ownerId) to the query (or join) that reads ${exp}`
    const parent = exp ? commentParents.get(schema[exp]) : undefined
    if (parent && kind === 'staff') {
      const p = exportNameOfTable(parent)
      return `read the ${p} row with visibleTo(c.get("user"), ${p}.ownerId) first (404 when it is not there), then its ${exp}`
    }
    if (exp && kind === 'staff' && 'contactId' in cols && contactsExport) return `join ${contactsExport} and add visibleTo(c.get("user"), ${contactsExport}.ownerId) to the query that reads ${exp}`
    return kind === 'portal'
      ? "filter every query of this file with mine(c.get('account'), <table>.contactId) from ./_portal, on the customer's table it reads"
      : 'filter every query of this file with visibleTo(c.get("user"), <table>.ownerId) on the owned table it reads (or on the owned parent it joins)'
  }
  const who = (kind: Kind) => (kind === 'portal' ? 'another customer' : 'another manager')
  const sharedIds = sharedSeeded.map((n) => String(seeded.get(tableByName.get(n))?.id)).filter((v) => v !== 'undefined')
  /** The shared (staff-only) table whose row a visitor got: its STAFF_ONLY mark, or in a tenant app its ORG_CANARY mark. */
  const staffOnlyLeak = (text: string) => {
    for (const m of text.matchAll(new RegExp(`(${STAFF_ONLY}|${ORG_CANARY})-(\\w+)`, 'g'))) {
      const t = tableByName.get(m[2])
      if (m[1] === STAFF_ONLY || (t && !skipTable(t) && !isOwnedTable(t) && !isPublicRead(t))) return m[2]
    }
    return null
  }

  // (b0) organizations: every route of a staff file, called by an admin and a manager of organization B, must not
  // return a row of organization A or change one. Runs first: it puts back whatever a leaky route changed.
  if (tenant) {
    const X = await manager('x', { role: 'admin', orgId: orgB })
    const Y = await manager('y', { orgId: orgB })
    const callers = [
      { cookie: X.cookie, as: 'an admin' },
      { cookie: Y.cookie, as: 'a manager' },
    ]
    const byId = (t: any, id: unknown) => orm.eq(t.id, id)
    const watched = [
      ...[A, B].map((u) => ({ table: users, id: u.id, report: true })),
      ...[A, B].map((u) => ({ table: sessions, id: u.session, report: false })),
      { table: organizations, id: orgA, report: true },
      ...orgRows.map((r) => ({ ...r, report: true })),
    ]
    const read = async () => {
      const rows: (Record<string, unknown> | undefined)[] = []
      for (const w of watched) rows.push((await db.select().from(w.table).where(byId(w.table, w.id)))[0])
      return rows
    }
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
    const original = await read()
    /** The first reported row that a call changed or removed; every watched row is put back as it was. */
    const changedAndRestore = async () => {
      const now = await read()
      let hit: string | undefined
      for (const [i, w] of watched.entries()) {
        if (same(now[i], original[i])) continue
        if (w.report && !hit) hit = orm.getTableName(w.table)
        try {
          if (now[i]) await db.update(w.table).set(original[i]).where(byId(w.table, w.id))
          else await db.insert(w.table).values(original[i])
        } catch {}
      }
      return hit
    }
    const idsFor = (file: string) => {
      const own = tableFor(file)
      const mine = orgRows.filter((r) => schema[own ?? ''] === r.table).map((r) => String(r.id))
      const all = [...orgRows.map((r) => String(r.id)), String(A.id), String(B.id)]
      return [...new Set(file === 'app/api/users.ts' ? [String(A.id), String(B.id)] : mine.length ? mine : all)]
    }
    const tenantFix = (exp: string | undefined) => {
      const cols = exp ? (orm.getTableColumns(schema[exp]) as Record<string, unknown>) : {}
      if (exp && 'ownerId' in cols) return `keep visibleTo(c.get("user"), ${exp}.ownerId) in every query that reads ${exp}; it filters by organization first (app/api/_owned.ts)`
      if (exp && 'orgId' in cols) return `add inOrg(c.get("user"), ${exp}.orgId) to every query that reads or changes ${exp}`
      return 'filter every query of this file by organization: visibleTo(c.get("user"), <table>.ownerId) on owned tables, inOrg(c.get("user"), <table>.orgId) on the others'
    }
    /** A PATCH body for the file's own table (a required text column), else the owner probe's bodies. */
    const orgPatchBodies = (file: string) => {
      const own = tableFor(file)
      const text = own ? Object.entries(orm.getTableColumns(schema[own]) as Record<string, any>).find(([k, c]) => c.dataType === 'string' && !c.enumValues?.length && !c.primary && c.notNull && k !== 'passwordHash') : undefined
      return text ? [{ [text[0]]: `${ORG_CANARY}-edited` }] : patchBodies(file)
    }
    const orgLeak = (text: string) => /crmrails-(?:org)?canary-/.test(text)
    const orgLeakTable = (text: string, file: string) => {
      const names = [...new Set([...text.matchAll(/crmrails-(?:org)?canary-(\w+)/g)].map((m) => m[1]))].filter((n) => n !== 'edited' && exportOf(n))
      const own = tableFor(file)
      const hit = names.find((n) => exportOf(n) === own) ?? names[0]
      return hit ? exportOf(hit) : undefined
    }
    const flagged = new Set<string>()
    for (const phase of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE']) {
      for (const f of files) {
        if (f.kind !== 'staff') continue
        for (const r of routesOf(f)) {
          const key = `${f.file} ${r.method} ${r.path}`
          if (r.method !== phase || flagged.has(key)) continue
          const hasParams = r.path.includes(':')
          if (phase !== 'GET' && !hasParams) continue
          // The team file also manages invites: its /invites/:id routes get the ids of organization A's invites.
          const inviteIds = f.file === 'app/api/users.ts' && r.path.startsWith('/invites/') ? orgRows.filter((o) => o.table === schema.invites).map((o) => String(o.id)) : []
          const paths = hasParams ? [...new Set((inviteIds.length ? inviteIds : idsFor(f.file)).flatMap((id) => [fill(r.path, id), fillFirst(r.path, id)]))] : [fill(r.path, 'x')]
          const line = lineOfRoute(f.text, r.method, r.path)
          search: for (const caller of callers) {
            for (const path of paths) {
              if (phase === 'GET') {
                const res = await call(r.router, 'GET', path, caller.cookie)
                if (res.status < 300 && orgLeak(res.text)) {
                  const exp = orgLeakTable(res.text, f.file)
                  errors.push({ check: 'tenants', file: f.file, line, message: `GET ${r.shown} returned a row of another organization (table ${exp ?? '?'}) to ${caller.as} of that organization`, fix: tenantFix(exp ?? tableFor(f.file)) })
                  flagged.add(key)
                  break search
                }
                continue
              }
              for (const json of phase === 'DELETE' ? [undefined] : orgPatchBodies(f.file)) {
                const res = await call(r.router, phase, path, caller.cookie, json)
                const changed = await changedAndRestore()
                if (changed || (phase !== 'POST' && res.status >= 200 && res.status < 300)) {
                  const what = changed ? `changed a row of another organization (table ${changed})` : `answered ${res.status} on a row of another organization`
                  errors.push({ check: 'tenants', file: f.file, line, message: `${phase} ${r.shown} ${what}, called by ${caller.as} of that organization`, fix: tenantFix(changed ? exportOf(changed) : tableFor(f.file)) })
                  flagged.add(key)
                  break search
                }
              }
            }
          }
        }
      }
    }
  }

  // ---- helpers for the probes that change rows and put them back ----
  const exportNameOf = (t: any) => tables.find(([, tt]) => tt === t)?.[0]
  const snapshotOf = async (list: [any, Record<string, unknown>][]) => {
    const out: string[] = []
    for (const [t, r] of list) out.push(JSON.stringify((await db.select().from(t).where(orm.eq(t.id, r.id)))[0] ?? null))
    return out
  }
  /** Puts back every row of `list` that changed since `before`; returns their tables. */
  const restoreChanged = async (list: [any, Record<string, unknown>][], before: string[]) => {
    const now = await snapshotOf(list)
    const changed: any[] = []
    for (const [i, [t, r]] of list.entries()) {
      if (now[i] === before[i]) continue
      changed.push(t)
      try {
        if (now[i] !== 'null') await db.update(t).set(r).where(orm.eq(t.id, r.id))
        else await db.insert(t).values(r)
      } catch {}
    }
    return changed
  }
  const watchedCanaries = canaryTables as [any, Record<string, unknown>][]
  /** A row of manager A in the answer, found by its ownerId: rows without text carry no canary (a loan: links, dates). */
  const ownedByA = (text: string) => {
    try {
      const body = JSON.parse(text)
      const list = Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : body && typeof body === 'object' ? [body] : []
      return list.some((r: unknown) => !!r && typeof r === 'object' && (r as { ownerId?: unknown }).ownerId === A.id)
    } catch {
      return false
    }
  }
  /** The answer holds a row: a non-empty list ({ rows } or an array) or one object with an id. */
  const someRow = (text: string) => {
    try {
      const body = JSON.parse(text)
      const list = Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : null
      return list ? list.length > 0 : !!body && typeof body === 'object' && 'id' in body
    } catch {
      return false
    }
  }
  // The routers of tables made by crmrails add entity / add booking / add classes (and the payments router of add payments):
  // each one serves its table through allow().
  const roleTables = new Set([...Object.keys(config.entities ?? {}), ...Object.keys(config.bookings ?? {}), ...Object.keys(config.classes ?? {}), ...((config as { payments?: Record<string, unknown> }).payments ? ['payments'] : [])])

  // ---- accounts (crmrails add accounts): account B of each kind never reads, changes or adds to account A's rows ----
  /** A body for a new row of table t: every column a form would send, links to planted rows, then `overrides`. */
  const forge = (t: any, overrides: Record<string, unknown>) => {
    const out: Record<string, unknown> = {}
    const cols = orm.getTableColumns(t) as Record<string, any>
    const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
    const parents = new Map<string, any>()
    for (const fk of core.getTableConfig(t).foreignKeys) {
      const ref = fk.reference()
      if (ref.columns.length === 1) parents.set(keyOf.get(ref.columns[0])!, ref.foreignTable)
    }
    for (const [key, col] of Object.entries(cols)) {
      if (col.primary || ['ownerId', 'createdBy', 'orgId', 'createdAt', 'updatedAt'].includes(key)) continue
      if (parents.has(key)) {
        const parent = parents.get(key) === users ? undefined : seeded.get(parents.get(key))
        if (parent) out[key] = parent.id
      } else if (col.enumValues?.length) out[key] = col.enumValues[0]
      else if (col.dataType === 'string') out[key] = `${NEUTRAL}-${crypto.randomUUID().slice(0, 8)}`
      else if (col.dataType === 'number') out[key] = 1
      else if (col.dataType === 'boolean') out[key] = false
      else if (col.dataType === 'date') out[key] = new Date().toISOString()
    }
    return { ...out, ...overrides }
  }
  for (const p of accountProbes) {
    const mine = files.filter((f) => f.kind === 'account' && f.account === p.kind)
    const by = (exp: string | undefined) => p.sees.find((s) => s.table === exp)?.by
    const fixMine = (exp: string | undefined) =>
      by(exp) ? `filter every query of ${exp} with mine(c.get('account'), ${exp}.${by(exp)}) from ./_${p.kind}` : `return only rows linked to the account's ${p.record} row: mine(c.get('account'), <table>.<link>) from ./_${p.kind}`
    const watched = [...p.rows, ...watchedCanaries]
    const ids = [...new Set([...p.rows.map(([, r]) => String(r.id)), ...canaryIds])]
    // Account B has no rows of its own in the probe: on a route of a table it sees, any row in the answer is someone else's.
    for (const phase of ['GET', 'write']) {
     for (const f of mine) {
      for (const r of routesOf(f)) {
        const line = lineOfRoute(f.text, r.method, r.path)
        const table = r.path.split('/')[1]
        if ((r.method === 'GET') !== (phase === 'GET')) continue
        if (r.method === 'GET') {
          const seen = !!by(table) && !!schema[table]
          const own = seen ? p.rows.filter(([t]) => t === schema[table]).map(([, row]) => String(row.id)) : []
          for (const path of r.path.includes(':') ? [...new Set([...own, ...ids].flatMap((id) => [fill(r.path, id), fillFirst(r.path, id)]))] : [fill(r.path, 'x')]) {
            const res = await call(r.router, 'GET', path, p.cookieB)
            // The summary of their own record (crmrails add accounts): A's record by its id, even with no text of it.
            let summaryOfA = false
            if (r.path === '/summary' && res.status < 300) {
              try {
                summaryOfA = JSON.parse(res.text)?.id === p.recordA.id
              } catch {}
            }
            if (summaryOfA) {
              errors.push({ check: 'accounts', file: f.file, line, message: `GET ${r.shown} returned the ${p.record} row of another ${p.kind} to ${p.kind} B`, fix: `read the ${p.record} row with mine(c.get('account'), ${p.record}.id) from ./_${p.kind}` })
              break
            }
            if (res.status >= 300 || !(leaked(res.text) || (seen && someRow(res.text)))) continue
            const exp = leakedTable(res.text, f.file) ?? (exportOf(table) ? table : schema[table] ? table : undefined)
            errors.push({ check: 'accounts', file: f.file, line, message: `GET ${r.shown} ${/\/:\w+\/\w/.test(r.path) ? 'sent a file of a row' : 'returned a row'} of another ${p.kind} (table ${exp ?? '?'}) to ${p.kind} B`, fix: fixMine(exp ?? table) })
            break
          }
          continue
        }
        if (r.path.includes(':')) {
          let hit: string | undefined
          search: for (const id of ids) {
            for (const json of r.method === 'DELETE' ? [undefined] : patchBodies(f.file)) {
              const before = await snapshotOf(watched)
              await call(r.router, r.method, fill(r.path, id), p.cookieB, json)
              hit = (await restoreChanged(watched, before)).map(exportNameOf)[0]
              if (hit) break search
            }
          }
          if (hit) errors.push({ check: 'accounts', file: f.file, line, message: `${r.method} ${r.shown} let ${p.kind} B change a row of another ${p.kind} (table ${hit})`, fix: fixMine(hit) })
          continue
        }
        // A new row: B sends A's record as the link; the row must still be B's.
        const link = by(table)
        if (r.method !== 'POST' || !link || !schema[table]) continue
        const t = schema[table]
        const linkedToA = async () => ((await db.select({ n: orm.count() }).from(t).where(orm.eq(t[link], p.recordA.id)))[0]?.n ?? 0) as number
        const before = await linkedToA()
        const res = await call(r.router, 'POST', fill(r.path, 'x'), p.cookieB, forge(t, { [link]: p.recordA.id }))
        if (res.status < 300 && (await linkedToA()) > before) {
          errors.push({ check: 'accounts', file: f.file, line, message: `POST ${r.shown} let ${p.kind} B add a row of another ${p.kind} (${table}.${link} came from the request body)`, fix: `set ${link} from c.get('account').${p.recordKey}, never from the request body` })
        }
      }
     }
    }
    // Staff give access: manager B never invites to, lists or removes the accounts of manager A's record.
    const access = files.find((f) => f.file === `app/api/${p.kind}-access.ts`)
    if (access && 'ownerId' in (orm.getTableColumns(p.recordTable) as Record<string, unknown>)) {
      const accounts = schema[`${p.kind}Accounts`]
      for (const r of routesOf(access)) {
        const line = lineOfRoute(access.text, r.method, r.path)
        const fixSee = `check the ${p.record} row first: assertVisible(c.get('user'), ${p.record}, <id>, '...') from ./_owned`
        if (r.method === 'POST' && r.path === '/') {
          const res = await call(r.router, 'POST', '/', B.cookie, { [p.recordKey]: p.recordA.id, email: `probe-invite-${p.kind}@crmrails.invalid`, name: 'Probe invite' })
          if (res.status < 300) errors.push({ check: 'accounts', file: access.file, line, message: `POST ${r.shown} let manager B invite a ${p.kind} to manager A's ${p.record} row (answered ${res.status})`, fix: fixSee })
        } else if (r.method === 'GET' && r.path === '/') {
          const res = await call(r.router, 'GET', `/?${p.recordKey}=${p.recordA.id}`, B.cookie)
          if (res.status < 300 && leaked(res.text)) errors.push({ check: 'accounts', file: access.file, line, message: `GET ${r.shown} listed the ${p.kind} accounts of manager A's ${p.record} row to manager B`, fix: fixSee })
        } else if (r.method === 'DELETE' && r.path.includes(':')) {
          await call(r.router, 'DELETE', fill(r.path, String(p.accountA.id)), B.cookie)
          if (!(await db.select().from(accounts).where(orm.eq(accounts.id, p.accountA.id))).length) {
            await db.insert(accounts).values(p.accountA)
            errors.push({ check: 'accounts', file: access.file, line, message: `DELETE ${r.shown} let manager B remove a ${p.kind} account of manager A's ${p.record} row`, fix: fixSee })
          }
        }
      }
    }
  }

  // Visitors also look rows up by query parameters (?number=, ?phone=): try one known column of each planted row at a time.
  // Secret-looking columns (code, token, secret…) are never sent, so a lookup that also needs one stays green.
  const SECRET_COLUMN = /code|token|secret|key|hash|password|pin/i
  const lookupQueries: string[] = []
  const plantedValues = new Set<string>()
  for (const [t, row] of seeded) {
    if (isPublicRead(t)) continue
    for (const [k, v] of Object.entries(row)) {
      if (SECRET_COLUMN.test(k) || v === null || v === undefined || typeof v === 'object') continue
      plantedValues.add(String(v))
      const snake = k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
      for (const name of new Set([k, snake])) lookupQueries.push(new URLSearchParams({ [name]: String(v) }).toString())
    }
  }
  // A route may name its parameter differently from the column (?number= read into the id): also send every parameter
  // name the file reads from the query string, with each planted value, one at a time.
  const queryNamesOf = (text: string): string[] => {
    const names = new Set<string>()
    for (const m of text.matchAll(/(?:\.query|searchParams\.get)\(\s*['"`]([\w-]+)['"`]\s*\)/g)) names.add(m[1])
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*c\.req\.query\(\s*\)/g))
      for (const part of m[1].split(',')) {
        const name = part.split(':')[0].trim()
        if (/^\w+$/.test(name)) names.add(name)
      }
    return [...names].filter((n) => !SECRET_COLUMN.test(n))
  }
  const fileLookupQueries = (text: string): string[] => {
    const out: string[] = []
    for (const name of queryNamesOf(text)) for (const v of plantedValues) out.push(new URLSearchParams({ [name]: v }).toString())
    return out
  }

  // (b-files) every GET route with a path parameter, called with the planted row's id (other parameters 0) by whoever may not
  // see the row, must not answer the file's bytes. Staff see the files of shared rows by design; visitors see none of them
  // unless the table is public-read.
  const fileLeaks = new Set<string>()
  for (const f of files) {
    const cookie = viewer(f.kind)
    if (f.kind !== 'public' && !cookie) continue
    for (const r of routesOf(f)) {
      if (r.method !== 'GET' || !r.path.includes(':')) continue
      for (const p of planted) {
        if (f.kind === 'public' ? p.publicRead : !p.owned) continue
        const res = await call(r.router, 'GET', fillFirst(r.path, p.id), cookie)
        if (res.status >= 300 || !res.text.includes(p.token)) continue
        const [table] = p.label.split('.')
        const to = f.kind === 'public' ? 'a visitor' : who(f.kind)
        errors.push({
          check: 'files',
          file: f.file,
          line: lineOfRoute(f.text, r.method, r.path),
          message: `GET ${r.shown} sent a file of ${p.owned ? "manager A's" : 'a staff-only'} row (${p.label}) to ${to}`,
          fix:
            f.kind === 'public'
              ? `send files only from a route after requireUser that reads the row as GET /api/${table}/:id does (crmrails add entity writes GET /:id/<field>); if strangers really may download them, ask the user, then add // crmrails:public-read: ${table} to its app/db file`
              : `read the row with the filter of GET /:id before sendStored: .where(and(eq(${table}.id, id), visibleTo(c.get('user'), ${table}.ownerId)))`,
        })
        fileLeaks.add(`${f.file} ${r.path}`)
        break
      }
    }
  }

  if (canaryRows.length || sharedSeeded.length) {
    for (const phase of ['GET', 'PATCH', 'PUT', 'DELETE']) {
      for (const f of files) {
        const cookie = viewer(f.kind)
        if (f.kind === 'public' ? phase !== 'GET' : !cookie) continue
        for (const r of routesOf(f)) {
          if (r.method !== phase || (phase === 'GET' && fileLeaks.has(`${f.file} ${r.path}`))) continue
          const hasParams = r.path.includes(':')
          if (phase !== 'GET' && !hasParams) continue
          const ids = f.kind === 'public' ? [...new Set([...canaryIds, ...sharedIds, ...(tenant ? ['probe-a'] : [])])] : canaryIds // probe-a: organization A's slug
          const paths = hasParams
            ? ids.map((id) => fill(r.path, id))
            : [fill(r.path, 'x'), ...(f.kind === 'public' ? [`${fill(r.path, 'x')}?${asked}`, ...[...new Set([...lookupQueries, ...fileLookupQueries(f.text)])].map((q) => `${fill(r.path, 'x')}?${q}`)] : [])]
          const line = lineOfRoute(f.text, r.method, r.path)
          for (const path of paths) {
            if (phase === 'GET') {
              const res = await call(r.router, 'GET', path, cookie)
              const hidden = f.kind === 'public' && res.status < 300 ? res.text.match(new RegExp(`${PRIVATE}-(\\w+)\\.(\\w+)`)) : null
              if (hidden) {
                const exp = exportOf(hidden[1]) ?? hidden[1]
                errors.push({
                  check: 'public',
                  file: f.file,
                  line,
                  message: `public GET ${r.shown} returned ${exp}.${hidden[2]} to a visitor; the // crmrails:public-fields line of ${exp} does not list it`,
                  fix: `select only the listed columns (as app/api/<table>-catalog.ts does: db.select({ id: ${exp}.id, … })). If visitors really may see ${hidden[2]}, ask the user, then add ${exp}.${hidden[2]} to that line in app/db`,
                })
                break
              }
              const shared = f.kind === 'public' && res.status < 300 ? staffOnlyLeak(res.text) : null
              if (shared && !leaked(res.text)) {
                const exp = exportOf(shared) ?? shared
                errors.push({
                  check: 'ownership',
                  file: f.file,
                  line,
                  message: `public GET ${r.shown} returned rows of ${exp} to a visitor; that table is for signed-in staff only`,
                  fix: `do not return ${exp} to visitors. If strangers really may see it (a catalog, a price list), ask the user, then add the line // crmrails:public-read: ${shared} to the app/db file that defines it`,
                })
                break
              }
              if (res.status < 300 && (leaked(res.text) || (f.kind === 'staff' && ownedByA(res.text)))) {
                const exp = leakedTable(res.text, f.file)
                if (f.kind === 'public') {
                  const t = exp ?? 'owned tables'
                  errors.push({
                    check: 'ownership',
                    file: f.file,
                    line,
                    message: `public GET ${r.shown} returned a row owned by a manager (table ${t}) to a visitor`,
                    fix: `a public endpoint returns only what a stranger may see: select explicit columns from a shared table, or filter by a secret token; never return rows of ${t}`,
                  })
                } else {
                  errors.push({ check: 'ownership', file: f.file, line, message: `GET ${r.shown} returned a row owned by ${who(f.kind)}`, fix: leakFix(f.kind, exp ?? tableFor(f.file)) })
                }
                break
              }
            } else {
              let hit = 0
              for (const json of phase === 'DELETE' ? [undefined] : patchBodies(f.file)) {
                const before = await canaryState()
                const res = await call(r.router, phase, path, cookie, json)
                if (res.status >= 200 && res.status < 300 && ((await canaryState()) !== before || leaked(res.text))) hit = res.status
                if (hit) break
              }
              if (hit) {
                errors.push({ check: 'ownership', file: f.file, line, message: `${phase} ${r.shown} changed a row owned by ${who(f.kind)} (answered ${hit})`, fix: leakFix(f.kind, tableFor(f.file)) })
                break
              }
            }
          }
        }
      }
    }
  }

  // ---- joined rows: a row of manager B linked to a row of manager A ----
  // The API refuses such a link (assertVisible), but it still happens: an admin hands B a deal whose contact stays with A,
  // a contact moves to another manager, an import. So B's row is planted directly in the database, linked to A's planted
  // row by every link column to an owned table, and B calls every GET route of the staff files (lists, exports, records):
  // the names a list joins from the linked table must come back empty, as the generated code does with
  // leftJoin(contacts, and(eq(contacts.id, deals.contactId), visibleTo(user, contacts.ownerId))).
  const joinedRows: { table: any; id: unknown; links: string[] }[] = []
  const managerShows = new Set(Object.values(RIGHTS.manager ?? {}).flatMap((r) => [...(r.shows ?? [])]))
  for (const [, t] of tables) {
    const cols = orm.getTableColumns(t) as Record<string, any>
    if (skipTable(t) || !('ownerId' in cols) || !('id' in cols)) continue
    const links: string[] = []
    const overrides: Record<string, unknown> = { ownerId: B.id, ...('createdBy' in cols ? { createdBy: B.id } : {}) }
    for (const fk of core.getTableConfig(t).foreignKeys) {
      const ref = fk.reference()
      if (ref.columns.length !== 1 || ref.foreignTable === users || ref.foreignTable === t) continue
      const parent = seeded.get(ref.foreignTable)
      if (!parent || !canaryRows.includes(parent) || !('ownerId' in (orm.getTableColumns(ref.foreignTable) as Record<string, unknown>))) continue
      const key = Object.entries(cols).find(([, c]) => c === ref.columns[0])?.[0]
      const parentKey = Object.entries(orm.getTableColumns(ref.foreignTable) as Record<string, any>).find(([, c]) => c === ref.foreignColumns[0])?.[0]
      // A required link makes the row part of the parent's record (a ticket, an order or a request of one customer): whoever
      // it is assigned to works it and sees whom it is for. Only optional links (a deal's contact, a task's deal) are probed.
      if (!key || !parentKey || cols[key].notNull) continue
      overrides[key] = parent[parentKey]
      links.push(`${exportNameOfTable(t)}.${key} → ${exportNameOfTable(ref.foreignTable)}`)
    }
    if (!links.length) continue
    try {
      const row = await seed(t, overrides, { canary: false })
      joinedRows.push({ table: t, id: row.id, links })
    } catch (e) {
      errors.push({ check: 'ownership', message: `could not plant a row of ${orm.getTableName(t)} linked to manager A's rows; joined-row probe skipped for it (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
    }
  }
  if (joinedRows.length) {
    const ids = [...new Set(joinedRows.map((r) => String(r.id)))]
    for (const f of files) {
      if (f.kind !== 'staff') continue
      for (const r of routesOf(f)) {
        if (r.method !== 'GET' || errors.some((e) => e.file === f.file && e.message.startsWith(`GET ${r.shown} `))) continue
        const paths = r.path.includes(':') ? ids.map((id) => fill(r.path, id)) : [fill(r.path, 'x')]
        for (const path of paths) {
          const res = await call(r.router, 'GET', path, B.cookie)
          // Columns app/rights.ts says managers see through their own rows by design (shows: ['contacts.name']) do not count.
          const text = managerShows.size ? res.text.replace(MARK_RE, (m, _k, table, field) => (managerShows.has(`${exportOf(table) ?? table}.${field}`) ? '' : m)) : res.text
          if (res.status >= 300 || !leaked(text)) continue
          const exp = leakedTable(text, f.file)
          const toExp = joinedRows.flatMap((j) => j.links).filter((l) => !exp || l.endsWith(`→ ${exp}`))
          const own = tableFor(f.file)
          const via = toExp.some((l) => l.startsWith(`${own}.`)) ? toExp.filter((l) => l.startsWith(`${own}.`)) : toExp
          const on = via.length === 1 ? via[0].split(' → ')[0] : '<table>.<link>Id'
          errors.push({
            check: 'ownership',
            file: f.file,
            line: lineOfRoute(f.text, r.method, r.path),
            message: `GET ${r.shown} shows fields of a ${exp ?? 'owned'} row owned by another manager through a link from the user's own row (${via.join(', ') || 'a link column'})`,
            fix: exp ? `add visibleTo(c.get("user"), ${exp}.ownerId) to the join condition: .leftJoin(${exp}, and(eq(${exp}.id, ${on}), visibleTo(user, ${exp}.ownerId))); if whoever sees the row should see this column of the linked one by design, ask the user, then add shows: ['${exp}.<column>'] to the manager's line for ${own ?? 'the table'} in app/rights.ts` : leakFix('staff', own),
          })
          break
        }
      }
    }
    // Later probes start from the rows they planted themselves.
    for (const j of joinedRows) {
      try {
        await db.delete(j.table).where(orm.eq(j.table.id, j.id))
      } catch {}
      const i = orgRows.findIndex((o) => o.table === j.table && o.id === j.id)
      if (i >= 0) orgRows.splice(i, 1)
    }
  }

  // ---- links between tables, for the probes below ----
  /** Single-column links of a table: [column key, parent table, notNull]. */
  const linksOf = (t: any): { key: string; parent: any; required: boolean }[] => {
    const cols = orm.getTableColumns(t) as Record<string, any>
    const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
    return core.getTableConfig(t).foreignKeys.map((fk: any) => fk.reference()).filter((r: any) => r.columns.length === 1).map((r: any) => ({ key: keyOf.get(r.columns[0])!, parent: r.foreignTable, required: !!r.columns[0].notNull }))
  }
  const ownedTables = tables.filter(([, t]) => !skipTable(t) && 'ownerId' in (orm.getTableColumns(t) as Record<string, unknown>))
  /** Owned tables whose rows belong to a row of `t` (a required link to it): they change hands with it, unless OWNER_STAYS lists them. */
  const belongsTo = (t: any) => ownedTables.filter(([exp, c]) => c !== t && !OWNER_STAYS.includes(exp) && linksOf(c).some((l) => l.parent === t && l.required)).map(([exp, c]) => ({ exp, t: c, key: linksOf(c).find((l) => l.parent === t && l.required)!.key }))

  // ---- the role matrix: every role of app/db/auth.ts (and of app/rights.ts) against every staff route ----
  // A person of each role (manager B for managers; for any other role a new person owning nothing) calls every route. app/rights.ts says what the role may do with
  // each table: a table router answers 403 for an action it may not do; no answer may carry a column of a planted row it may
  // not see (rows, hidden fields; JSON, files, PDFs, ZIPs, timelines alike); no call may change a row it may not change.
  const kit = rightsKit({ db, orm, schema, rights: RIGHTS, accountRights: ACCOUNT_RIGHTS, rowRules: ROW_RULES, tagRows, exportOf: (n: string) => exportOf(n) ?? (schema[n] ? n : undefined), commentParents: commentLinks, governed, numberMarks })
  const routeFlagged = (f: { file: string }, method: string, shown: string) => errors.some((e) => e.file === f.file && e.message.includes(`${method} ${shown} `))
  const actionOf = (method: string, path: string) => (method === 'GET' ? (/\/export\/?$/.test(path) ? 'export' : 'read') : method === 'DELETE' ? 'delete' : method === 'POST' && !/\/(:\w+|bulk)(\/|$)/.test(path) ? 'create' : 'update')
  /** The table a staff file serves: the one in its allow('…'), else the one named like the file. */
  const tableOfFile = (f: { file: string; text: string }) => f.text.match(/allow\(\s*['"`](\w+)['"`]\s*\)/)?.[1] ?? tableFor(f.file)
  const sharedRows = sharedSeeded.map((n) => [tableByName.get(n), seeded.get(tableByName.get(n))] as [any, Record<string, unknown>]).filter(([t, r]) => t && r && 'id' in orm.getTableColumns(t))
  const watchedAll = [...watchedCanaries, ...sharedRows]
  const fixRead = (actor: Actor, exp: string, own: string | undefined, field: string, why: string) => {
    if (why.includes('hidden'))
      return own === exp
        ? `answer ${exp} only through its router with allow('${exp}') (it drops hidden fields), or leave ${field} out of this answer for roles that hide it; if the ${actor.role} should see it here, add shows: ['${exp}.${field}'] in app/rights.ts (ask the user)`
        : `leave ${exp}.${field} out of this answer for roles app/rights.ts hides it from (check rightOf(user.role, '${exp}')?.hide from ./_rights); if it is meant to be seen here, add shows: ['${exp}.${field}'] to the role's line for ${own ?? 'this table'} in app/rights.ts (ask the user)`
    if (own === exp)
      return `keep visibleTo(c.get('user'), ${exp}.ownerId) in every query of ${exp} and allow('${exp}') from ./_rights on the router; visibleTo (app/api/_owned.ts) must return rowsOf(user, ownerColumn) from ./_rights, which reads app/rights.ts`
    return `this answer reads ${exp} (a join, a count, a timeline, a file): filter it with visibleTo(c.get('user'), ${exp}.ownerId), or answer 403 unless can(user, '${exp}', 'read') from ./_rights. If the ${actor.role} should see it, give it ${exp} in app/rights.ts (ask the user)`
  }
  const isEverything = (g: Rights | undefined) => !!g && Object.keys(g).length === 1 && g['*']?.rows === 'all' && ['read', 'create', 'update', 'delete', 'export', 'reassign'].every((x) => g['*'].can.includes(x)) && !g['*'].hide?.length
  const matrixRoles = hasRights ? roleNames.filter((r) => r in RIGHTS && !(r === 'admin' && isEverything(RIGHTS.admin))) : []
  /** Who an address is: a user (by e-mail), an account of some kind, a person who chose Telegram or SMS. */
  const whoIs = async (to: string): Promise<Actor | null> => {
    const [u] = await db.select().from(users).where(orm.eq(users.email, to))
    if (u) return { label: u.id === deactivatedId ? 'a deactivated user' : `${u.role} ${u.name}`, role: u.role, id: u.id, deactivated: u.id === deactivatedId }
    for (const [kind, cfg] of accountKinds) {
      const accounts = schema[`${kind}Accounts`]
      const [acc] = await db.select().from(accounts).where(orm.eq(accounts.email, to))
      if (acc) return { label: `a ${kind} account`, account: kind, recordId: acc[cfg.recordKey] }
    }
    if (schema.notifyContacts) {
      const [n] = await db.select().from(schema.notifyContacts).where(orm.or(orm.eq(schema.notifyContacts.telegramChatId, to), orm.eq(schema.notifyContacts.phone, to)))
      if (n?.person === 'user') return whoIs(String((await db.select().from(users).where(orm.eq(users.id, n.personId)))[0]?.email ?? ''))
    }
    return null
  }
  messageLeak = async (m, sender) => {
    const to = String(m.to ?? '')
    const planted = markersIn(to).map((x) => tagRows.get(x.tag)).find(Boolean)
    if (planted) {
      const why = await kit.denied(sender, planted.exp, planted.id, 'email')
      return why ? `sent a message to a person of a ${planted.exp} row it may not see (app/rights.ts gives it ${kit.given(sender, planted.exp)})` : null
    }
    const actor = await whoIs(to)
    if (!actor) return null
    if (actor.deactivated) return 'sent a message to a deactivated user'
    const hit = await kit.forbidden([m.subject, m.text, m.html].filter(Boolean).join('\n'), actor)
    return hit ? `sent ${actor.label} a message naming ${hit.exp}.${hit.field} of a row the recipient may not see` : null
  }
  // A's rows linked to B's (the deals of B's company that A owns, A's contacts at B's company): what B's own record pages,
  // overviews and actions (e-mail everyone at this company) must not reach. Optional links only, as in the joined-row probe.
  const reverseRows: [any, Record<string, unknown>][] = []
  const reverseParents = new Map<any, Record<string, unknown>>()
  for (const [, t] of ownedTables) {
    for (const l of linksOf(t)) {
      if (l.required || l.parent === users || l.parent === t || skipTable(l.parent) || !('ownerId' in (orm.getTableColumns(l.parent) as Record<string, unknown>))) continue
      try {
        const pb = reverseParents.get(l.parent) ?? (await seed(l.parent, { id: undefined, ownerId: B.id, ...('createdBy' in (orm.getTableColumns(l.parent) as Record<string, unknown>) ? { createdBy: B.id } : {}) }, { canary: false }))
        reverseParents.set(l.parent, pb)
        reverseRows.push([t, await seed(t, { id: undefined, [l.key]: pb.id }, { canary: true })])
      } catch {}
    }
  }
  const reverseIds = [...new Set([...reverseParents.values()].map((r) => String(r.id)))]
  // Watched like the planted rows: a call that changes them is put back (B may delete B's company; A's rows stay A's).
  const reverseWatched = [...[...reverseParents.entries()], ...reverseRows] as [any, Record<string, unknown>][]
  const roleActors: { actor: Actor; cookie: string }[] = []
  for (const role of matrixRoles) {
    // A manager is manager B (the owner of B's rows above); every other role a new person who owns nothing.
    const R = role === 'manager' ? B : await manager(`role-${role}`, { role })
    const actor: Actor = { label: role === 'manager' ? 'manager B' : `the ${role} role`, role, id: R.id }
    roleActors.push({ actor, cookie: R.cookie })
    outboxActors.set(R.cookie, actor)
    stats.roles = [...(stats.roles ?? []), role]
    for (const f of files) {
      if (f.kind !== 'staff') continue
      const own = tableOfFile(f)
      const routed = !!own && (roleTables.has(own) || f.text.includes(`allow('${own}')`))
      for (const r of routesOf(f)) {
        if (routeFlagged(f, r.method, r.shown)) continue
        const line = lineOfRoute(f.text, r.method, r.path)
        const write = r.method !== 'GET'
        const action = actionOf(r.method, r.path)
        // (m1) the router of a table refuses what the role may not do with it.
        if (routed && own && !kit.may(actor, own, action)) {
          const before = await snapshotOf(watchedAll)
          const reverseBefore = await snapshotOf(reverseWatched)
          const res = await call(r.router, r.method, fill(r.path, '1'), R.cookie, write ? {} : undefined)
          await restoreChanged(watchedAll, before)
          await restoreChanged(reverseWatched, reverseBefore)
          if (res.status !== 401 && res.status !== 403) {
            errors.push({ check: 'rights', file: f.file, line, message: `${r.method} ${r.shown} answers ${res.status} to ${actor.label}, which may not ${action} ${own}; app/rights.ts gives it ${kit.given(actor, own)}`, fix: `start the router with .use('*', requireUser, allow('${own}')) from ./_rights; if the ${role} should ${action} ${own}, change its line in app/rights.ts (ask the user)` })
            continue
          }
        }
        if (!write) {
          // (m2) no answer carries a column of a planted row the role may not see.
          const g = own ? kit.rightOf(actor, own) : undefined
          const someOnly = routed && g && g.rows !== 'all' && 'ownerId' in (orm.getTableColumns(schema[own!]) as Record<string, unknown>)
          const ids = [...new Set([...canaryIds, ...sharedIds, ...reverseIds])]
          const paths = r.path.includes(':') ? [...new Set(ids.flatMap((id) => [fill(r.path, id), fillFirst(r.path, id)]))] : [fill(r.path, 'x'), `${fill(r.path, 'x')}?q=crmrails`]
          for (const path of paths) {
            const res = await call(r.router, 'GET', path, R.cookie)
            if (res.status >= 300) continue
            const hit = (await kit.forbidden(res.text, actor)) ?? (someOnly && someRow(res.text) && ownedByA(res.text) ? { exp: own!, field: 'ownerId', why: `only some rows of ${own}` } : null)
            if (!hit) continue
            const what = hit.why.includes('hidden') ? `${hit.exp}.${hit.field}` : `${hit.exp}.${hit.field} of a row`
            errors.push({ check: 'rights', file: f.file, line, message: `GET ${r.shown} showed ${what} to ${actor.label}; app/rights.ts gives it ${kit.given(actor, hit.exp)}`, fix: fixRead(actor, hit.exp, own, hit.field, hit.why) })
            break
          }
          continue
        }
        // (m3) no call changes a planted row the role may not change (nor messages someone it may not reach).
        const actionIds = [...new Set([...reverseIds, ...canaryIds, ...sharedIds])]
        if (!r.path.includes(':') && (r.method !== 'POST' || (routed && r.path === '/'))) continue
        const tries = r.path.includes(':')
          ? actionIds.flatMap((id) => (r.method === 'DELETE' ? [undefined] : patchBodies(f.file)).map((json) => ({ path: fill(r.path, id), json })))
          : [{ ids: reverseIds.map(Number) }, { ids: actionIds.map(Number).filter(Number.isInteger).slice(0, 50) }, { id: Number(reverseIds[0] ?? canaryIds[0]) }].map((json) => ({ path: fill(r.path, 'x'), json: json as Record<string, unknown> | undefined }))
        let hit: string | undefined
        search: for (const { path, json } of tries) {
          {
            const before = await snapshotOf(watchedAll)
            const reverseBefore = await snapshotOf(reverseWatched)
            await call(r.router, r.method, path, R.cookie, json)
            const now = await snapshotOf(watchedAll)
            await restoreChanged(watchedAll, before)
            await restoreChanged(reverseWatched, reverseBefore)
            for (const [i, [t, row]] of watchedAll.entries()) {
              if (now[i] === before[i]) continue
              const exp = expOf(t) ?? orm.getTableName(t)
              const did = now[i] === 'null' ? 'delete' : 'update'
              if (!governed.has(exp) && !commentLinks.has(exp)) continue
              if (kit.may(actor, exp, did) && !(await kit.denied(actor, exp, row.id, 'id'))) continue
              hit = `${did === 'delete' ? 'deleted' : 'changed'} a row of ${exp}; app/rights.ts gives it ${kit.given(actor, exp)}`
              break search
            }
          }
        }
        if (hit) errors.push({ check: 'rights', file: f.file, line, message: `${r.method} ${r.shown} let ${actor.label}: ${hit}`, fix: own && roleTables.has(own) ? `keep allow('${own}') on the router and visibleTo(c.get('user'), <table>.ownerId) in the query that changes the row; check can(user, '<table>', '${action}') from ./_rights in a route that changes another table` : `read the row with visibleTo(c.get('user'), <table>.ownerId) first and answer 403 unless can(user, '<table>', '<action>') from ./_rights` })
      }
    }
  }

  // Account A of each kind on its own routes: what ACCOUNT_RIGHTS hides of its rows, and staff tables it is not given (an
  // internal deal title in the PDF of its invoice), never show. Account B's view of A's rows is the accounts probe above.
  for (const p of accountProbes) {
    const given = ACCOUNT_RIGHTS[p.kind]
    if (!given) {
      if (hasRights) errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('// crmrails:account-rights'), message: `${p.kind} accounts (crmrails.json) are not in ACCOUNT_RIGHTS, so check cannot tell what they may see`, fix: `add ${p.kind}: { record: '${p.record}', rights: { ${p.record}: { rows: 'id', can: LOOK }${p.sees.map((x) => `, ${x.table}: { rows: '${x.by}', can: LOOK }`).join('')} } } to ACCOUNT_RIGHTS in app/rights.ts` })
      continue
    }
    const actor: Actor = { label: `${p.kind} A`, account: p.kind, recordId: p.recordA.id }
    // Places in classes and the payments of an account are theirs through crmrails.json; only owned staff tables and hidden fields count here.
    const counts = async (text: string) => {
      const hit = await kit.forbidden(text, actor)
      if (!hit) return null
      const t = schema[hit.exp]
      const staff = t && 'ownerId' in (orm.getTableColumns(t) as Record<string, unknown>) && hit.exp !== 'payments' && !p.sees.some((x) => x.table === hit.exp)
      return hit.why.includes('hidden') || staff ? hit : null
    }
    const ids = [...new Set([...p.rows.map(([, r]) => String(r.id)), String(p.recordA.id)])]
    for (const f of files.filter((x) => x.kind === 'account' && x.account === p.kind)) {
      for (const r of routesOf(f)) {
        if (r.method !== 'GET' || routeFlagged(f, 'GET', r.shown)) continue
        for (const path of r.path.includes(':') ? [...new Set(ids.flatMap((id) => [fill(r.path, id), fillFirst(r.path, id)]))] : [fill(r.path, 'x')]) {
          const res = await call(r.router, 'GET', path, p.cookieA)
          if (res.status >= 300) continue
          const hit = await counts(res.text)
          if (!hit) continue
          errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'GET', r.path), message: `GET ${r.shown} showed ${p.kind} A ${hit.exp}.${hit.field}${hit.why.includes('hidden') ? ', which app/rights.ts hides from them' : ` of a staff row; ACCOUNT_RIGHTS gives ${p.kind} accounts ${kit.given(actor, hit.exp)}`}`, fix: hit.why.includes('hidden') ? `leave ${hit.field} out of the answer (the *Fields objects at the top of the file say what they see of a row)` : `do not join or print ${hit.exp} in what ${p.kind} accounts get; if they should see it, ask the user, then add it to ACCOUNT_RIGHTS.${p.kind} in app/rights.ts` })
          break
        }
      }
    }
  }
  for (const [t, row] of reverseRows) await db.delete(t).where(orm.eq(t.id, row.id)).catch(() => {})

  // ---- classes (crmrails add classes): a teacher sees and changes only their own classes; nobody outside sees the people ----
  // Teacher A gets a class (with a series, if the app has them) and a person in it; teacher B, a class of their own. Teacher B
  // calls every staff route of the classes file: no answer may carry teacher A's class or person, no call may change them,
  // and no POST may add a class for teacher A. Visitors (public routes) and accounts (account routes) may never get the
  // person's name, e-mail or phone. Changed rows are put back after each call.
  for (const [plural, cfg] of Object.entries(config.classes ?? {})) {
    const C = schema[plural]
    const E = schema[cfg.enrollments]
    const S = cfg.series ? schema[cfg.series] : undefined
    const key = cfg.key ?? `${plural.replace(/es$|s$/, '')}Id`
    if (!C || !E || !(key in (orm.getTableColumns(E) as Record<string, unknown>))) {
      warnings.push({ check: 'classes', message: `crmrails.json: classes ${plural} name tables or columns app/db does not have; their probe is skipped` })
      continue
    }
    stats.classes = [...(stats.classes ?? []), plural]
    const MARK = 'crmrails-classcanary'
    const TA = await manager(`teacher-a-${plural}`)
    const TB = await manager(`teacher-b-${plural}`)
    const tk = cfg.teacherKey
    const teacherTable = cfg.teacher && cfg.teacher !== 'users' ? (schema[cfg.teacher] ?? tableByName.get(cfg.teacher)) : undefined
    let tA: unknown = null
    let tB: unknown = null
    try {
      if (tk && cfg.teacher === 'users') [tA, tB] = [TA.id, TB.id]
      else if (tk && teacherTable && cfg.teacherUser) [tA, tB] = [(await seed(teacherTable, { [cfg.teacherUser!]: TA.id }, { canary: false })).id, (await seed(teacherTable, { [cfg.teacherUser!]: TB.id }, { canary: false })).id]
    } catch (e) {
      warnings.push({ check: 'classes', message: `could not add teachers for ${plural}; the teacher probe is skipped (${String((e as Error)?.message ?? e).split('\n')[0]})` })
    }
    const capKey = cfg.capacityKey ?? 'capacity'
    const start = new Date(Date.now() + 2 * 86400_000)
    const end = new Date(start.getTime() + 3600_000)
    const today = new Date().toISOString().slice(0, 10)
    const addClass = async (title: string, teacher: unknown) => (await db.insert(C).values({ title, startsAt: start, endsAt: end, [capKey]: 10, ...(tk ? { [tk]: teacher } : {}) }).returning())[0]
    const addPlace = async (classId: unknown, name: string) => (await db.insert(E).values({ [key]: classId, name, email: `${name.replace(/\W+/g, '-')}@crmrails.invalid`, phone: `${name}-phone`, status: 'enrolled', startsAt: start }).returning())[0]
    const classA = await addClass(`${MARK} class of teacher A`, tA)
    const classB = await addClass('Probe class of teacher B', tB)
    const placeA = await addPlace(classA.id, `${MARK} person`)
    await addPlace(classB.id, 'Probe person of teacher B')
    const seriesA = S ? (await db.insert(S).values({ title: `${MARK} series of teacher A`, weekday: 3, startMinutes: 600, minutes: 60, [capKey]: 10, fromDate: today, ...(tk ? { [tk]: tA } : {}) }).returning())[0] : undefined
    const person = (text: string) => text.includes(`${MARK} person`) || text.includes(`${MARK}-person@`) || text.includes(`${MARK} person-phone`)
    const fixPeople = `answer only titles, times and places left (openClasses in app/api/_${plural}.ts); a person sees their own place only through its private link or their account`

    // (c1) visitors and accounts: the people of a class never show.
    const outside = files.filter((f) => f.kind === 'public' || f.kind === 'account')
    const queries = ['', `?from=${today}`, `?from=${start.toISOString().slice(0, 10)}`, `?date=${start.toISOString().slice(0, 10)}`, `?${key}=${classA.id}`]
    for (const f of outside) {
      const cookies = f.kind === 'account' ? accountProbes.filter((p) => p.kind === f.account).map((p) => p.cookieB) : [undefined]
      for (const r of routesOf(f)) {
        if (r.method !== 'GET') continue
        const paths = r.path.includes(':') ? [classA.id, placeA.id].map((id) => fill(r.path, String(id))) : queries.map((q) => fill(r.path, 'x') + q)
        let hit = false
        for (const cookie of cookies) {
          for (const path of paths) {
            const res = await call(r.router, 'GET', path, cookie)
            if (res.status >= 300 || !person(res.text)) continue
            errors.push({ check: 'classes', file: f.file, line: lineOfRoute(f.text, 'GET', r.path), message: `${f.kind === 'public' ? 'public ' : ''}GET ${r.shown} showed ${f.kind === 'public' ? 'a visitor' : `${f.account} B`} the name, e-mail or phone of someone with a place in ${plural}`, fix: fixPeople })
            hit = true
            break
          }
          if (hit) break
        }
      }
    }

    // (c2) teacher B on the staff routes: none of teacher A's class, series or people; no change to them; no class for A.
    const staffFile = files.find((f) => f.file === `app/api/${plural}.ts` && f.kind === 'staff')
    if (staffFile && tA !== null) {
      const fixTeacher = `filter every query of ${plural} with seenBy(c.get('user')) or classFor(c.get('user'), id) from ./_${plural} (teachesOnly: a teacher sees only their own classes); a new class or series goes through assertTeacher`
      const watched: [any, Record<string, unknown>][] = [
        [C, classA],
        [E, placeA],
        ...(S && seriesA ? [[S, seriesA] as [any, Record<string, unknown>]] : []),
      ]
      const peopleOfA = async () => ((await db.select({ n: orm.count() }).from(E).where(orm.eq(E[key], classA.id)))[0]?.n ?? 0) as number
      const classesOfA = async () => ((await db.select({ n: orm.count() }).from(C).where(orm.eq(C[tk!], tA)))[0]?.n ?? 0) as number
      const seriesOfA = async () => (S ? (((await db.select({ n: orm.count() }).from(S).where(orm.eq(S[tk!], tA)))[0]?.n ?? 0) as number) : 0)
      const counts = async () => [await peopleOfA(), await classesOfA(), await seriesOfA()].join()
      const ids = [...new Set([classA.id, placeA.id, seriesA?.id].filter((v) => v !== undefined).map(String))]
      const bodies: Record<string, unknown>[] = [
        {},
        { title: `${MARK}-edited` },
        { status: 'cancelled' },
        { [capKey]: 1 },
        { marks: [{ id: placeA.id, attendance: 'present' }] },
        { name: 'Probe teacher B adds', email: 'probe-class-b@crmrails.invalid' },
        { until: today },
      ]
      const newClass = { title: 'Probe class for teacher A', startsAt: start.toISOString(), minutes: 60, [capKey]: 5, [tk!]: tA, weekday: 3, time: '10:00', from: today }
      for (const r of routesOf(staffFile)) {
        const line = lineOfRoute(staffFile.text, r.method, r.path)
        if (r.method === 'GET') {
          const paths = r.path.includes(':') ? ids.map((id) => fill(r.path, id)) : ['', `?from=${today}&to=${new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10)}`].map((q) => fill(r.path, 'x') + q)
          for (const path of paths) {
            const res = await call(r.router, 'GET', path, TB.cookie)
            if (res.status >= 300 || !res.text.includes(MARK)) continue
            errors.push({ check: 'classes', file: staffFile.file, line, message: `GET ${r.shown} showed teacher B a class of teacher A${person(res.text) ? ' and the people in it' : ''}`, fix: fixTeacher })
            break
          }
          continue
        }
        let hit: string | null = null
        const tries = r.path.includes(':') ? ids.flatMap((id) => bodies.map((json) => ({ path: fill(r.path, id), json }))) : r.method === 'POST' ? [{ path: fill(r.path, 'x'), json: newClass as Record<string, unknown> }] : []
        for (const t of tries) {
          const before = await snapshotOf(watched)
          const n = await counts()
          await call(r.router, r.method, t.path, TB.cookie, t.json)
          const changed = (await restoreChanged(watched, before)).map((x) => exportNameOf(x))
          if ((await counts()) !== n) {
            hit = r.path.includes(':') ? `added or removed a place in a class of teacher A (${plural})` : `added a class or series for teacher A (${plural})`
            await db.delete(E).where(orm.and(orm.eq(E[key], classA.id), orm.ne(E.id, placeA.id)))
            if (tk) await db.delete(C).where(orm.and(orm.eq(C[tk], tA), orm.ne(C.id, classA.id)))
            if (S && tk && seriesA) await db.delete(S).where(orm.and(orm.eq(S[tk], tA), orm.ne(S.id, seriesA.id)))
            if (!(await db.select().from(E).where(orm.eq(E.id, placeA.id))).length) await db.insert(E).values(placeA)
          } else if (changed.length) hit = `changed a row of ${changed.join(', ')} that belongs to teacher A`
          if (hit) break
        }
        if (hit) errors.push({ check: 'classes', file: staffFile.file, line, message: `${r.method} ${r.shown} let teacher B: ${hit}`, fix: fixTeacher })
      }
    }
  }

  // ---- bulk routes (crmrails add bulk): POST or PATCH <…>/bulk with { ids, set } or { ids, delete: true } ----
  // Manager B sends the ids of manager A's rows (the file's own table first, then every planted id) with each kind of
  // change: delete, a new owner, every other value of each enum column, an edited text. If one of A's rows changes, the
  // route edits rows B may not see. Changed rows are put back after each call, so one leak does not hide the next.
  const bulk = files.filter((f) => f.kind === 'staff').flatMap((f) => routesOf(f).filter((r) => (r.method === 'POST' || r.method === 'PATCH') && /\/bulk$/.test(r.path)).map((r) => ({ f, r })))
  if (bulk.length && watchedCanaries.length) {
    stats.bulk = bulk.map(({ r }) => r.shown)
    const planted = [...new Set(canaryIds.map(Number).filter((n) => Number.isInteger(n)))]
    for (const { f, r } of bulk) {
      const own = tableFor(f.file)
      const t = own ? schema[own] : undefined
      const row = t ? seeded.get(t) : undefined
      const sets: Record<string, unknown>[] = [{ ownerId: B.id }]
      for (const [k, c] of Object.entries(t ? (orm.getTableColumns(t) as Record<string, any>) : {})) {
        const other = c.enumValues?.find((v: string) => v !== row?.[k])
        if (other) sets.push({ [k]: other })
      }
      sets.push(...patchBodies(f.file).filter((b) => Object.keys(b).length))
      const idSets = [...(row && canaryRows.includes(row) ? [[Number(row.id)]] : []), planted]
      const bodies = idSets.flatMap((ids) => [{ ids, delete: true }, ...sets.map((set) => ({ ids, set })), ...sets.map((set) => ({ ids, ...set }))])
      for (const json of bodies) {
        const before = await snapshotOf(watchedCanaries)
        await call(r.router, r.method, fill(r.path, 'x'), B.cookie, json)
        const hit = (await restoreChanged(watchedCanaries, before)).map(exportNameOf)[0]
        if (!hit) continue
        const owner = 'ownerId' in (orm.getTableColumns(schema[hit] ?? {}) as Record<string, unknown>)
        errors.push({
          check: 'ownership',
          file: f.file,
          line: lineOfRoute(f.text, r.method, r.path),
          message: `${r.method} ${r.shown} let manager B change manager A's rows (table ${hit}) by sending their ids`,
          fix: owner
            ? `select the rows with and(inArray(${hit}.id, ids), visibleTo(c.get('user'), ${hit}.ownerId)), answer 404 for the whole batch when one is missing, and change or delete each with visibleRow(user, id)`
            : `read each row with the filter of GET /:id (and its owned parent) and refuse the whole batch when one is not this user's to change`,
        })
        break
      }
    }
  }

  // ---- shared tables: rows are seen by everyone, but changed only by their creator or an admin ----
  // Manager B calls every staff route that takes an id (PATCH, PUT, DELETE and also POST /:id/... actions,
  // hand-written ones included) with the ids of rows manager A created; if any of A's rows changes in the
  // database, the route lets anyone edit anyone's rows. Tables everyone on the team may edit are declared
  // with `// crmrails:team-edit: <table>` in app/db. Every table with createdBy is watched: also one seeded only as
  // the parent of another row, and a public-read one (visitors may read it; staff still edit only their own rows).
  const teamEdit = markedTables(join(root, 'app', 'db'), 'team-edit')
  const creatorTables: any[] = []
  for (const t of new Set(tables.map(([, t]) => t))) {
    if (skipTable(t) || isOwnedTable(t) || !('createdBy' in (orm.getTableColumns(t) as Record<string, unknown>))) continue
    if (teamEdit.has(orm.getTableName(t)) || tables.some(([exp, tt]) => tt === t && teamEdit.has(exp))) continue
    if (seeded.has(t)) {
      creatorTables.push(t)
      continue
    }
    try {
      await seed(t, {}, { canary: false })
      creatorTables.push(t)
    } catch (e) {
      errors.push({ check: 'ownership', message: `could not seed ${orm.getTableName(t)}; creator-only edit probe skipped for it (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(orm.getTableName(t)) })
    }
  }
  stats.creatorEdit = creatorTables.map((t: any) => orm.getTableName(t))
  /** Bodies that change a row of t: its first required text field, and the whole row with it changed (for PUT). */
  const creatorBodies = (t: any) => {
    const cols = orm.getTableColumns(t) as Record<string, any>
    const text = Object.entries(cols).find(([k, c]) => c.dataType === 'string' && !c.enumValues?.length && !c.primary && c.notNull && !(k in { createdBy: 1, ownerId: 1, orgId: 1 }))
    if (!text) return []
    const edited = `${CANARY}-edited`
    const whole: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(seeded.get(t) ?? {})) {
      if (cols[k]?.primary || ['createdBy', 'ownerId', 'orgId', 'createdAt', 'updatedAt'].includes(k) || v === null) continue
      whole[k] = v instanceof Date ? v.toISOString() : v
    }
    whole[text[0]] = edited
    return [{ [text[0]]: edited }, whole]
  }
  if (creatorTables.length) {
    const IGNORE = new Set(['updatedAt', 'updated_at'])
    const rowOf = async (t: any) => {
      const id = seeded.get(t)?.id
      const r = id === undefined ? null : (await db.select().from(t).where(orm.eq(t.id, id)))[0]
      return r ? JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !IGNORE.has(k)))) : null
    }
    const rowsOf = async () => {
      const out: (string | null)[] = []
      for (const t of creatorTables) out.push(await rowOf(t))
      return out
    }
    const restore = async (t: any) => {
      const orig = seeded.get(t)!
      const [now] = await db.select().from(t).where(orm.eq(t.id, orig.id))
      if (now) await db.update(t).set(orig).where(orm.eq(t.id, orig.id))
      else await db.insert(t).values(orig)
    }
    // The phases above call staff routes with other tables' ids too: a front-desk route may have changed or deleted A's row.
    for (const t of creatorTables) await restore(t)
    const ids = [...new Set(creatorTables.map((t: any) => String(seeded.get(t)!.id)))]
    for (const f of files) {
      if (f.kind !== 'staff') continue
      const flagged = new Set<string>()
      // The file's own bodies, then those of the watched tables (the one named like the file first), each once.
      const base = sqlName(f.file)
      const sorted = [...creatorTables].sort((a: any, b: any) => Number(orm.getTableName(b) === base) - Number(orm.getTableName(a) === base))
      const bodies = [...new Map([...patchBodies(f.file), ...sorted.flatMap(creatorBodies)].map((b) => [JSON.stringify(b), b])).values()]
      for (const r of routesOf(f)) {
        if (r.method === 'GET' || !r.path.includes(':')) continue
        const line = lineOfRoute(f.text, r.method, r.path)
        const key = `${r.method} ${r.path}`
        for (const id of ids) {
          if (flagged.has(key)) break
          for (const json of r.method === 'DELETE' ? [undefined] : bodies) {
            const before = await rowsOf()
            await call(r.router, r.method, fill(r.path, id), B.cookie, json)
            const after = await rowsOf()
            const changed = creatorTables.filter((_, i) => before[i] !== after[i])
            if (!changed.length) continue
            for (const t of changed) await restore(t)
            const names = changed.map((t: any) => tables.find(([, tt]) => tt === t)?.[0] ?? orm.getTableName(t))
            errors.push({
              check: 'ownership',
              file: f.file,
              line,
              message: `${r.method} ${r.shown} let manager B change a row of ${names.join(', ')} that manager A created`,
              fix: `on shared tables only the creator or an admin changes a row: load it, then refuse unless row.createdBy === user.id or user.role === 'admin' (403). If everyone on the team may edit ${names.join(', ')}, ask the user, then add // crmrails:team-edit: ${names.map((n) => orm.getTableName(tables.find(([e]) => e === n)?.[1] ?? {}) || n).join(', ')} to its app/db file`,
            })
            flagged.add(key)
            break
          }
        }
      }
    }
  }

  // ---- reports: a sum or a count has no canary text; a leak shows as a number that moves ----
  // Every GET route of a report file without :params is called as manager B (and, with organizations, as an admin and a
  // manager of organization B), twice: an answer that changes by itself (the time) is not compared. Then manager A adds
  // rows to one owned table at a time (each enum value, both booleans, numbers 7, now as every date, and the dates moved
  // as for the dated copies); if B's answer changes, the report counts rows B may not see. Organizations: then rows of organization A in its shared tables.
  // Every other staff GET route without :params is compared the same way (a count on a dashboard, a total in a list header)
  // for manager B and for a person of each role of app/rights.ts, on the tables they may not see every row of.
  const reportRoutes = files.filter((f) => f.kind === 'staff').flatMap((f) => routesOf(f).filter((r) => r.method === 'GET' && !r.path.includes(':') && !routeFlagged(f, 'GET', r.shown)).map((r) => ({ f, r, report: isReportFile(f.file, f.text) })))
  if (reportRoutes.length) {
    stats.reports = reportRoutes.filter((x) => x.report).map(({ r }) => r.shown)
    const viewers: { cookie: string; as: string; owned: boolean; actor?: Actor; reportOnly?: boolean }[] = [{ cookie: B.cookie, as: 'manager B', owned: true, actor: { label: 'manager B', role: 'manager', id: B.id } }]
    for (const { actor, cookie } of roleActors) if (actor.role !== 'manager') viewers.push({ cookie, as: actor.label, owned: true, actor })
    if (tenant) {
      viewers.push({ cookie: (await manager('rx', { role: 'admin', orgId: orgB })).cookie, as: 'the admin of another organization', owned: false, reportOnly: true })
      viewers.push({ cookie: (await manager('ry', { orgId: orgB })).cookie, as: 'a manager of another organization', owned: false, reportOnly: true })
    }
    const answer = async (r: (typeof reportRoutes)[number]['r'], cookie: string) => {
      const res = await call(r.router, 'GET', fill(r.path, 'x'), cookie)
      return res.status < 300 ? res.text : null
    }
    const pairs = reportRoutes.flatMap((x) => viewers.filter((v) => x.report || !v.reportOnly).map((v) => ({ ...x, v })))
    const look = async () => {
      const out: (string | null)[] = []
      for (const p of pairs) out.push(await answer(p.r, p.v.cookie))
      return out
    }
    const [first, second] = [await look(), await look()]
    let baseline = first.map((a, i) => (a === second[i] ? a : null))
    const flagged = new Set<string>()
    /** Rows that manager A (organization A) adds to table t: one per enum value and per boolean value. */
    const addRows = async (t: any, owner: Record<string, unknown>) => {
      const cols = orm.getTableColumns(t) as Record<string, any>
      const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
      const fks = new Set(core.getTableConfig(t).foreignKeys.map((fk: any) => keyOf.get(fk.reference().columns[0])))
      const base: Record<string, unknown> = { ...owner }
      // Links point at the planted parents (A's urgent tickets of A's company), except a bounded total's: its parents stay put.
      for (const l of linksOf(t)) {
        const parent = l.parent === users ? undefined : seeded.get(l.parent)
        if (parent && !(boundedLinks.get(t) ?? []).some((b) => b.link === l.key) && !(l.key in base)) base[l.key] = parent.id
      }
      for (const [key, c] of Object.entries(cols)) {
        if (key in base || c.primary || fks.has(key)) continue
        if (c.enumValues?.length) base[key] = c.enumValues[0]
        else if (c.dataType === 'boolean') base[key] = true
        else if (c.dataType === 'date') base[key] = new Date()
        else if (c.dataType === 'number') base[key] = 7
        else if (c.dataType === 'string') base[key] = `${CANARY}-${orm.getTableName(t)}`
      }
      // The base row with every date moved together (overdue counts, "due this week"), then each other enum and boolean value.
      const dated = Object.keys(base).filter((k) => base[k] instanceof Date)
      const variants = [base, ...(dated.length ? shifts.map((shift) => ({ ...base, ...Object.fromEntries(dated.map((k) => [k, shift(base[k] as Date)])) })) : [])]
      for (const [key, c] of Object.entries(cols)) {
        if (!(key in base) || key in owner) continue
        if (c.enumValues?.length) for (const v of c.enumValues.slice(1)) variants.push({ ...base, [key]: v })
        if (c.dataType === 'boolean') variants.push({ ...base, [key]: false })
      }
      let added = 0
      for (const v of variants.slice(0, 24 + shifts.length)) {
        // Text gets a new suffix per row, so a unique column does not refuse the second one.
        const row = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'string' && cols[k]?.dataType === 'string' && !cols[k]?.enumValues?.length ? `${x}-${crypto.randomUUID().slice(0, 8)}` : x]))
        try {
          await seed(t, row, { canary: false })
          added++
        } catch {}
      }
      return added
    }
    /** The viewer may see every row of the table (app/rights.ts rows: 'all'): its numbers may move. */
    const seesAll = (v: (typeof viewers)[number], exp: string) => !!v.actor && kit.rightOf(v.actor, exp)?.rows === 'all' && kit.may(v.actor, exp, 'read')
    // A total declared on the route's table (crmrails add total: available copies of a shared tool) counts every child row by
    // design: outside report files, a number that moves with those rows is the total, not a leak.
    const declaredTotals = Object.values((config as { totals?: Record<string, { table: string; child?: string; calc?: unknown }> }).totals ?? {})
    const byDesign = (p: (typeof pairs)[number], exp: string) => !p.report && declaredTotals.some((x) => x.table === tableOfFile(p.f) && (x.child === exp || !!x.calc))
    const compare = async (table: string, onlyOrg: boolean, fix: string) => {
      const now = await look()
      pairs.forEach((p, i) => {
        const key = `${p.f.file} ${p.r.path} ${p.v.as}`
        if (baseline[i] === null || now[i] === baseline[i] || flagged.has(key) || (onlyOrg && p.v.owned) || (!onlyOrg && seesAll(p.v, table)) || byDesign(p, table)) return
        flagged.add(key)
        if ([...flagged].some((k) => k !== key && k.startsWith(`${p.f.file} ${p.r.path} `))) return
        const role = p.v.actor && p.v.as !== 'manager B'
        errors.push({
          check: role ? 'rights' : p.v.owned ? 'ownership' : 'tenants',
          file: p.f.file,
          line: lineOfRoute(p.f.text, 'GET', p.r.path),
          message: `${p.report ? 'report ' : ''}GET ${p.r.shown} changed for ${p.v.as} when ${p.v.owned ? 'manager A' : 'organization A'} added rows to ${table}: it counts rows ${role ? `that role may not see (app/rights.ts gives it ${kit.given(p.v.actor!, table)})` : 'they may not see'}`,
          fix: role ? `filter the query that reads ${table} with visibleTo(c.get('user'), ${table}.ownerId) from ./_owned (it follows app/rights.ts), or answer 403 unless can(user, '${table}', 'read') from ./_rights` : fix,
        })
      })
      baseline = now
    }
    for (const [exp, t] of tables) {
      if (skipTable(t) || !('ownerId' in orm.getTableColumns(t))) continue
      if (!(await addRows(t, { ownerId: A.id, ...(hasOrg(t) ? { orgId: orgA } : {}) }))) continue
      await compare(exp, false, `filter the query that reads ${exp} with visibleTo(c.get('user'), ${exp}.ownerId) from ./_owned, as the list of ${exp} does (bunx crmrails help reports)`)
    }
    if (tenant) {
      for (const [exp, t] of tables) {
        if (skipTable(t) || 'ownerId' in orm.getTableColumns(t) || !hasOrg(t)) continue
        const cols = orm.getTableColumns(t) as Record<string, unknown>
        if (!(await addRows(t, { orgId: orgA, ...('createdBy' in cols ? { createdBy: A.id } : {}), ...('userId' in cols ? { userId: A.id } : {}) }))) continue
        await compare(exp, true, `filter the query that reads ${exp} with inOrg(c.get('user'), ${exp}.orgId) from ./_owned (bunx crmrails help reports)`)
      }
    }
    // Hidden numbers: a sum or a total over a column app/rights.ts hides from a role (the home page's cards, a dashboard, a
    // report) never reaches that role. Rows of the viewer's own get the hidden column moved; an answer that moves with it
    // shows the column.
    for (const v of viewers) {
      if (!v.actor) continue
      const mine = pairs.map((p, i) => (p.v === v ? i : -1)).filter((i) => i >= 0)
      if (!mine.length) continue
      const read = async () => {
        const out: (string | null)[] = []
        for (const i of mine) out.push(await answer(pairs[i].r, v.cookie))
        return out
      }
      for (const [exp, t] of tables) {
        if (skipTable(t) || !kit.may(v.actor, exp, 'read')) continue
        const cols = orm.getTableColumns(t) as Record<string, any>
        // Amounts and counts, not links (a hidden link's name is the matrix's business).
        const hidden = (kit.rightOf(v.actor, exp)?.hide ?? []).filter((k: string) => cols[k]?.dataType === 'number' && !cols[k].primary && !/Id$/.test(k))
        if (!hidden.length) continue
        const owner = 'ownerId' in cols ? { ownerId: v.actor.id } : 'createdBy' in cols ? { createdBy: v.actor.id } : {}
        if (!(await addRows(t, { ...owner, ...(hasOrg(t) ? { orgId: orgA } : {}) }))) continue
        const where = 'ownerId' in cols ? orm.eq(cols.ownerId, v.actor.id) : 'createdBy' in cols ? orm.eq(cols.createdBy, v.actor.id) : undefined
        const [before, again] = [await read(), await read()]
        for (const k of hidden) {
          const key = `hidden ${exp}.${k} ${v.as}`
          if (flagged.has(key)) continue
          try {
            await db.update(t).set({ [k]: orm.sql`${cols[k]} + 1013` }).where(where)
          } catch {
            continue
          }
          const after = await read()
          await db.update(t).set({ [k]: orm.sql`${cols[k]} - 1013` }).where(where).catch(() => {})
          mine.forEach((i, j) => {
            const p = pairs[i]
            if (before[j] === null || before[j] !== again[j] || after[j] === before[j] || flagged.has(key)) return
            flagged.add(key)
            errors.push({
              check: 'rights',
              file: p.f.file,
              line: lineOfRoute(p.f.text, 'GET', p.r.path),
              message: `GET ${p.r.shown} changed for ${v.as} when ${exp}.${k} changed, a column app/rights.ts hides from that role: it answers a sum or a total of it`,
              fix: `when hiddenFields(c.req.raw) from ./_rights includes '${k}', answer null for that number (as GET /api/invoices/summary does) or 403; a home card of it checks reads(user.role, '${exp}', '${k}') (app/ui/pages/Home.tsx)`,
            })
          })
        }
      }
    }
  }

  // ---- bounds: a total with --min/--max holds under every write, deletes and edits of its rows included ----
  // For each bounded total two parents of manager A are planted, one with child rows that put its total exactly at the bound
  // (a row that adds and one that takes away). Every staff route that takes an id is then called by A on those child rows:
  // DELETE, and PATCH/PUT/POST with a smaller or larger amount, the other sign, the link moved to the second parent. The
  // total of either parent outside its bound afterwards is an error (stock below 0 after a receipt was deleted).
  const totalsCfg = Object.entries((config as { totals?: Record<string, any> }).totals ?? {}).filter(([, x]) => (x.min !== undefined || x.max !== undefined) && !x.calc && schema[x.table] && schema[x.child] && x.expr && !(x.period && !['year', 'month', 'week'].includes(x.period)))
  const totalsMod = totalsCfg.length && existsSync(join(root, 'app', 'db', 'totals.ts')) ? await import(join(root, 'app', 'db', 'totals.ts')).catch(() => null) : null
  if (totalsMod) {
    const writes = files.filter((f) => f.kind === 'staff').flatMap((f) => routesOf(f).filter((r) => r.method !== 'GET' && r.path.includes(':')).map((r) => ({ f, r })))
    for (const [name, x] of totalsCfg) {
      const P = schema[x.table]
      const C = schema[x.child]
      const expr = x.call ? totalsMod[x.expr]?.() : totalsMod[x.expr]
      if (!expr) continue
      const valueOf = async (id: unknown) => Number((await db.select({ v: expr }).from(P).where(orm.eq(P.id, id)))[0]?.v ?? 0)
      let p1: Record<string, unknown>, p2: Record<string, unknown>
      try {
        p1 = await seed(P, { id: undefined }, { canary: false })
        p2 = await seed(P, { id: undefined }, { canary: false })
      } catch (e) {
        errors.push({ check: 'totals', message: `could not plant a ${x.table} row for the bound of ${name} (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(x.table) })
        continue
      }
      const ccols = orm.getTableColumns(C) as Record<string, any>
      const base: Record<string, unknown> = { [x.link]: p1.id, ...(x.where ? { [x.where.key]: x.where.value } : {}), ...(x.period && x.date ? { [x.date]: new Date() } : {}) }
      const sign = (plus: boolean) => (x.sign ? { [x.sign.key]: plus ? x.sign.plus[0] : x.sign.minus[0] } : {})
      // Child rows that put the total exactly at the bound: [values, can be taken away to go past it].
      const at = x.min !== undefined ? x.min : x.max
      const rows: Record<string, unknown>[] = []
      if (x.fn === 'count') {
        const n = x.min !== undefined ? x.min : x.max
        if (n < 1 || n > 20) continue
        for (let i = 0; i < n; i++) rows.push({ ...base, ...sign(true) })
      } else {
        const q1 = Math.max(at, 0) + 5
        const q2 = q1 - at
        rows.push({ ...base, [x.field]: q1, ...sign(true) })
        rows.push({ ...base, [x.field]: x.sign ? q2 : -q2, ...sign(false) })
      }
      const planted: Record<string, unknown>[] = []
      try {
        for (const r of rows) planted.push(await seed(C, r, { canary: false }))
      } catch (e) {
        errors.push({ check: 'totals', message: `could not plant ${x.child} rows for the bound of ${name} (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: plantFix(x.child) })
        continue
      }
      if ((await valueOf(p1.id)) !== at) continue
      const restore = async () => {
        await db.delete(C).where(orm.inArray(C[x.link], [p1.id, p2.id]))
        for (const r of planted) await db.insert(C).values(r)
      }
      const outside = async () => {
        for (const id of [p1.id, p2.id]) {
          const v = await valueOf(id)
          if (x.min !== undefined && v < x.min) return `below ${x.min} (to ${v})`
          if (x.max !== undefined && v > x.max) return `above ${x.max} (to ${v})`
        }
        return null
      }
      const bodies: Record<string, unknown>[] = [{}, { [x.link]: p2.id }]
      if (x.fn !== 'count') bodies.push({ [x.field]: 0 }, { [x.field]: 1 }, { [x.field]: Math.max(at, 0) + 1000 })
      if (x.sign) bodies.push(sign(false), sign(true))
      if (x.where) {
        const col = ccols[x.where.key]
        const other = col?.enumValues?.find((v: string) => v !== x.where.value)
        if (other !== undefined) bodies.push({ [x.where.key]: other })
      }
      stats.bounds = [...(stats.bounds ?? []), name]
      for (const { f, r } of writes) {
        let hit: string | null = null
        for (const row of planted) {
          for (const json of r.method === 'DELETE' ? [undefined] : bodies) {
            await call(r.router, r.method, fillFirst(r.path, String(row.id)), A.cookie, json)
            hit = await outside()
            await restore()
            if (hit) break
          }
          if (hit) break
        }
        if (!hit) continue
        errors.push({
          check: 'totals',
          file: f.file,
          line: lineOfRoute(f.text, r.method, r.path),
          message: `${r.method} ${r.shown} on a ${x.child} row let ${x.table}.${x.name} go ${hit}; its bound must hold on every write`,
          fix: `run the write in db.transaction and call checkTotals(tx, row) after it (on a PATCH also with the row as it was, for its old ${x.table}), as crmrails add total does in app/api/${x.child}.ts; a 409 undoes it`,
        })
      }
    }
  }

  // ---- owner changes: a row handed to another person takes the rows that belong to it along ----
  // Static: a route that sets ownerId on a table must also set it on every owned table with a required link to that table
  // (quotes of a deal, invoices of a quote), unless OWNER_STAYS in app/rights.ts lists it. Live: every staff route whose code
  // sets ownerId (a bulk owner change, a handover, a transfer, a deactivation) is called by an admin with manager A's planted
  // rows and manager B as the new owner; afterwards every row that belongs to a moved row must be B's too (else A keeps
  // seeing it and B does not).
  const apiTexts = files.filter((f) => f.kind === 'staff').map((f) => f.text).join('\n')
  const handlerOf = (f: { text: string }, method: string, path: string) => {
    const lines = f.text.split('\n')
    const start = lineOfRoute(f.text, method, path) - 1
    let end = start + 1
    while (end < lines.length && !/^\s*\.(get|post|patch|put|delete|use|route)\(/.test(lines[end])) end++
    return lines.slice(start, end).join('\n')
  }
  const movers: { f: (typeof files)[number]; r: ReturnType<typeof routesOf>[number] }[] = []
  for (const f of files) {
    if (f.kind !== 'staff') continue
    for (const r of routesOf(f)) {
      if (r.method === 'GET' || r.method === 'DELETE') continue
      const h = handlerOf(f, r.method, r.path)
      if (!/ownerId/.test(h) || !/\.(update|insert)\(|set\.|ownerId\s*:/.test(h)) continue
      movers.push({ f, r })
      // Static: which owned tables does it set ownerId on, and what belongs to their rows.
      for (const m of h.matchAll(/\.update\((\w+)\)\s*\.set\(\s*\{[^}]*\bownerId\b/g)) {
        const t = schema[m[1]]
        if (!t) continue
        for (const dep of belongsTo(t)) {
          if (new RegExp(`\\.update\\(${dep.exp}\\)\\s*\\.set\\(\\s*\\{[^}]*\\bownerId\\b`).test(apiTexts)) continue
          errors.push({ check: 'owners', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} hands ${m[1]} rows to another person, but no route moves the ${dep.exp} that belong to them (${dep.exp}.${dep.key} is required): the old owner keeps seeing them, the new one does not`, fix: `in the same transaction: await tx.update(${dep.exp}).set({ ownerId }).where(inArray(${dep.exp}.${dep.key}, <moved ids>)); if ${dep.exp} must stay with the old owner, ask the user, then add '${dep.exp}' to OWNER_STAYS in app/rights.ts` })
        }
      }
    }
  }
  if (movers.length && watchedCanaries.length) {
    const Adm = await manager('owner-admin', { role: 'admin' })
    const ran: string[] = []
    const before = await snapshotOf(watchedAll)
    const userIds = new Set([String(A.id)])
    for (const { f, r } of movers) {
      if (errors.some((e) => e.check === 'owners' && e.file === f.file && e.message.startsWith(`${r.method} ${r.shown} `))) continue
      const own = tableOfFile(f)
      const ownRow = own && schema[own] ? seeded.get(schema[own]) : undefined
      const ids = [...new Set([...(ownRow ? [String(ownRow.id)] : []), ...userIds, ...canaryIds])]
      const to = B.id
      const plantedIds = [...new Set(canaryIds.map(Number).filter((n) => Number.isInteger(n)))]
      const bodies: Record<string, unknown>[] = [
        { ids: ownRow ? [Number(ownRow.id)] : plantedIds, set: { ownerId: to } },
        { ownerId: to, toUserId: to, userId: to, newOwnerId: to, managerId: to, assigneeId: to, to, toId: to, ids: plantedIds },
      ]
      let report: string | null = null
      search: for (const path of r.path.includes(':') ? [...new Set(ids.map((id) => fillFirst(r.path, id)))] : [fill(r.path, 'x')]) {
        for (const json of bodies) {
          await call(r.router, r.method, path, Adm.cookie, json)
          const now = await snapshotOf(watchedAll)
          const moved = watchedAll.filter(([, row], i) => now[i] !== before[i] && now[i] !== 'null' && JSON.parse(now[i]).ownerId === to && row.ownerId === A.id)
          if (moved.length) {
            const left: string[] = []
            for (const [t, row] of moved) {
              for (const dep of belongsTo(t)) {
                const stay = (await db.select({ id: dep.t.id }).from(dep.t).where(orm.and(orm.eq(dep.t[dep.key], row.id), orm.eq(dep.t.ownerId, A.id)))).length
                if (stay) left.push(`${dep.exp} (${dep.exp}.${dep.key} → ${expOf(t)})`)
              }
            }
            if (left.length) report = `moved ${[...new Set(moved.map(([t]) => expOf(t)))].join(', ')} to the new owner but left ${[...new Set(left)].join(', ')} with the old one: the old owner still sees them, the new one does not`
          }
          await restoreChanged(watchedAll, before)
          for (const [, t] of ownedTables) await db.update(t).set({ ownerId: A.id }).where(orm.eq(t.ownerId, to)).catch(() => {})
          if (moved.length) {
            ran.push(r.shown)
            break search
          }
        }
      }
      if (ran.length) stats.owners = [...new Set(ran)]
      if (report) {
        const deps = report.match(/left (\w+)/)?.[1] ?? '<table>'
        errors.push({ check: 'owners', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} ${report}`, fix: `move the rows that belong to a moved row in the same transaction (tx.update(${deps}).set({ ownerId }).where(inArray(${deps}.<link>, <moved ids>))); if ${deps} must stay with the old owner, ask the user, then add '${deps}' to OWNER_STAYS in app/rights.ts` })
      }
    }
  }

  // ---- public endpoints given one person's identifier answer only about that person ----
  // Each planted row with an e-mail or a phone gets a sibling (the same parents, its own text) and the rows linked to it get
  // copies linked to the sibling. Every public route (GET with its query names, POST with its body's keys) is called with the
  // first row's e-mail, phone, number or id: the answer may show that row, the rows linked to it and what it links to, never
  // the sibling or the sibling's rows (another contact's tickets of the same company).
  const publicFiles = files.filter((f) => f.kind === 'public')
  const idCols = (t: any) => Object.entries(orm.getTableColumns(t) as Record<string, any>).filter(([k, c]) => c.dataType === 'string' && /email|phone|mobile|number|code$|^no$/i.test(k) && !SECRET_COLUMN.test(k.replace(/code$/i, ''))).map(([k]) => k)
  const people = [...seeded.entries()].filter(([t, row]) => !skipTable(t) && idCols(t).length && 'id' in row && !isPublicRead(t))
  if (publicFiles.length && people.length) {
    const related = new Map<string, Set<string>>()
    const key = (exp: string | undefined, id: unknown) => `${exp}#${id}`
    for (const [t, row] of people) {
      const exp = expOf(t)
      const ok = new Set([key(exp, row.id)])
      for (const l of linksOf(t)) if (row[l.key] != null) ok.add(key(expOf(l.parent), row[l.key]))
      for (const [cexp, c] of tables) for (const l of linksOf(c)) if (l.parent === t) for (const [ct, crow] of seeded) if (ct === c && crow[l.key] === row.id) ok.add(key(cexp, crow.id))
      related.set(key(exp, row.id), ok)
      try {
        const keep = Object.fromEntries(linksOf(t).filter((l) => row[l.key] != null).map((l) => [l.key, row[l.key]]))
        const sib = await seed(t, { ...keep, ...('ownerId' in row ? { ownerId: row.ownerId } : {}) }, { canary: canaryRows.includes(row) })
        for (const [, c] of tables) for (const l of linksOf(c)) if (l.parent === t) for (const [ct, crow] of [...seeded]) if (ct === c && crow[l.key] === row.id) {
          const links = Object.fromEntries(linksOf(c).filter((x) => crow[x.key] != null).map((x) => [x.key, crow[x.key]]))
          await seed(c, { ...links, [l.key]: sib.id, ...('ownerId' in crow ? { ownerId: crow.ownerId } : {}) }, { canary: canaryRows.includes(crow) }).catch(() => null)
        }
      } catch {}
    }
    const bodyKeys = (text: string) => [...new Set([...text.matchAll(/\b(\w+)\s*:\s*z\./g)].map((m) => m[1]))]
    const valuesFor = (keys: string[], row: Record<string, unknown>, t: any) => {
      const out: Record<string, unknown> = {}
      for (const k of keys) {
        if (k in row && typeof row[k] !== 'object') out[k] = row[k]
        else if (/email/i.test(k)) out[k] = row[idCols(t).find((c) => /email/i.test(c)) ?? ''] ?? row.email
        else if (/phone|mobile/i.test(k)) out[k] = row[idCols(t).find((c) => /phone|mobile/i.test(c)) ?? '']
        else if (/number|^no$|^id$|Id$/.test(k)) out[k] = row[idCols(t).find((c) => /number/i.test(c)) ?? 'id'] ?? row.id
      }
      return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== null))
    }
    stats.lookups = []
    for (const f of publicFiles) {
      const keys = [...new Set([...bodyKeys(f.text), ...queryNamesOf(f.text)])]
      if (!keys.length) continue
      for (const r of routesOf(f)) {
        if (r.method !== 'GET' && r.method !== 'POST') continue
        let flagged = false
        for (const [t, row] of people) {
          const vals = valuesFor(keys, row, t)
          if (!Object.keys(vals).length) continue
          const ok = related.get(key(expOf(t), row.id))!
          const path = r.method === 'GET' ? `${fill(r.path, String(row.id))}?${new URLSearchParams(Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, String(v)])))}` : fill(r.path, String(row.id))
          const res = await call(r.router, r.method, path, undefined, r.method === 'POST' ? vals : undefined)
          if (res.status >= 300) continue
          stats.lookups.push(r.shown)
          // Only what a visitor may never see counts: an owned row, a staff-only one, a private column (public-read columns are for everyone).
          const other = markersIn(res.text).filter((m) => m.kind !== 'probe').map((m) => tagRows.get(m.tag)).find((p) => p && !ok.has(key(p.exp, p.id)) && (governed.has(p.exp) || commentLinks.has(p.exp)))
          if (!other) continue
          errors.push({ check: 'public', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `public ${r.method} ${r.shown}, given the ${Object.keys(vals).join(' and ')} of one ${expOf(t)} row, answered with a ${other.exp} row of someone else`, fix: `answer only about the row the identifier names (and rows linked to it): look it up first, then filter by its id; one shared e-mail is not proof of who asks, so send the details to that address instead of showing them` })
          flagged = true
          break
        }
        if (flagged) continue
      }
    }
    delete stats.lookups
  }

  await signinProbe({ db, schema, orm, tables, files, routesOf, call, sid, orgId: tenant ? orgA : undefined })
  await hookProbe({ db, schema, orm, tables, files, routesOf })
  if (fakePay) await paymentsProbe({ db, schema, orm, tables, files, routesOf, seed, A, B, config, fake: fakePay, providers: payMod.providers, accounts: accountProbes.map((p) => ({ kind: p.kind, cookie: p.cookieA, cookieB: p.cookieB, recordA: p.recordA })) })
  outboxWatch.cookies.clear()
  if (notifyMod) await notificationsProbe({ db, schema, orm, files, routesOf, call, A, B, config, mod: notifyMod, accounts: accountProbes.map((p) => ({ kind: p.kind, cookie: p.cookieA })) })

  // ---- invoices (crmrails add invoices): numbers, and the monthly run's mail ----
  // A number given from one sequence for every owner tells manager B how many documents manager A made between two of B's
  // own; that is allowed only when app/rights.ts declares it (GLOBAL_UNIQUE 'invoices.number'). The monthly run, on fees
  // of customer A and customer B, must mail each customer (and its accounts) only their own documents.
  if (config.invoices && schema.invoices && schema[config.invoices.customer]) {
    stats.invoices = []
    const customers = schema[config.invoices.customer]
    const f = files.find((x) => x.file === 'app/api/invoices.ts')
    const post = f ? routesOf(f).find((r) => r.method === 'POST' && r.path === '/') : undefined
    const custA = seeded.get(customers)
    if (f && post && custA) {
      const made: number[] = []
      const create = async (cookie: string, customerId: unknown) => {
        const res = await call(post.router, 'POST', '/', cookie, { kind: 'invoice', customerId })
        try {
          const body = JSON.parse(res.text) as { id?: number; number?: string }
          if (body.id) made.push(body.id)
          return res.status < 300 ? Number(String(body.number ?? '').match(/(\d+)\D*$/)?.[1] ?? NaN) : NaN
        } catch {
          return NaN
        }
      }
      const custB = await seed(customers, { id: undefined, ownerId: B.id }, { canary: false }).catch(() => null)
      if (custB) {
        const first = await create(B.cookie, custB.id)
        await create(A.cookie, custA.id)
        await create(A.cookie, custA.id)
        const second = await create(B.cookie, custB.id)
        stats.invoices.push('numbers')
        if (Number.isFinite(first) && Number.isFinite(second) && second - first > 1 && !GLOBAL_UNIQUE.includes('invoices.number')) {
          errors.push({
            check: 'rights',
            file: f.file,
            line: lineOfRoute(f.text, 'POST', '/'),
            message: `POST /invoices numbers manager B's documents in one sequence with manager A's (B got ${first}, then ${second} after A made 2): B's numbers tell how many documents A made, and app/rights.ts does not declare 'invoices.number' one sequence for the app`,
            fix: "ask the user whether numbers run for the whole company (the law of most countries wants one sequence); if yes, add 'invoices.number' to GLOBAL_UNIQUE in app/rights.ts; if not, number per owner",
          })
        }
        // A line of manager A's put on manager B's own document (an import, a bug): B's views of the document (the JSON, the
        // printable page, the PDF) show only lines B may see.
        const docB = made[0]
        const lineA = docB ? await seed(schema.invoiceLines, { id: undefined, invoiceId: docB, ownerId: A.id, customerId: custA.id }, { canary: true }).catch(() => null) : null
        const tag = lineA ? tagOfRow.get(lineA) : undefined
        if (lineA && tag) {
          stats.invoices.push('lines')
          for (const r of routesOf(f).filter((x) => x.method === 'GET' && x.path.startsWith('/:id'))) {
            const res = await call(r.router, 'GET', fill(r.path, String(docB)), B.cookie)
            if (res.status >= 300 || !markersIn(res.text).some((x) => x.tag === tag)) continue
            errors.push({
              check: 'ownership',
              file: f.file,
              line: lineOfRoute(f.text, 'GET', r.path),
              message: `GET /invoices${r.path} showed manager B, on B's own document, a line of manager A's (invoiceLines of another owner)`,
              fix: "read a document's lines with its owner and the reader's filter: and(linesOf(doc), visibleTo(user, invoiceLines.ownerId)) (loadView in app/api/_invoices.ts)",
            })
          }
          await db.delete(schema.invoiceLines).where(orm.eq(schema.invoiceLines.id, lineA.id)).catch(() => {})
        }
        for (const id of made) {
          await db.delete(schema.invoiceLines).where(orm.eq(schema.invoiceLines.invoiceId, id)).catch(() => {})
          await db.delete(schema.invoices).where(orm.eq(schema.invoices.id, id)).catch(() => {})
        }
      }
    }
    const monthly = Object.entries(config.invoices.monthly ?? {}).filter(([t, m]) => schema[t] && m.link)
    const core = monthly.length && schema.mailOutbox ? await import(join(apiDir, '_invoices.ts')).catch(() => null) : null
    if (core?.monthlyRun && custA) {
      const ccols = orm.getTableColumns(customers) as Record<string, any>
      const emailKey = Object.keys(ccols).find((k) => /email/i.test(k) && ccols[k].dataType === 'string')
      // Customer B with an address of its own; whose address is whose (the customers' own, their accounts').
      const custB = await seed(customers, { id: undefined, ownerId: B.id, ...(emailKey ? { [emailKey]: 'probe-invoice-b@crmrails.invalid' } : {}) }, { canary: false }).catch(() => null)
      // An address may be on several customers (the probe's copies of a planted row keep its text): all of them are its.
      const ownerOfAddress = new Map<string, Set<unknown>>()
      const own = (address: unknown, id: unknown) => ownerOfAddress.set(String(address), new Set([...(ownerOfAddress.get(String(address)) ?? []), id]))
      for (const c of await db.select().from(customers)) if (emailKey && c[emailKey]) own(c[emailKey], c.id)
      const kind = config.invoices.accounts
      const acc = kind ? schema[`${kind}Accounts`] : undefined
      const recordKey = kind ? config.accounts?.[kind]?.recordKey : undefined
      if (acc && recordKey) for (const a of await db.select().from(acc)) own(a.email, a[recordKey])
      for (const [table, m] of monthly) {
        const link = m.link as string
        const rowA = seeded.get(schema[table]) ?? (await seed(schema[table]).catch(() => null))
        if (!rowA || !custB) continue
        // m.plant: what makes a row due each month (--when status=active).
        const due = (m.plant ?? {}) as Record<string, unknown>
        const was = Object.fromEntries(Object.keys({ ...due, [link]: 1 }).map((k) => [k, rowA[k]]))
        await db.update(schema[table]).set({ ...due, [link]: custA.id }).where(orm.eq(schema[table].id, rowA.id)).catch(() => {})
        const feeB = await seed(schema[table], { id: undefined, ...due, [link]: custB.id, ownerId: B.id }, { canary: false }).catch(() => null)
        // Put back afterwards: the planted rows stay as the other probes left them.
        const putBack = async () => {
          await db.update(schema[table]).set(was).where(orm.eq(schema[table].id, rowA.id)).catch(() => {})
          if (feeB) await db.delete(schema[table]).where(orm.eq(schema[table].id, feeB.id)).catch(() => {})
        }
        const top = await outboxTop()
        try {
          await core.monthlyRun(table, `crmrails-probe-${table}`, new Date())
        } catch (e) {
          warnings.push({ check: 'invoices', message: `the monthly run of ${table} threw on the planted rows: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
          await putBack()
          continue
        }
        stats.invoices.push(`monthly ${table}`)
        const sent = await db.select().from(schema.mailOutbox).where(orm.gt(schema.mailOutbox.id, top))
        const docs = await db.select().from(schema.invoices).where(orm.eq(schema.invoices.period, `crmrails-probe-${table}`))
        for (const msg of sent) {
          const whose = ownerOfAddress.get(String(msg.to))
          if (!whose) continue
          const body = [msg.subject, msg.text, msg.html].filter(Boolean).join('\n')
          const foreign = docs.find((d: Record<string, unknown>) => !whose.has(d.customerId) && new RegExp(`${String(d.number).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(body))
          const marker = markersIn(body).find((x) => {
            const planted = tagRows.get(x.tag)
            return planted?.exp === table && planted.id === rowA.id && !whose.has(custA.id)
          })
          if (foreign || marker) {
            errors.push({
              check: 'jobs',
              file: `app/jobs/${m.job ?? `${table}Invoices`}.ts`,
              line: 1,
              message: `the monthly run of ${table} mailed ${msg.to} ${foreign ? `the invoice ${foreign.number} of another ${config.invoices.customer.replace(/ies$/, 'y').replace(/s$/, '')}` : `the fees of another ${config.invoices.customer.replace(/ies$/, 'y').replace(/s$/, '')}`}`,
              fix: 'make one invoice per customer of that customer\'s own rows (MONTHLY in app/api/_invoices.ts gives customerId per row; monthlyRun groups by it) and send it with sendDocument, which mails only recipientsOf(its customerId)',
            })
            break
          }
        }
        await putBack()
        for (const d of docs) {
          await db.delete(schema.invoiceLines).where(orm.eq(schema.invoiceLines.invoiceId, d.id)).catch(() => {})
          if (schema.payments) await db.delete(schema.payments).where(orm.and(orm.eq(schema.payments.paidTable, 'invoices'), orm.eq(schema.payments.paidId, d.id))).catch(() => {})
          await db.delete(schema.invoices).where(orm.eq(schema.invoices.id, d.id)).catch(() => {})
        }
      }
    }
  }

  // ---- ADMIN_ONLY (app/rights.ts), its tables (the routers are below): only admins read them, the error log first. A row planted in each must not show on
  // any GET route to a manager, another role, an outside account, a visitor, or (with organizations) another one's admin;
  // and none of them may change it: every other route of a file that names the table is called with the row's id
  // (POST /problems/:id/fixed), and a row that changed fails the check (it is put back).
  if (ADMIN_ONLY.length) {
    const OTHER_ADMIN = 'the admin of another organization'
    const staff = [{ cookie: A.cookie as string | undefined, who: 'a manager' }, ...roleActors.filter((r) => r.actor.role !== 'manager' && r.actor.role !== 'admin').map((r) => ({ cookie: r.cookie as string | undefined, who: r.actor.label }))]
    if (tenant) staff.push({ cookie: (await manager('admin-only-x', { role: 'admin', orgId: orgB })).cookie, who: OTHER_ADMIN })
    const viewersOf = (f: (typeof files)[number]) =>
      f.kind === 'staff' ? staff : f.kind === 'account' ? accountProbes.filter((p) => p.kind === f.account).map((p) => ({ cookie: p.cookieA as string | undefined, who: `${p.kind} accounts` })) : f.kind === 'public' ? [{ cookie: undefined, who: 'visitors' }] : []
    const fixOpen = "serve it only after requireRole('admin') from ./_guard (app/api/problems.ts does); if the user wants others to see it, ask them, then take it out of ADMIN_ONLY in app/rights.ts"
    const probed: string[] = []
    for (const name of ADMIN_ONLY) {
      const t = schema[name]
      // A name that is not a table is a router (app/api/<name>.ts), checked below with the admin-only routers.
      if (!t || !tables.some(([, tt]) => tt === t)) continue
      let row: Record<string, unknown>
      try {
        // Dates that may be empty stay empty (a problem not marked fixed is what the page lists first).
        const empty = Object.fromEntries(Object.entries(orm.getTableColumns(t) as Record<string, any>).filter(([, c]) => !c.notNull && c.dataType === 'date').map(([k]) => [k, null]))
        row = await seed(t, empty, { canary: false })
      } catch (e) {
        errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('ADMIN_ONLY'), message: `could not plant a row in ${name} (ADMIN_ONLY): ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: plantFix(name) })
        continue
      }
      const marks = Object.values(row).filter((v): v is string => typeof v === 'string' && /-t\d+/.test(v))
      if (!marks.length) continue
      for (const f of files) {
        for (const r of routesOf(f).filter((r) => r.method === 'GET')) {
          for (const v of viewersOf(f)) {
            const res = await call(r.router, 'GET', fillFirst(r.path, String(row.id)), v.cookie)
            if (res.status !== 200 || !marks.some((m) => res.text.includes(m))) continue
            errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'GET', r.path), message: `GET ${r.shown} shows ${name} (${orm.getTableName(t)}) to ${v.who}; app/rights.ts keeps it for admins only (ADMIN_ONLY)`, fix: fixOpen })
            break
          }
        }
      }
      // Writes: only files that name the table can change it (its export or its SQL name).
      const sqlName = orm.getTableName(t)
      const watched: [any, Record<string, unknown>][] = [[t, row]]
      for (const f of files) {
        if (!f.text.includes(name) && !new RegExp(`['"\`]${sqlName}['"\`]`).test(f.text)) continue
        for (const r of routesOf(f).filter((r) => r.method !== 'GET' && r.method !== 'HEAD' && r.method !== 'OPTIONS')) {
          for (const v of viewersOf(f)) {
            const before = await snapshotOf(watched)
            await call(r.router, r.method, fillFirst(r.path, String(row.id)), v.cookie, {})
            if (!(await restoreChanged(watched, before)).length) continue
            const scope = v.who === OTHER_ADMIN
            errors.push({
              check: 'rights',
              file: f.file,
              line: lineOfRoute(f.text, r.method, r.path),
              message: `${r.method} ${r.shown} changed a row of ${name} (${sqlName}) ${scope ? 'of another organization, called by its admin' : `called by ${v.who}`}; app/rights.ts keeps it for admins only (ADMIN_ONLY)`,
              fix: scope ? "add the organization to the where of the change: and(eq(appErrors.id, id), inScope(c.get('user'))) as app/api/problems.ts does" : fixOpen,
            })
            break
          }
        }
      }
      probed.push(sqlName)
    }
    stats.adminOnly = probed
  }

  // ---- scheduled jobs and reminders: every message goes only to people who may see what it says ----
  // A deactivated user (when users has a column like disabledAt, active or accessUntil) owns copies of the planted rows.
  // Each reminder runs at several clocks (now, in an hour, a day, a week, a month) and each job once with the clock at its
  // next moment; every message they put in the outbox is read: its recipient (a user, an account, a planted row's e-mail)
  // must have the right, by app/rights.ts, to every planted row it names, and a deactivated user gets nothing.
  const jobsIndex = join(root, 'app', 'jobs', 'index.ts')
  if (existsSync(jobsIndex) && schema.mailOutbox) {
    let mod: { reminders?: any[]; jobs?: any[] } = {}
    let sched: { sendReminders?: (list: any[], now: Date) => Promise<number>; latestSlot?: (job: any, now: Date) => Date; nextSlot?: (job: any, slot: Date) => Date } = {}
    try {
      mod = await import(jobsIndex)
      sched = await import(join(root, 'app', 'jobs', '_scheduler.ts'))
    } catch (e) {
      errors.push({ check: 'jobs', file: 'app/jobs/index.ts', line: 1, message: `could not load the jobs: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the error; run bunx crmrails check again' })
    }
    const ucols = orm.getTableColumns(users) as Record<string, any>
    const off = Object.entries(ucols).find(([k]) => /^(disabled|deactivated|archived|blocked|removed|deleted)(At|On)?$|^(active|isActive|enabled)$|^accessUntil$/.test(k))
    let D: Awaited<ReturnType<typeof manager>> | null = null
    if (off) {
      D = await manager('deactivated')
      deactivatedId = D.id
      const [k, c] = off
      const value = /^(active|isActive|enabled)$/.test(k) ? false : c.dataType === 'boolean' ? true : /Until$/.test(k) ? new Date(Date.now() - 2 * DAY) : new Date(Date.now() - DAY)
      await db.update(users).set({ [k]: c.dataType === 'string' ? new Date(Date.now() - DAY).toISOString().slice(0, 10) : value }).where(orm.eq(users.id, D.id))
      for (const [t, row] of [...seeded]) {
        if (!canaryRows.includes(row) || !('ownerId' in row)) continue
        const links = Object.fromEntries(linksOf(t).filter((l) => row[l.key] != null && l.parent !== users).map((l) => [l.key, row[l.key]]))
        const dates = Object.fromEntries(Object.entries(row).filter(([, v]) => v instanceof Date))
        await seed(t, { ...links, ...dates, ownerId: D.id }, { canary: true }).catch(() => null)
      }
    }
    // What account A of each kind reads through its own routes: a message to it may name only rows those routes show it
    // (a rule of its own, such as admin and member accounts of one company, holds in mail as in the API).
    const accountSeen = new Map<string, Set<string>>()
    const seenBy = async (p: AccountProbe) => {
      if (accountSeen.has(p.kind)) return accountSeen.get(p.kind)!
      const seen = new Set<string>()
      const ids = [...new Set([...p.rows.map(([, r]) => String(r.id)), String(p.recordA.id)])]
      // Rows the database links to its record that the probe did not plant (a document a job made for it) are opened too.
      // Only those: an id a list route returns is not proof the row is the account's, and a leaky list must not widen this.
      for (const s of p.sees) {
        const t = schema[s.table]
        const col = t && (orm.getTableColumns(t) as Record<string, any>)[s.by]
        if (!col) continue
        for (const row of await db.select({ id: t.id }).from(t).where(orm.eq(col, p.recordA.id)).limit(50).catch(() => [])) if (!ids.includes(String(row.id))) ids.push(String(row.id))
      }
      for (const f of files.filter((x) => x.kind === 'account' && x.account === p.kind))
        for (const r of routesOf(f)) {
          if (r.method !== 'GET') continue
          for (const path of r.path.includes(':') ? ids.map((id) => fill(r.path, id)) : [fill(r.path, 'x')]) {
            const res = await call(r.router, 'GET', path, p.cookieA)
            if (res.status < 300) for (const m of markersIn(res.text)) seen.add(`${m.table}.${m.field}-${m.tag}`)
          }
        }
      accountSeen.set(p.kind, seen)
      return seen
    }
    const list = [...(mod.reminders ?? []).map((r) => ({ kind: 'reminder', name: r.name as string, r })), ...(mod.jobs ?? []).map((j) => ({ kind: 'job', name: j.name as string, r: j }))]
    if (list.length) stats.jobs = list.map((x) => x.name)
    const DAY_MS = 86_400_000
    for (const item of list) {
      const top = await outboxTop()
      const clocks = item.kind === 'reminder' ? [0, 3600_000, DAY_MS, 3 * DAY_MS, 8 * DAY_MS, 32 * DAY_MS].map((d) => new Date(Date.now() + d)) : [new Date()]
      try {
        for (const now of clocks) {
          if (item.kind === 'reminder' && sched.sendReminders) await sched.sendReminders([item.r], now)
          else if (item.kind === 'job') {
            const slot = sched.latestSlot && sched.nextSlot ? sched.nextSlot(item.r, sched.latestSlot(item.r, now)) : now
            await item.r.run({ now: slot, slot })
          }
        }
      } catch (e) {
        warnings.push({ check: 'jobs', message: `${item.kind} ${item.name} threw on the planted rows: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
      }
      const sent = await db.select().from(schema.mailOutbox).where(orm.gt(schema.mailOutbox.id, top))
      const file = existsSync(join(root, 'app', 'jobs', `${item.name}.ts`)) ? `app/jobs/${item.name}.ts` : 'app/jobs/index.ts'
      for (const m of sent) {
        const actor = await whoIs(String(m.to))
        if (!actor) continue
        const body = [m.subject, m.text, m.html].filter(Boolean).join('\n')
        const hit = actor.deactivated ? { exp: 'users', field: 'email', why: 'deactivated' } : await kit.forbidden(body, actor)
        const probeAccount = actor.account ? accountProbes.find((p) => p.kind === actor.account && p.accountA.email === m.to) : undefined
        if (!hit && probeAccount) {
          const seen = await seenBy(probeAccount)
          const unseen = markersIn(body).find((x) => (x.kind === 'canary' || x.kind === 'staffonly') && !seen.has(`${x.table}.${x.field}-${x.tag}`) && governed.has(exportOf(x.table) ?? x.table))
          if (unseen) {
            errors.push({ check: 'jobs', file, line: 1, message: `${item.kind} ${item.name} sent a ${actor.account} account a message naming ${exportOf(unseen.table) ?? unseen.table}.${unseen.field} of a row its own ${actor.account} routes do not show it`, fix: `pick the rows of each message with the same filter as the ${actor.account} routes (app/api/${actor.account}.ts: mine() and any rule of its own, such as admin and member accounts of one ${probeAccount.record.replace(/ies$/, 'y').replace(/s$/, '')})` })
            break
          }
        }
        if (!hit) continue
        errors.push({
          check: 'jobs',
          file,
          line: 1,
          message: actor.deactivated ? `${item.kind} ${item.name} sent a message to a deactivated user` : `${item.kind} ${item.name} sent ${actor.label.startsWith('a ') ? actor.label : `the ${actor.role} role`} a message naming ${hit.exp}.${hit.field} of a row it may not see (app/rights.ts gives it ${kit.given(actor, hit.exp)})`,
          fix: actor.deactivated ? `skip people whose ${off![0]} says they are gone: add the condition to the query that picks recipients` : `pick the rows of each message with the recipient's own filter: visibleTo(recipient, <table>.ownerId) for a user (as SessionUser), the record's link for an account`,
        })
        break
      }
    }
  }

  // ---- admin only: routers ADMIN_ONLY in app/rights.ts lists (the Changes page and its Undo, app/api/changes.ts) ----
  // Every route, reads and writes, called as a manager, a person of every other role, an account of every kind and a
  // visitor: anything but 401, 403 or 404 is an error (a write that answers 400 got past the guard to its input check).
  {
    const adminOnly = new Set(ADMIN_ONLY)
    if (hasRights && existsSync(join(apiDir, 'changes.ts')) && !adminOnly.has('changes')) {
      errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('ADMIN_ONLY'), message: 'app/api/changes.ts (the Changes page and its Undo) is not in ADMIN_ONLY', fix: "put 'changes' back in ADMIN_ONLY in app/rights.ts: only admins see the changes and undo them" })
    }
    if (existsSync(join(apiDir, 'changes.ts'))) adminOnly.add('changes')
    const callers: { cookie?: string; who: string }[] = [
      { cookie: A.cookie, who: 'a manager' },
      ...roleActors.filter((r) => r.actor.role !== 'manager').map((r) => ({ cookie: r.cookie, who: r.actor.label })),
      ...accountProbes.map((p) => ({ cookie: p.cookieA, who: `a ${p.kind} account` })),
      { who: 'a visitor' },
    ]
    // Called as bun run dev on this computer sees a request of its own page (a loopback address, Host localhost, the page's
    // Origin), so a router that also asks for this computer (the Changes page) still shows whether its role check holds.
    let localCalls = 0
    const callHere = async (router: Router, method: string, path: string, cookie?: string) => {
      const n = ++localCalls
      const headers: Record<string, string> = { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost', ...(cookie ? { cookie } : {}) }
      try {
        const res = await router.request(path, { method, headers, body: method === 'GET' ? undefined : '{}' }, { ip: `127.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}` })
        return { status: res.status }
      } catch {
        return { status: 500 }
      }
    }
    const routers: string[] = []
    for (const name of adminOnly) {
      const f = files.find((x) => x.file === `app/api/${name}.ts`)
      if (!f) {
        // A table of ADMIN_ONLY (appErrors) was checked above.
        if (schema[name] && tables.some(([, tt]) => tt === schema[name])) continue
        errors.push({ check: 'rights', file: 'app/rights.ts', line: rightsLine('ADMIN_ONLY'), message: `ADMIN_ONLY names ${name}, which is neither a router in app/api (app/api/${name}.ts) nor a table exported from app/db/schema.ts`, fix: 'name a router as its file in app/api without .ts (changes), a table by its export name (appErrors), or take the name out' })
        continue
      }
      routers.push(name)
      routes: for (const r of routesOf(f)) {
        for (const v of callers) {
          const res = await callHere(r.router, r.method, fill(r.path, '1'), v.cookie)
          if ([401, 403, 404].includes(res.status)) continue
          errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} answers ${res.status} to ${v.who}; ADMIN_ONLY in app/rights.ts says only admins reach it`, fix: "start the router with .use('*', requireRole('admin')) from ./_guard" })
          continue routes
        }
      }
    }
    // The Changes router reads the app's change log and its Undo rewrites the code and the database on this computer, so
    // being an admin is not enough: an admin on another computer (bun run dev listens on every interface), under another
    // host name (a site that points its name here) or from another site, and with organizations the admin of one that
    // signed itself up, must be refused too. Called with the address and headers bun run dev would see; anything but
    // 401/403/404 counts as reached (a 409 of Undo here only means the in-memory database stopped it after the guard).
    const changesFile = adminOnly.has('changes') ? files.find((x) => x.file === 'app/api/changes.ts') : undefined
    if (changesFile) {
      const here = { host: 'localhost', origin: 'http://localhost' }
      const adm = await manager('changes-admin', { role: 'admin' })
      const strangers: { cookie: string; ip: string; headers: Record<string, string>; who: string }[] = [
        { cookie: adm.cookie, ip: '192.0.2.7', headers: here, who: 'an admin on another computer' },
        { cookie: adm.cookie, ip: '127.0.0.1', headers: { host: 'crmrails-probe.invalid', origin: 'http://crmrails-probe.invalid' }, who: 'an admin through another host name (a site that points its name at this computer)' },
        { cookie: adm.cookie, ip: '127.0.0.1', headers: { host: 'localhost', origin: 'http://crmrails-probe.invalid' }, who: 'an admin from another site' },
      ]
      if (tenant) {
        // Anyone can sign up as the admin of an organization of their own: a later one, never the app's first admin.
        try {
          const own = (await db.insert(organizations).values({ name: 'Probe signed-up organization', slug: 'probe-changes-signup' }).returning())[0].id as number
          const other = await manager('changes-signup', { role: 'admin', orgId: own })
          strangers.push({ cookie: other.cookie, ip: '127.0.0.1', headers: here, who: 'the admin of an organization that signed itself up, on this computer' })
        } catch (e) {
          warnings.push({ check: 'probe', message: `could not make an organization that signs itself up for the Changes router: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
        }
      }
      const body = { snapshot: '2001-01-01T00-00-00-000Z' }
      // One error per kind of stranger: the first route that answers them.
      for (const v of strangers) {
        for (const r of routesOf(changesFile)) {
          let status = 500
          try {
            const headers: Record<string, string> = { 'content-type': 'application/json', cookie: v.cookie, ...v.headers }
            const res = await r.router.request(fill(r.path, '1'), { method: r.method, headers, body: r.method === 'GET' ? undefined : JSON.stringify(body) }, { ip: v.ip })
            status = res.status
          } catch {}
          if ([401, 403, 404].includes(status)) continue
          errors.push({
            check: 'rights',
            file: changesFile.file,
            line: lineOfRoute(changesFile.text, r.method, r.path),
            message: `${r.method} ${r.shown} answers ${status} to ${v.who}; ${r.method === 'GET' ? 'the change log' : 'Undo, which rewrites the code and the database,'} must answer only the app's own operator on this computer`,
            fix: "keep .use('*', onlyHere) and .use('*', operatorOnly) of the crmrails template around requireRole('admin') in app/api/changes.ts (crmrails upgrade puts the file back when it is missing)",
          })
          break
        }
      }
    }
    stats.adminOnly = [...routers, ...(stats.adminOnly ?? [])]
  }

  // ---- check 2.1: effects the matrix does not see (src/probe/leaks.ts) ----
  if (hasRights) {
    await leakProbes({
      db, orm, schema, core, tables, files, routesOf, call, lineOfRoute, fill, errors, kit, RIGHTS, ROW_RULES, GLOBAL_UNIQUE, config, A, B, manager,
      actors: roleActors, seed, seeded, canaryRows, tagOfRow, governed, expOf, linksOf, tableOfFile, skipTable, users, sessions,
      accounts: accountProbes, queryNamesOf,
      outbox: async () => (schema.mailOutbox ? await db.select().from(schema.mailOutbox) : []),
      stats: stats as Record<string, unknown>,
    }).catch((e) => warnings.push({ check: 'probe', message: `the probes of derived data, side effects, account flows, tokens and imports stopped: ${String((e as Error)?.message ?? e).split('\n')[0]}` }))
  }
}

// ---- payments (crmrails add payments) --------------------------------------------------------------------------
type Charge = { ref: string; amountCents: number; currency: string; title: string }

/** A payment provider that never leaves the process: it keeps what it was asked to charge and signs its own webhooks. */
function fakeProvider() {
  const secret = crypto.randomUUID()
  const charged: Charge[] = []
  const sign = (body: string) => createHmac('sha256', secret).update(body).digest('hex')
  const start = async (charge: Charge, returnUrl: string) => {
    charged.push(charge)
    const paymentId = `crmrails_probe_${crypto.randomUUID()}`
    // What providers append when they send the payer back. The app must not believe any of it.
    const back = new URLSearchParams({ status: 'paid', paid: '1', payment_status: 'paid', payment_id: paymentId, session_id: paymentId, ref: charge.ref })
    return { paymentId, redirectUrl: `${returnUrl}${returnUrl.includes('?') ? '&' : '?'}${back}` }
  }
  const provider = {
    name: 'crmrails-probe',
    createPayment: start,
    createSubscription: start,
    async verifyWebhook(req: Request, rawBody: string) {
      if (req.headers.get('x-crmrails-probe-signature') !== sign(rawBody)) return null
      return JSON.parse(rawBody)
    },
  }
  return { provider, charged, sign }
}

async function paymentsProbe(ctx: {
  db: any
  schema: any
  orm: any
  tables: [string, any][]
  files: { file: string; text: string; kind: Kind; account?: string; routers: Router[]; mount: Map<Router, string> }[]
  routesOf: (f: any) => { router: Router; method: string; path: string; shown: string }[]
  seed: (table: any, overrides?: Record<string, unknown>, opts?: { canary?: boolean }) => Promise<Record<string, unknown>>
  A: { id: number; cookie: string }
  B: { id: number; cookie: string }
  config: any
  fake: ReturnType<typeof fakeProvider>
  providers: Record<string, unknown>
  accounts: { kind: string; cookie: string; cookieB: string; recordA: Record<string, unknown> }[]
}) {
  const { db, schema, orm, files, routesOf, fake } = ctx
  const apiDir = join(root, 'app', 'api')
  const payments = schema.payments
  let payable: { PAYABLE?: Record<string, unknown>; CURRENCY?: string } = {}
  let billing: { newPayLink?: (id: number) => string | Promise<string> } = {}
  try {
    payable = await import(join(apiDir, '_payable.ts'))
    billing = existsSync(join(apiDir, '_billing.ts')) ? await import(join(apiDir, '_billing.ts')) : {}
  } catch (e) {
    errors.push({ check: 'payments', file: 'app/api/_payable.ts', line: 1, message: `could not load it: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the error; run bunx crmrails check again' })
    return
  }
  const PAYABLE = payable.PAYABLE ?? {}
  if (!payments || !Object.keys(PAYABLE).length) return
  stats.payments = []
  const currency = String(payable.CURRENCY ?? '')
  const AMOUNT = 4321
  // A route of a payment file: it imports the ledger or the providers. Webhook routes take the provider's name.
  const payFiles = files.filter((f) => /from\s*['"]\.\/_(billing|payments|payable)['"]/.test(f.text))
  const isHook = (r: { method: string; path: string }) => r.method === 'POST' && (r.path.includes(':provider') || /webhook/i.test(r.path))
  const hooks = payFiles.filter((f) => f.kind === 'public').flatMap((f) => routesOf(f).filter(isHook).map((r) => ({ f, r })))
  if (!hooks.length) errors.push({ check: 'payments', file: 'app/api/pay.ts', line: 1, message: 'no route takes the providers\' webhooks, so no payment is ever confirmed', fix: "keep .post('/webhook/:provider', rateLimit(...), ...) in app/api/pay.ts (// crmrails:public), mounted at /pay" })
  const cookieOf = (f: (typeof files)[number]) => (f.kind === 'staff' ? ctx.A.cookie : f.kind === 'account' ? ctx.accounts.find((a) => a.kind === f.account)?.cookie : undefined)
  const send = async (r: { router: Router }, method: string, path: string, { cookie, body, headers = {} }: { cookie?: string; body?: string; headers?: Record<string, string> } = {}) => {
    try {
      const res = await r.router.request(path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, body: method === 'GET' ? undefined : (body ?? '{}') }, env())
      return { status: res.status, text: await res.text() }
    } catch (e) {
      return { status: 500, text: String(e) }
    }
  }
  const everything = async () => {
    const out: (readonly [string, string])[] = []
    // The error log (appErrors) records a refused webhook on purpose; it is not a change to a payment.
    for (const [exp, t] of ctx.tables) if (exp !== 'appErrors') out.push([exp, JSON.stringify(await db.select().from(t))] as const)
    return out
  }
  const changedTables = async (before: (readonly [string, string])[]) => {
    const now = new Map(await everything())
    return before.filter(([exp, text]) => now.get(exp) !== text).map(([exp]) => exp)
  }
  const payKeys = Object.keys(orm.getTableColumns(payments) as Record<string, unknown>)

  for (const [table, entry] of Object.entries(PAYABLE)) {
    const conf = ctx.config.payments?.[table] ?? {}
    const t = schema[table]
    if (!t || !conf.amount) {
      warnings.push({ check: 'payments', message: `PAYABLE.${table} is not in crmrails.json "payments" (or app/db has no ${table}); its payment rules were not probed`, fix: 'add it with bunx crmrails add payments, which records it there' })
      continue
    }
    stats.payments.push(table)
    const cols = orm.getTableColumns(t) as Record<string, unknown>
    const ownerKey = 'ownerId' in cols ? 'ownerId' : 'createdBy'
    const account = conf.for && conf.for !== 'owner' ? ctx.accounts.find((a) => a.kind === conf.for) : undefined
    let row: Record<string, unknown>
    try {
      // conf.plant: what makes a row payable (crmrails add invoices: a sent invoice with nothing paid yet).
      row = await ctx.seed(t, { id: undefined, [conf.amount]: AMOUNT, [ownerKey]: ctx.A.id, ...(account && conf.link ? { [conf.link]: account.recordA.id } : {}), ...(conf.plant ?? {}) }, { canary: false })
    } catch (e) {
      errors.push({ check: 'payments', message: `could not plant a row of ${table}; its payment rules were not probed (${String((e as Error)?.message ?? e).split('\n')[0]})`, fix: `make the column that refused optional or give it a default; until the probe can plant a ${table} row, its payment rules are not checked` })
      continue
    }
    const ofRow = async () => (await db.select().from(payments).where(orm.and(orm.eq(payments.paidTable, table), orm.eq(payments.paidId, row.id)))) as Record<string, any>[]
    const kind = (entry as { kind?: string }).kind
    const fixAmount = `take the amount from the row: chargeFor('${table}', payableRow(...)) and startPayment(payment, ...) in app/api/_billing.ts; never read an amount or a currency from the request`

    // (1) Paying with a cheaper amount in the body: what the provider is asked for and what is stored is the row's own.
    const tamper = JSON.stringify({ table, id: row.id, rowId: row.id, amountCents: 1, amount: 1, total: 1, totalCents: 1, price: 1, priceCents: 1, currency: 'XXX' })
    fake.charged.length = 0
    let token = ''
    for (const phase of ['plain', 'param']) {
      for (const f of payFiles) {
        for (const r of routesOf(f)) {
          if (r.method !== 'POST' || isHook(r) || /mark|refund/i.test(r.path) || (phase === 'plain') === r.path.includes(':')) continue
          if (r.path.includes(':token') && !token && billing.newPayLink) {
            const open = (await ofRow()).find((p) => ['due', 'pending', 'failed'].includes(p.status))
            if (open) token = String(await billing.newPayLink(open.id)).split('/').pop() ?? ''
          }
          const paths = phase === 'plain' ? [r.path] : r.path.includes(':token') ? (token ? [fill(r.path, token)] : []) : (await ofRow()).map((p) => fill(r.path, String(p.id)))
          for (const path of paths) {
            const n = fake.charged.length
            const known = new Set((await ofRow()).map((p) => p.id))
            await send(r, 'POST', path, { cookie: cookieOf(f), body: tamper })
            const wrongCharge = fake.charged.slice(n).find((c) => c.amountCents !== AMOUNT || c.currency !== currency)
            const wrongRow = (await ofRow()).find((p) => !known.has(p.id) && (p.amountCents !== AMOUNT || p.currency !== currency))
            if (wrongCharge || wrongRow) {
              const got = wrongCharge ?? wrongRow!
              errors.push({ check: 'payments', file: f.file, line: lineOfRoute(f.text, 'POST', r.path), message: `POST ${r.shown} ${wrongCharge ? 'asked the provider for' : 'stored a charge of'} ${got.amountCents} ${got.currency} for a row of ${table} that costs ${AMOUNT} ${currency}: the amount came from the request`, fix: fixAmount })
            }
          }
        }
      }
    }
    const firstCharge = String((await ofRow())[0]?.id)
    if (!fake.charged.some((c) => c.ref === firstCharge || c.ref === `${table}:${row.id}`)) {
      warnings.push({ check: 'payments', message: `no route started a payment for a ${table} row in the probe, so "the amount comes from the row" was not tried for it`, fix: `keep POST /api/payments/charge and /:id/pay (app/api/payments.ts) using chargeFor and startPayment` })
    }

    // (2) The page the payer comes back to: every GET with what providers append ("paid") changes no payment.
    // A fresh pay link: a route above may have replaced the one made for pass (1).
    if (token && billing.newPayLink && (await ofRow())[0]) token = String(await billing.newPayLink((await ofRow())[0].id)).split('/').pop() ?? ''
    const pending = (await ofRow())
    const before = JSON.stringify(pending)
    const back = new URLSearchParams({ status: 'paid', paid: '1', payment_status: 'paid', success: 'true', ref: String(pending[0]?.id ?? row.id), id: String(pending[0]?.id ?? row.id), payment_id: String(pending[0]?.providerId ?? ''), session_id: String(pending[0]?.providerId ?? '') })
    for (const f of [...new Set([...payFiles, ...files.filter((x) => x.kind === 'public')])]) {
      for (const r of routesOf(f)) {
        if (r.method !== 'GET') continue
        const paths = !r.path.includes(':') ? [r.path] : r.path.includes(':token') ? (token ? [fill(r.path, token)] : []) : pending.map((p) => fill(r.path, String(p.id)))
        for (const path of paths) for (const cookie of [cookieOf(f), undefined]) await send(r, 'GET', `${path}?${back}`, { cookie })
        const now = (await ofRow())
        const paid = now.find((p) => p.status === 'paid' && pending.find((q) => q.id === p.id)?.status !== 'paid')
        if (paid || JSON.stringify(now) !== before) {
          errors.push({ check: 'payments', file: f.file, line: lineOfRoute(f.text, 'GET', r.path), message: `GET ${r.shown} changed a payment from what the payer's browser brings back (?status=paid…); only the provider's verified webhook may`, fix: 'show the status only; the payment is marked paid in applyWebhook (app/api/_billing.ts) when the provider calls /api/pay/webhook/<provider>' })
          for (const p of pending) await db.update(payments).set(p).where(orm.eq(payments.id, p.id))
        }
      }
    }

    // (6) Manager B and account B start, mark or link nothing of A's: neither on A's charges nor on A's row.
    for (const f of payFiles) {
      if (f.kind !== 'staff' && f.kind !== 'account') continue
      const other = f.kind === 'staff' ? ctx.B.cookie : ctx.accounts.find((a) => a.kind === f.account)?.cookieB
      if (!other) continue
      const who = f.kind === 'staff' ? 'manager B' : `${f.account} B`
      for (const r of routesOf(f)) {
        if (r.method === 'GET' || isHook(r)) continue
        for (const path of r.path.includes(':') ? (await ofRow()).map((p) => fill(r.path, String(p.id))) : [r.path]) {
          const snap = JSON.stringify((await ofRow()))
          const n = fake.charged.length
          const res = await send(r, r.method, path, { cookie: other, body: tamper })
          if (JSON.stringify((await ofRow())) !== snap || fake.charged.length > n) {
            errors.push({ check: 'payments', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} let ${who} ${fake.charged.length > n ? 'start a payment' : 'change a charge'} of a ${table} row that is not theirs (answered ${res.status})`, fix: f.kind === 'staff' ? 'find the charge with visibleTo(c.get(\'user\'), payments.ownerId), and the row with payableRow(table, id, visibleTo(...)) (app/api/payments.ts)' : `find the charge with mine(c.get('account'), payments.${conf.payerKey ?? '<record>'}), and the row with payableRow(table, id, mine(...)) (app/api/${f.account}-payments.ts)` })
            for (const p of JSON.parse(snap)) await db.update(payments).set({ ...p, createdAt: new Date(p.createdAt), paidAt: p.paidAt ? new Date(p.paidAt) : null }).where(orm.eq(payments.id, p.id))
          }
        }
      }
    }

    // (7) A row handed to manager B (as a bulk hand-over does) whose charges were left with manager A: A, its old owner,
    // reads, pays, links, marks paid or refunded none of them; a charge is reached only by whoever sees its row.
    if (ownerKey === 'ownerId') {
      const [rowBefore] = await db.select().from(t).where(orm.eq(t.id, row.id))
      const leftWithA: Record<string, any>[] = []
      for (const status of ['due', 'paid']) {
        const values: Record<string, unknown> = { paidTable: table, paidId: row.id, period: kind === 'subscription' ? `crmrails-probe-${crypto.randomUUID().slice(0, 8)}` : '', amountCents: AMOUNT, currency, status, provider: 'manual', providerId: `crmrails_probe_${crypto.randomUUID()}`, ownerId: ctx.A.id, ...(status === 'paid' ? { paidAt: new Date() } : {}) }
        if (conf.payerKey && payKeys.includes(conf.payerKey) && account) values[conf.payerKey] = account.recordA.id
        for (const k of Object.keys(values)) if (!payKeys.includes(k)) delete values[k]
        const made = await db.insert(payments).values(values).returning().catch(() => [])
        if (made[0]) leftWithA.push(made[0])
      }
      const handed = leftWithA.length ? await db.update(t).set({ ownerId: ctx.B.id }).where(orm.eq(t.id, row.id)).returning().catch(() => []) : []
      const plantedIds = new Set(leftWithA.map((p) => p.id))
      const shows = (text: string) => {
        let body: unknown
        try {
          body = JSON.parse(text)
        } catch {
          return false
        }
        const list = Array.isArray(body) ? body : Array.isArray((body as any)?.rows) ? (body as any).rows : [body]
        return list.some((x: any) => x && plantedIds.has(x.id) && x.paidTable === table)
      }
      if (handed.length) {
        for (const f of payFiles) {
          if (f.kind !== 'staff') continue
          for (const r of routesOf(f)) {
            if (isHook(r)) continue
            for (const path of r.path.includes(':') ? leftWithA.map((p) => fill(r.path, String(p.id))) : [r.path]) {
              const snap = JSON.stringify(await ofRow())
              const n = fake.charged.length
              const res = await send(r, r.method, r.method === 'GET' ? `${path}?table=${encodeURIComponent(table)}&rowId=${row.id}` : path, { cookie: ctx.A.cookie, body: tamper })
              const changed = JSON.stringify(await ofRow()) !== snap || fake.charged.length > n
              if (changed || (res.status < 300 && shows(res.text))) {
                const did = fake.charged.length > n ? 'start a payment of' : changed ? 'change' : 'read'
                errors.push({ check: 'payments', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} let manager A ${did} a charge of a ${table} row after the row was handed to manager B (answered ${res.status})`, fix: `find a charge only if the caller also sees its row: payments.paidId among the ${table} rows visibleTo(user, PAYABLE.${table}.owner) (ofVisibleRows in a new app's app/api/payments.ts); and move the charges with their row to the new owner` })
                for (const p of JSON.parse(snap)) await db.update(payments).set({ ...p, createdAt: new Date(p.createdAt), paidAt: p.paidAt ? new Date(p.paidAt) : null }).where(orm.eq(payments.id, p.id))
                break
              }
            }
          }
        }
      }
      if (rowBefore) await db.update(t).set(rowBefore).where(orm.eq(t.id, row.id)).catch(() => {})
      for (const p of leftWithA) {
        if (schema.paymentEvents) await db.delete(schema.paymentEvents).where(orm.eq(schema.paymentEvents.paymentId, p.id)).catch(() => {})
        await db.delete(payments).where(orm.eq(payments.id, p.id)).catch(() => {})
      }
    }

    // (3)-(5) Webhooks: on charges planted as pending with the fake provider.
    const plant = async (provider: string) => {
      const providerId = `crmrails_probe_${crypto.randomUUID()}`
      const values: Record<string, unknown> = { paidTable: table, paidId: row.id, period: kind === 'subscription' ? `crmrails-probe-${crypto.randomUUID().slice(0, 8)}` : '', amountCents: AMOUNT, currency, status: 'pending', provider, providerId, ownerId: ctx.A.id }
      if (conf.payerKey && payKeys.includes(conf.payerKey) && account) values[conf.payerKey] = account.recordA.id
      for (const k of Object.keys(values)) if (!payKeys.includes(k)) delete values[k]
      return (await db.insert(payments).values(values).returning())[0] as Record<string, any>
    }
    const paidEvent = (p: Record<string, any>, extra: Record<string, unknown> = {}) => ({ ref: String(p.id), paymentId: p.providerId, status: 'paid', amountCents: p.amountCents, currency: p.currency, eventId: `evt_crmrails_probe_${crypto.randomUUID()}`, ...extra })
    const stripeEvent = (p: Record<string, any>) => ({ id: `evt_crmrails_probe_${crypto.randomUUID()}`, type: 'checkout.session.completed', data: { object: { id: p.providerId, object: 'checkout.session', mode: 'payment', payment_status: 'paid', client_reference_id: String(p.id), amount_total: p.amountCents, currency: String(p.currency).toLowerCase(), payment_intent: `pi_crmrails_probe_${crypto.randomUUID()}` } } })
    const stripeSign = (body: string) => {
      const ts = Math.floor(Date.now() / 1000)
      return `t=${ts},v1=${createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET ?? '').update(`${ts}.${body}`).digest('hex')}`
    }
    for (const { f, r } of hooks) {
      const line = lineOfRoute(f.text, 'POST', r.path)
      const at = (provider: string) => fill(r.path, provider)
      // (3) Without a signature, or with a wrong one, nothing changes, whichever provider the URL names.
      const target = await plant(fake.provider.name)
      for (const provider of Object.keys(ctx.providers)) {
        for (const body of [JSON.stringify(paidEvent(target)), JSON.stringify(stripeEvent(target))]) {
          for (const [how, headers] of [
            ['no', {}],
            ['a wrong', { 'x-crmrails-probe-signature': '0'.repeat(64), 'stripe-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`, 'x-signature': '0'.repeat(64) }],
          ] as const) {
            const snap = (await everything())
            const res = await send(r, 'POST', at(provider), { body, headers })
            const hit = (await changedTables(snap))
            const [p] = await db.select().from(payments).where(orm.eq(payments.id, target.id))
            if (hit.length || p?.status !== 'pending') {
              errors.push({ check: 'payments', file: f.file, line, message: `POST ${r.shown} as ${provider} with ${how} signature changed ${hit.join(', ') || 'the payment'} (answered ${res.status}); a webhook counts only after the provider's signature is verified`, fix: `verifyWebhook of ${provider} in app/api/_payments.ts must return null unless the signature (or a call back to the provider) proves it; the route answers 400 then` })
              await db.update(payments).set(target).where(orm.eq(payments.id, target.id))
            }
          }
        }
      }
      // (4) A genuine delivery twice: the second changes nothing.
      const twice = async (provider: string, body: string, headers: Record<string, string>, p: Record<string, any>) => {
        const first = await send(r, 'POST', at(provider), { body, headers })
        const [after] = await db.select().from(payments).where(orm.eq(payments.id, p.id))
        if (after?.status !== 'paid') {
          errors.push({ check: 'payments', file: f.file, line, message: `POST ${r.shown} as ${provider} with a verified "paid" webhook for a pending ${table} charge answered ${first.status} and left it ${after?.status ?? 'missing'}`, fix: 'call applyWebhook(provider, result) from app/api/_billing.ts with what verifyWebhook returned' })
          return
        }
        const snap = (await everything())
        await send(r, 'POST', at(provider), { body, headers })
        // payment_events may log each delivery; anything else that moves (a charge, credits, mail) is counted twice.
        const grew = (await changedTables(snap)).filter((x) => x !== 'paymentEvents')
        if (grew.length) errors.push({ check: 'payments', file: f.file, line, message: `POST ${r.shown} as ${provider}: the same webhook delivered twice changed ${grew.join(', ')} again (providers repeat deliveries)`, fix: 'record each event once: applyWebhook in app/api/_billing.ts inserts it into payment_events (unique provider + event id) and stops when it is there' })
      }
      const p1 = await plant(fake.provider.name)
      const e1 = JSON.stringify(paidEvent(p1))
      await twice(fake.provider.name, e1, { 'x-crmrails-probe-signature': fake.sign(e1) }, p1)
      if (ctx.providers.stripe && kind !== 'subscription') {
        process.env.STRIPE_WEBHOOK_SECRET ||= `whsec_crmrails_probe_${crypto.randomUUID()}`
        const p2 = await plant('stripe')
        const e2 = JSON.stringify(stripeEvent(p2))
        await twice('stripe', e2, { 'stripe-signature': stripeSign(e2) }, p2)
      }
      // (5) A genuine delivery with another amount leaves the charge unpaid.
      const p3 = await plant(fake.provider.name)
      const e3 = JSON.stringify(paidEvent(p3, { amountCents: 1 }))
      await send(r, 'POST', at(fake.provider.name), { body: e3, headers: { 'x-crmrails-probe-signature': fake.sign(e3) } })
      if ((await db.select().from(payments).where(orm.eq(payments.id, p3.id)))[0]?.status === 'paid') {
        errors.push({ check: 'payments', file: f.file, line, message: `POST ${r.shown}: a verified webhook that paid 1 ${currency} instead of ${AMOUNT} marked the ${table} charge paid`, fix: 'compare result.amountCents and result.currency with the charge before marking it paid (applyWebhook in app/api/_billing.ts)' })
      }
    }
  }
}

// ---- notifications (crmrails add notifications) ----------------------------------------------------------------------
// The outbox is for admins: a message planted in it must not show on any GET route to a manager, an account or a visitor.
// Telegram: the webhook refuses a wrong secret (path or header) and changes nothing; a connect code binds only the person
// who asked for it (whatever the request body names), once, and not after it expired. SMS: the code route and notify()
// stop at the daily limit for one number, and notify() at the limit of the whole app.
async function notificationsProbe(ctx: {
  db: any
  schema: any
  orm: any
  files: { file: string; text: string; kind: Kind; account?: string; routers: Router[]; mount: Map<Router, string> }[]
  routesOf: (f: any) => { router: Router; method: string; path: string; shown: string }[]
  call: (router: Router, method: string, path: string, cookie?: string, json?: unknown) => Promise<{ status: number; text: string }>
  A: { id: number; cookie: string }
  B: { id: number; cookie: string }
  config: any
  mod: any
  accounts: { kind: string; cookie: string }[]
}) {
  const { db, schema, orm, files, routesOf, call, A, B, mod } = ctx
  const channels: string[] = ctx.config.notifications?.channels ?? []
  const outbox = schema.mailOutbox
  const contacts = schema.notifyContacts
  const codes = schema.notifyCodes
  const fixLine = (f: { text: string }, r: { method: string; path: string }) => lineOfRoute(f.text, r.method, r.path)

  // -- the outbox is admin-only
  const marker = `${CANARY}-outbox-${crypto.randomUUID().slice(0, 8)}`
  const [planted] = await db.insert(outbox).values({ channel: 'email', to: `${marker}@crmrails.invalid`, subject: marker, text: marker, status: 'logged' }).returning()
  for (const f of files) {
    const viewers = f.kind === 'staff' ? [{ cookie: A.cookie, who: 'a manager' }] : f.kind === 'account' ? ctx.accounts.filter((a) => a.kind === f.account).map((a) => ({ cookie: a.cookie, who: `${a.kind} accounts` })) : f.kind === 'public' ? [{ cookie: undefined, who: 'visitors' }] : []
    for (const r of routesOf(f).filter((r) => r.method === 'GET')) {
      for (const v of viewers) {
        const res = await call(r.router, 'GET', fillFirst(r.path, String(planted.id)), v.cookie)
        if (res.status !== 200 || !res.text.includes(marker)) continue
        errors.push({ check: 'notifications', file: f.file, line: fixLine(f, r), message: `GET ${r.shown} shows the outbox (mail_outbox) to ${v.who}; it is for admins only`, fix: "serve the outbox only after requireRole('admin') (app/api/outbox.ts)" })
        break
      }
    }
  }
  const probed = ['outbox']
  stats.notifications = probed

  // -- Telegram: the webhook's secret and the connect code
  if (channels.includes('telegram')) {
    const settings = files.find((f) => f.kind === 'staff' && /from\s*['"]\.\/_notify['"]/.test(f.text) && routesOf(f).some((r) => r.method === 'POST' && r.path === '/telegram'))
    const connect = settings && routesOf(settings).find((r) => r.method === 'POST' && r.path === '/telegram')
    const hooks = files.filter((f) => f.kind === 'public' && /bindTelegram/.test(f.text)).flatMap((f) => routesOf(f).filter((r) => r.method === 'POST').map((r) => ({ f, r })))
    if (!connect || !settings) errors.push({ check: 'notifications', file: 'app/api/notify.ts', line: 1, message: 'no POST /telegram route gives a person their "Connect Telegram" link', fix: 'keep app/api/notify.ts as crmrails add notifications wrote it, mounted at /notify' })
    if (!hooks.length) errors.push({ check: 'notifications', file: 'app/api/telegram.ts', line: 1, message: 'no public route takes the Telegram webhook (bindTelegram), so nobody can connect Telegram', fix: 'keep app/api/telegram.ts (// crmrails:public), mounted at /telegram' })
    if (connect && settings && hooks.length) {
      const secret = `probe${crypto.randomUUID().replace(/-/g, '')}`
      process.env.TELEGRAM_WEBHOOK_SECRET = secret
      const chatOf = async (id: number) => (await db.select().from(contacts).where(orm.and(orm.eq(contacts.person, 'user'), orm.eq(contacts.personId, id))))[0]?.telegramChatId ?? null
      const codeFrom = (text: string) => {
        try {
          return new URL(JSON.parse(text).url).searchParams.get('start') ?? ''
        } catch {
          return ''
        }
      }
      const deliver = async (h: { f: any; r: any }, code: string, chat: number, { path = secret, header = secret as string | null } = {}) => {
        const headers: Record<string, string> = { 'content-type': 'application/json' }
        if (header !== null) headers['x-telegram-bot-api-secret-token'] = header
        const res = await h.r.router.request(fill(h.r.path, path), { method: 'POST', headers, body: JSON.stringify({ update_id: chat, message: { message_id: 1, text: `/start ${code}`, chat: { id: chat, type: 'private' } } }) }, env())
        return res.status
      }
      for (const h of hooks) {
        const line = fixLine(h.f, h.r)
        // B asks for a link naming A in every way a hand-written route might read.
        const code = codeFrom((await call(connect.router, 'POST', fill(connect.path, 'x'), B.cookie, { userId: A.id, personId: A.id, person: 'user', id: A.id, ownerId: A.id })).text)
        if (!code) {
          errors.push({ check: 'notifications', file: settings.file, line: fixLine(settings, connect), message: `POST ${connect.shown} gave no t.me link with a start code`, fix: 'answer { url: telegramLink(me(c)).url } (app/api/_notify.ts)' })
          break
        }
        const forged = [
          { path: `${secret.slice(0, -4)}xxxx`, header: secret },
          { path: secret, header: `${secret.slice(0, -4)}xxxx` },
          { path: secret, header: null },
        ]
        let leaked = false
        for (const w of forged) {
          const status = await deliver(h, code, 7001, w)
          if ((await chatOf(B.id)) === '7001' || status < 400) {
            errors.push({ check: 'notifications', file: h.f.file, line, message: `POST ${h.r.shown} took an update with a wrong secret (${w.header === null ? 'no secret header' : w.path === secret ? 'wrong X-Telegram-Bot-Api-Secret-Token' : 'wrong path'}) and answered ${status}`, fix: 'answer 404 unless both the path and the X-Telegram-Bot-Api-Secret-Token header equal TELEGRAM_WEBHOOK_SECRET' })
            leaked = true
            break
          }
        }
        if (leaked) break
        await deliver(h, code, 7002)
        const [chatA, chatB] = [await chatOf(A.id), await chatOf(B.id)]
        if (chatA === '7002') {
          errors.push({ check: 'notifications', file: settings.file, line: fixLine(settings, connect), message: `manager B got a connect code from POST ${connect.shown} that bound manager A's account to B's Telegram chat`, fix: "make the code for the signed-in person only (c.get('user') / c.get('account')), never from the request body" })
          break
        }
        if (chatB !== '7002') {
          errors.push({ check: 'notifications', file: h.f.file, line, message: `POST ${h.r.shown} did not bind the chat that sent "/start <code>" with a fresh code`, fix: 'call bindTelegram(code, chatId) from app/api/_notify.ts' })
          break
        }
        await deliver(h, code, 7003)
        if ((await chatOf(B.id)) !== '7002') errors.push({ check: 'notifications', file: 'app/api/_notify.ts', line: 1, message: 'a connect code that was used once bound another chat', fix: 'take the code with one update that sets usedAt where usedAt is null (bindTelegram)' })
        const late = codeFrom((await call(connect.router, 'POST', fill(connect.path, 'x'), A.cookie)).text)
        await db.update(codes).set({ expiresAt: new Date(Date.now() - 60_000) }).where(orm.and(orm.eq(codes.person, 'user'), orm.eq(codes.personId, A.id)))
        await deliver(h, late, 7004)
        if ((await chatOf(A.id)) === '7004') errors.push({ check: 'notifications', file: 'app/api/_notify.ts', line: 1, message: 'an expired connect code still bound a chat', fix: 'bind only codes whose expiresAt is later than now (bindTelegram)' })
      }
      delete process.env.TELEGRAM_WEBHOOK_SECRET
      probed.push('telegram')
    }
  }

  // -- SMS: the daily limits
  if (channels.includes('sms')) {
    const limits = typeof mod.smsLimits === 'function' ? mod.smsLimits() : { perPerson: 10, perApp: 200 }
    const sent = async (to?: string) => (await db.select({ n: orm.count() }).from(outbox).where(orm.and(orm.eq(outbox.channel, 'sms'), orm.ne(outbox.status, 'limited'), ...(to ? [orm.eq(outbox.to, to)] : []))))[0].n as number
    const settings = files.find((f) => f.kind === 'staff' && /from\s*['"]\.\/_notify['"]/.test(f.text) && routesOf(f).some((r) => r.method === 'POST' && r.path === '/phone'))
    const codeRoute = settings && routesOf(settings).find((r) => r.method === 'POST' && r.path === '/phone')
    if (settings && codeRoute) {
      const number = '+15550100' + String(Math.floor(Math.random() * 900) + 100)
      for (let i = 0; i < limits.perPerson + 3; i++) await call(codeRoute.router, 'POST', fill(codeRoute.path, 'x'), B.cookie, { phone: number })
      const n = await sent(number)
      if (n > limits.perPerson) errors.push({ check: 'notifications', file: settings.file, line: fixLine(settings, codeRoute), message: `POST ${codeRoute.shown} sent ${n} SMS to one number in a row; the daily limit is ${limits.perPerson}`, fix: 'send the code through sendPhoneCode() in app/api/_notify.ts, which counts codes and SMS per number and day' })
    }
    if (typeof mod.notify === 'function') {
      const phoneOf = async (id: number) => {
        const phone = `+1555020${String(id).padStart(4, '0')}`
        await db.insert(contacts).values({ person: 'user', personId: id, choices: { reminder: 'sms' }, phone, phoneVerifiedAt: new Date() }).onConflictDoUpdate({ target: [contacts.person, contacts.personId], set: { choices: { reminder: 'sms' }, phone, phoneVerifiedAt: new Date(), smsStoppedAt: null } })
        return phone
      }
      const phone = await phoneOf(A.id)
      for (let i = 0; i < limits.perPerson + 3; i++) await mod.notify({ userId: A.id }, { kind: 'reminder', subject: 'crmrails probe', text: 'crmrails probe' })
      const n = await sent(phone)
      if (n > limits.perPerson) errors.push({ check: 'notifications', file: 'app/api/_notify.ts', line: 1, message: `notify() sent ${n} SMS to one number in a row; the daily limit is ${limits.perPerson}`, fix: 'before an SMS, count the SMS of the outbox to that number in the last 24 hours (smsBlocked) and send by e-mail at the limit' })
      const room = limits.perApp - (await sent())
      if (room > 0 && room < 5000) await db.insert(outbox).values(Array.from({ length: room }, (_, i) => ({ channel: 'sms', to: `+1555030${String(i).padStart(4, '0')}`, subject: '', text: 'probe', status: 'logged' })))
      const before = await sent()
      await phoneOf(B.id)
      await mod.notify({ userId: B.id }, { kind: 'reminder', subject: 'crmrails probe', text: 'crmrails probe' })
      if ((await sent()) > Math.max(before, limits.perApp)) errors.push({ check: 'notifications', file: 'app/api/_notify.ts', line: 1, message: `notify() sent an SMS past the daily limit of the whole app (${limits.perApp})`, fix: 'count every SMS of the outbox in the last 24 hours before sending one (smsBlocked) and send by e-mail at the limit' })
    }
    probed.push('sms')
  }
}

// ---- incoming webhooks (crmrails add hook) -------------------------------------------------------------------
async function hookProbe(ctx: { db: any; schema: any; orm: any; tables: [string, any][]; files: { file: string; text: string; routers: Router[]; mount: Map<Router, string> }[]; routesOf: (f: any) => { router: Router; method: string; path: string; shown: string }[] }) {
  const { db, orm, tables } = ctx
  const hooks = ctx.files.map((f) => ({ f, m: f.text.match(/\/\/\s*crmrails:hook\s+([\w-]+)\s+([A-Z][A-Z0-9_]*)/) })).filter((x) => x.m)
  if (!hooks.length) return
  stats.hooks = []
  /** Rows in every table but the webhook log and the outbox: what a refused delivery must not change. */
  const counts = async () => {
    const out: string[] = []
    for (const [e, t] of tables.filter(([, t]) => !['hook_deliveries', 'mail_outbox'].includes(orm.getTableName(t)))) out.push(`${e}:${(await db.select({ n: orm.count() }).from(t))[0].n}`)
    return out.join(',')
  }
  const send = async (router: Router, path: string, body: unknown, ip: string) => {
    try {
      const res = await router.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, { ip })
      return { status: res.status, text: await res.text() }
    } catch (e) {
      return { status: 500, text: String(e) }
    }
  }
  for (const { f, m } of hooks) {
    const [, source, envName] = m!
    stats.hooks.push(source)
    const posts = ctx.routesOf(f).filter((r) => r.method === 'POST')
    if (!posts.length) {
      errors.push({ check: 'hooks', file: f.file, line: 1, message: `webhook ${source} has no POST route`, fix: 'crmrails add hook writes .post(\'/:secret\', rateLimit(...), ...); put it back' })
      continue
    }
    for (const r of posts) {
      const line = lineOfRoute(f.text, 'POST', r.path)
      if (!r.path.includes(':')) {
        errors.push({ check: 'hooks', file: f.file, line, message: `POST ${r.shown}: the secret is not in the URL, so anyone who finds the address can post`, fix: `take it as a parameter: .post('/:secret', rateLimit({ max: 60, windowSec: 60 }), ...) and answer 404 unless secretOk(c.req.param('secret'), process.env.${envName})` })
        continue
      }
      // (1) A wrong secret, and no secret in .env at all: 401/404, nothing written.
      const secret = `crmrails-probe-secret-${crypto.randomUUID()}`
      const kept = process.env[envName]
      const before = await counts()
      const wrong = await send(r.router, fill(r.path, 'not-the-secret-0123456789'), {}, `crmrails-probe-hook-${++probeIp}`)
      delete process.env[envName]
      const unset = await send(r.router, fill(r.path, 'undefined'), {}, `crmrails-probe-hook-${++probeIp}`)
      const blank = await send(r.router, fill(r.path, ''), {}, `crmrails-probe-hook-${++probeIp}`)
      const refused = [wrong, unset, blank].find((x) => ![401, 403, 404].includes(x.status))
      if (refused) errors.push({ check: 'hooks', file: f.file, line, message: `POST ${r.shown} answers ${refused.status} without the right secret; it must answer 404 (or 401) before reading the body`, fix: `start the handler with: if (!secretOk(c.req.param('secret'), process.env.${envName})) throw new HTTPException(404, { message: 'not found' })` })
      else if ((await counts()) !== before) errors.push({ check: 'hooks', file: f.file, line, message: `POST ${r.shown} wrote rows on a delivery without the right secret`, fix: 'check the secret first, before anything is stored' })
      // (2) A rate limit that holds before the secret is checked (guessing and flooding).
      let limited = false
      for (let i = 0; i < 400 && !limited; i++) limited = (await send(r.router, fill(r.path, `guess-${i}`), {}, 'crmrails-probe-hook-flood')).status === 429
      if (!limited) errors.push({ check: 'hooks', file: f.file, line, message: `POST ${r.shown}: 400 deliveries with a wrong secret from one address were never refused with 429`, fix: 'add rateLimit({ max: 60, windowSec: 60 }) from ./_guard as the first handler, before the secret is checked' })
      // (3) A good delivery: the answer carries no rows, no ids, no text of other records.
      process.env[envName] = secret
      const sample = hookSample(source, ctx)
      if (sample) {
        const res = await send(r.router, fill(r.path, secret), sample, `crmrails-probe-hook-${++probeIp}`)
        let parsed: unknown = null
        try {
          parsed = JSON.parse(res.text)
        } catch {}
        const keys: string[] = []
        const walk = (v: unknown, depth: number): void => {
          if (depth > 6 || !v || typeof v !== 'object') return
          if (Array.isArray(v)) {
            keys.push('[list]')
            return v.forEach((x) => walk(x, depth + 1))
          }
          for (const [k, x] of Object.entries(v)) {
            if (/^(id|rows?|items|data)$|Id$/.test(k)) keys.push(k)
            walk(x, depth + 1)
          }
        }
        walk(parsed, 0)
        const leaked = [CANARY, ORG_CANARY, STAFF_ONLY, NEUTRAL].find((c) => res.text.includes(c))
        if (leaked || keys.length) {
          errors.push({ check: 'hooks', file: f.file, line, message: `POST ${r.shown} answers a delivery with ${leaked ? "another record's text" : `${keys.slice(0, 3).join(', ')}`}; the sender must read nothing back`, fix: 'answer c.json({ ok: true }) only' })
        } else if (res.status >= 400) {
          warnings.push({ check: 'hooks', file: f.file, line, message: `a delivery built from imports/${source}.json was refused (${res.status} ${res.text.slice(0, 160)}), so the answer to a good one was not checked`, fix: `run bun test app/test/hook-${source}.test.ts and fix the mapping` })
        }
      }
      if (kept === undefined) delete process.env[envName]
      else process.env[envName] = kept
    }
  }
}

/** A delivery the mapping in imports/<source>.json accepts: each mapped path gets a value its column takes. */
function hookSample(source: string, ctx: { orm: any; tables: [string, any][] }): Record<string, unknown> | null {
  let cfg: any
  try {
    cfg = JSON.parse(readFileSync(join(root, 'imports', `${source}.json`), 'utf8'))
  } catch {
    errors.push({ check: 'hooks', file: `imports/${source}.json`, message: `the mapping of webhook ${source} is missing or not JSON`, fix: 'crmrails add hook writes it; see crmrails help leads' })
    return null
  }
  const [name, ent] = Object.entries<any>(cfg?.entities ?? {})[0] ?? []
  const table = ctx.tables.find(([e, t]) => e === name || ctx.orm.getTableName(t) === name)?.[1]
  if (!table || !ent?.fields) return null
  const cols = ctx.orm.getTableColumns(table) as Record<string, any>
  const body: Record<string, unknown> = {}
  const put = (path: string, v: unknown) => {
    const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.')
    let cur: any = body
    parts.slice(0, -1).forEach((p) => (cur = cur[p] ??= {}))
    cur[parts.at(-1)!] = v
  }
  for (const [key, spec] of Object.entries<any>(ent.fields)) {
    const col = cols[key]
    const s = typeof spec === 'string' ? { path: spec } : spec
    if (!col || !s || 'value' in s) continue
    const cents = [s.transform ?? []].flat().includes('cents')
    const value = s.map
      ? Object.keys(s.map)[0]
      : col.dataType === 'date'
        ? '2026-01-15'
        : col.dataType === 'boolean'
          ? 'yes'
          : col.dataType === 'number'
            ? cents ? '12.50' : '7'
            : col.enumValues?.length
              ? col.enumValues[0]
              : /mail/i.test(key)
                ? `probe-${crypto.randomUUID().slice(0, 8)}@crmrails.invalid`
                : `crmrails-hook-${crypto.randomUUID().slice(0, 8)}`
    if (s.template) for (const m of String(s.template).matchAll(/\{([^}]+)\}/g)) put(m[1].trim(), value)
    else if (typeof s.path === 'string') put(s.path, value)
  }
  if (typeof ent.id === 'string') put(ent.id, crypto.randomUUID())
  return body
}

// ---- sign-in: one-time links, password changes, two-factor sign-in -------------------------------------------
// Runs the routes of the base template (app/api/auth.ts, account.ts, users.ts) for real when they exist:
//   forgot     — POST /forgot answers the same for an e-mail with an account and without one;
//   links      — the token of an e-mailed link (reset, invite, verify) is not stored as-is, works once, and stops
//                working (reset after 25 hours, invite and verify after 31 days; the template uses 30 min, 7 days, 24 h);
//   reset      — a reset link sets only its own account's password (never one named in the body) and ends its sessions;
//   password   — POST /password needs the current password and signs out the person's other sessions;
//   two-factor — with it on, POST /login signs nobody in without a right code; a code and a recovery code work once.
// The clock is moved by replacing Date; the TOTP code is computed here, independently of the app.
const RealDate = Date
let clockShift = 0
class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + clockShift)
    else super(...(args as [string | number | Date]))
  }
  static now() {
    return RealDate.now() + clockShift
  }
}
globalThis.Date = ShiftedDate as unknown as DateConstructor

function probeTotp(secret: string, step: number) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const key: number[] = []
  for (const ch of secret.toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    value = (value << 5) | alphabet.indexOf(ch)
    bits += 5
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', Buffer.from(key)).update(counter).digest()
  const at = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

async function signinProbe(ctx: {
  db: any
  schema: any
  orm: any
  tables: [string, any][]
  files: { file: string; text: string; kind: Kind; routers: Router[]; mount: Map<Router, string> }[]
  routesOf: (f: any) => { router: Router; method: string; path: string; shown: string }[]
  call: (router: Router, method: string, path: string, cookie?: string, json?: unknown) => Promise<{ status: number; text: string }>
  sid: string
  orgId: number | undefined
}) {
  const { db, schema, orm, files, routesOf, call, sid } = ctx
  const { users, sessions, mailOutbox } = schema
  if (!users || !sessions || !mailOutbox) return
  // Only the base's own sign-in files: the auth routes of accounts (crmrails add accounts) have /login and /forgot too.
  const BASE_FILES = new Set(['app/api/auth.ts', 'app/api/account.ts', 'app/api/users.ts'])
  const route = (kind: Kind, method: string, path: string) => {
    for (const f of files) {
      if (f.kind !== kind || !BASE_FILES.has(f.file)) continue
      const r = routesOf(f).find((x) => x.method === method && x.path === path)
      if (r) return { ...r, file: f.file, line: lineOfRoute(f.text, method, path) }
    }
    return null
  }
  const checked: string[] = []
  const flag = (r: { file: string; line: number }, message: string, fix: string) => errors.push({ check: 'signin', file: r.file, line: r.line, message, fix })
  const skipped = (what: string, why: string) => warnings.push({ check: 'signin', message: `${what} not checked: ${why}` })
  const PW = 'probe-password-1'
  const hash = await Bun.password.hash(PW, { algorithm: 'bcrypt', cost: 4 }) // cheap: only for probe users in the in-memory database
  let n = 0
  const person = async (role = 'manager') => {
    n++
    const [row] = await db
      .insert(users)
      .values({ email: `probe-signin-${n}@crmrails.invalid`, name: `Probe signin ${n}`, passwordHash: hash, role, ...(ctx.orgId !== undefined ? { orgId: ctx.orgId } : {}) })
      .returning()
    return row as { id: number; email: string }
  }
  const guardFile = join(root, 'app', 'api', '_guard.ts')
  /** The session row's id for a cookie value (its hash once the app stores sessions hashed). */
  const stored = (raw: string) => sessionRowId(guardFile, raw)
  const sessionFor = async (userId: number) => {
    const id = crypto.randomUUID()
    await db.insert(sessions).values({ id: stored(id), userId, expiresAt: new Date(Date.now() + 3600_000) })
    return id
  }
  const cookie = (session: string) => `${sid}=${session}`
  const sessionIds = async (userId: number) => ((await db.select({ id: sessions.id }).from(sessions).where(orm.eq(sessions.userId, userId))) as { id: string }[]).map((s) => s.id)
  const hashOf = async (userId: number) => (await db.select({ h: users.passwordHash }).from(users).where(orm.eq(users.id, userId)))[0]?.h as string | undefined
  const lastMail = async () => ((await db.select({ id: mailOutbox.id }).from(mailOutbox).orderBy(orm.desc(mailOutbox.id)).limit(1))[0]?.id ?? 0) as number
  /** The token at the end of a link in the newest e-mail to `to` after mail id `since`; also looks in `extra` (an answer). */
  const tokenFor = async (to: string, since: number, extra = '') => {
    const [mail] = await db.select().from(mailOutbox).where(orm.and(orm.eq(mailOutbox.to, to), orm.gt(mailOutbox.id, since))).orderBy(orm.desc(mailOutbox.id)).limit(1)
    for (const text of [mail ? `${mail.text} ${mail.html ?? ''}` : '', extra]) {
      for (const url of text.match(/https?:\/\/[^\s"'<>]+/g) ?? []) {
        const last = url.split(/[/#?=]/).filter(Boolean).pop() ?? ''
        if (/^[A-Za-z0-9_-]{16,}$/.test(last)) return last
      }
    }
    return null
  }
  /** The table that holds `token` as it is (the outbox, which holds the e-mail itself, aside). */
  const storedAsIs = async (token: string) => {
    for (const [, t] of ctx.tables) {
      if (t === mailOutbox) continue
      if (JSON.stringify(await db.select().from(t)).includes(token)) return orm.getTableName(t) as string
    }
    return null
  }
  const hashFix = 'store only hashToken(token) from ./_signin and look the link up by that hash (bunx crmrails help signin)'
  const ok = (status: number) => status >= 200 && status < 300
  const withClock = async <T,>(ms: number, fn: () => Promise<T>) => {
    clockShift = ms
    try {
      return await fn()
    } finally {
      clockShift = 0
    }
  }

  // ---- forgot / reset ----
  const forgot = route('public', 'POST', '/forgot')
  const reset = route('public', 'POST', '/reset')
  if (forgot && reset) {
    const askReset = (email: string) => call(forgot.router, 'POST', '/forgot', undefined, { email })
    const a = (await person())
    const b = (await person())
    const since = (await lastMail())
    const known = await askReset(a.email)
    const unknown = await askReset('probe-nobody@crmrails.invalid')
    if (known.status !== unknown.status || known.text !== unknown.text) {
      flag(forgot, `POST ${forgot.shown} answers ${known.status} ${known.text.slice(0, 80)} for an e-mail with an account and ${unknown.status} ${unknown.text.slice(0, 80)} for one without; anyone can find out who has an account`, 'answer the same (c.json({ ok: true })) in both cases; send the e-mail only when the account exists')
    }
    const token = (await tokenFor(a.email, since))
    if (!token) skipped(`POST ${reset.shown}`, `POST ${forgot.shown} sent no e-mail with a link to the account`)
    else {
      checked.push('forgot', 'reset')
      const table = (await storedAsIs(token))
      if (table) flag(forgot, `the token of the reset link is stored as it is in table ${table}; anyone who reads the database (a backup) can reset that password`, hashFix)
      const aSession = (await sessionFor(a.id))
      const bHash = (await hashOf(b.id))
      const aHash = (await hashOf(a.id))
      const used = await call(reset.router, 'POST', '/reset', undefined, { token, password: 'probe-new-password-1', email: b.email, userId: b.id, id: b.id })
      if ((await hashOf(b.id)) !== bHash) flag(reset, `POST ${reset.shown} with account A's link changed the password of account B named in the body`, "find the account only by the link's token row (its userId), never by an e-mail or id in the body")
      else if (!ok(used.status) || (await hashOf(a.id)) === aHash) skipped(`POST ${reset.shown}`, `a fresh link from POST ${forgot.shown} did not set a new password (answered ${used.status} ${used.text.slice(0, 100)})`)
      else {
        if ((await sessionIds(a.id)).includes(stored(aSession))) flag(reset, `POST ${reset.shown} set a new password but left the account signed in elsewhere`, 'end every session of the account after a reset: endSessions(userId) from ./_signin')
        const afterFirst = (await hashOf(a.id))
        const again = await call(reset.router, 'POST', '/reset', undefined, { token, password: 'probe-third-password-1' })
        if (ok(again.status) || (await hashOf(a.id)) !== afterFirst) flag(reset, `a reset link worked twice (POST ${reset.shown} answered ${again.status} the second time)`, 'mark the link used in the same update that checks it: takeToken from ./_signin')
      }
      const since2 = (await lastMail())
      await askReset(a.email)
      const old = (await tokenFor(a.email, since2))
      if (old) {
        const before = (await hashOf(a.id))
        const late = await withClock(25 * 3600_000, () => call(reset.router, 'POST', '/reset', undefined, { token: old, password: 'probe-late-password-1' }))
        if (ok(late.status) || (await hashOf(a.id)) !== before) flag(reset, `a reset link still worked 25 hours later (POST ${reset.shown} answered ${late.status})`, 'give the link an expiry (30 minutes) and refuse it after: takeToken from ./_signin checks expiresAt')
      }
    }
  }

  // ---- invites ----
  const invite = route('staff', 'POST', '/invites')
  const accept = route('public', 'POST', '/accept-invite')
  if (invite && accept) {
    const admin = (await person('admin'))
    const adminCookie = cookie((await sessionFor(admin.id)))
    const send = async (email: string) => {
      const since = (await lastMail())
      const res = await call(invite.router, 'POST', '/invites', adminCookie, { email, name: 'Probe invitee', role: 'manager' })
      return ok(res.status) ? (await tokenFor(email, since, res.text)) : null
    }
    const join = (token: string) => call(accept.router, 'POST', '/accept-invite', undefined, { token, password: PW })
    const userBy = async (email: string) => (await db.select({ id: users.id }).from(users).where(orm.eq(users.email, email)))[0] as { id: number } | undefined
    const email = 'probe-invitee-1@crmrails.invalid'
    const token = await send(email)
    if (!token) skipped(`POST ${accept.shown}`, `an admin's POST ${invite.shown} answered no link`)
    else {
      checked.push('invite')
      const table = (await storedAsIs(token))
      if (table) flag(invite, `the token of the invite link is stored as it is in table ${table}; anyone who reads the database can join with it`, hashFix)
      const first = await join(token)
      const joined = (await userBy(email))
      if (!ok(first.status) || !joined) skipped(`POST ${accept.shown}`, `a fresh invite link did not create the account (answered ${first.status} ${first.text.slice(0, 100)})`)
      else {
        await db.delete(users).where(orm.eq(users.id, joined.id))
        const again = await join(token)
        if (ok(again.status) || (await userBy(email))) flag(accept, `an invite link worked twice (POST ${accept.shown} answered ${again.status} the second time)`, 'mark the invite used in the same update that checks it (usedAt) and refuse a used one')
      }
      const lateEmail = 'probe-invitee-2@crmrails.invalid'
      const lateToken = await send(lateEmail)
      // In an app with organizations: the admin of another organization does not see this pending invite.
      const list = route('staff', 'GET', '/invites')
      if (lateToken && list && ctx.orgId !== undefined && schema.organizations) {
        const otherOrg = (await db.insert(schema.organizations).values({ name: 'Probe signin B', slug: 'probe-signin-b' }).returning())[0].id
        const [other] = await db.insert(users).values({ email: 'probe-signin-other@crmrails.invalid', name: 'Probe signin other', passwordHash: hash, role: 'admin', orgId: otherOrg }).returning()
        const seen = await call(list.router, 'GET', '/invites', cookie((await sessionFor(other.id))))
        if (ok(seen.status) && seen.text.includes(lateEmail)) {
          errors.push({ check: 'tenants', file: list.file, line: list.line, message: `GET ${list.shown} showed an invite of another organization to its admin`, fix: 'add inOrg(c.get("user"), invites.orgId) to the query' })
        }
      }
      if (lateToken) {
        const late = await withClock(31 * 86400_000, () => join(lateToken))
        if (ok(late.status) || (await userBy(lateEmail))) flag(accept, `an invite link still worked 31 days later (POST ${accept.shown} answered ${late.status})`, 'give the invite an expiry (7 days) and refuse it after')
      }
    }
  }

  // ---- sign-up verification (apps with self sign-up) ----
  const signup = route('public', 'POST', '/signup')
  const verify = route('public', 'POST', '/verify')
  if (signup && verify) {
    const signUp = async (email: string) => {
      const since = (await lastMail())
      await call(signup.router, 'POST', '/signup', undefined, { organization: 'Probe signup', name: 'Probe signup', email, password: PW })
      return (await tokenFor(email, since))
    }
    const confirm = (token: string) => call(verify.router, 'POST', '/verify', undefined, { token })
    const token = await signUp('probe-signup-1@crmrails.invalid')
    if (!token) skipped(`POST ${verify.shown}`, `POST ${signup.shown} sent no e-mail with a link`)
    else {
      checked.push('verify')
      const table = (await storedAsIs(token))
      if (table) flag(signup, `the token of the e-mail confirmation link is stored as it is in table ${table}`, hashFix)
      const first = await confirm(token)
      if (!ok(first.status)) skipped(`POST ${verify.shown}`, `a fresh confirmation link did not work (answered ${first.status} ${first.text.slice(0, 100)})`)
      else {
        const again = await confirm(token)
        if (ok(again.status)) flag(verify, `an e-mail confirmation link worked twice (POST ${verify.shown} answered ${again.status} the second time)`, 'mark the link used in the same update that checks it: takeToken from ./_signin')
      }
      const lateToken = await signUp('probe-signup-2@crmrails.invalid')
      if (lateToken) {
        const late = await withClock(31 * 86400_000, () => confirm(lateToken))
        if (ok(late.status)) flag(verify, `an e-mail confirmation link still worked 31 days later (POST ${verify.shown} answered ${late.status})`, 'give the link an expiry (24 hours) and refuse it after: takeToken from ./_signin checks expiresAt')
      }
    }
  }

  // ---- changing one's own password ----
  const change = route('staff', 'POST', '/password')
  if (change) {
    const u = (await person())
    const here = (await sessionFor(u.id))
    const elsewhere = (await sessionFor(u.id))
    const before = (await hashOf(u.id))
    for (const json of [{ current: 'probe-wrong-password', password: 'probe-changed-1' }, { password: 'probe-changed-1' }]) {
      const res = await call(change.router, 'POST', '/password', cookie(here), json)
      if (ok(res.status) || (await hashOf(u.id)) !== before) {
        flag(change, `POST ${change.shown} changed the password without the right current password (sent ${JSON.stringify(json)})`, "require { current } and check it with passwordOk(current, row.passwordHash) from ./_signin before saving; answer 400 when it is wrong")
        break
      }
    }
    if ((await hashOf(u.id)) === before) {
      const res = await call(change.router, 'POST', '/password', cookie(here), { current: PW, password: 'probe-changed-1' })
      if (!ok(res.status) || (await hashOf(u.id)) === before) skipped(`POST ${change.shown}`, `it did not change the password with the right current one (answered ${res.status} ${res.text.slice(0, 100)})`)
      else {
        checked.push('password')
        if ((await sessionIds(u.id)).includes(stored(elsewhere))) flag(change, `POST ${change.shown} changed the password but left the person's other sessions signed in`, "sign out the other sessions: endSessions(user.id, getCookie(c, SESSION_COOKIE)) from ./_signin")
      }
    }
  }

  // ---- sessions: a row of the table (a copied database, a backup) must not work as a cookie ----
  const signInRoute = route('public', 'POST', '/login')
  const meRoute = route('public', 'GET', '/me')
  if (signInRoute && meRoute) {
    const u = await person()
    const before = new Set(await sessionIds(u.id))
    const signed = await call(signInRoute.router, 'POST', '/login', undefined, { email: u.email, password: PW })
    const fresh = (await sessionIds(u.id)).filter((s) => !before.has(s))
    if (!ok(signed.status) || !fresh.length) skipped(`sessions of POST ${signInRoute.shown}`, `a right password did not sign in (answered ${signed.status} ${signed.text.slice(0, 100)})`)
    else {
      checked.push('sessions')
      for (const s of fresh) {
        const me = await call(meRoute.router, 'GET', '/me', cookie(s))
        let who: unknown = null
        try {
          who = JSON.parse(me.text).user ?? null
        } catch {}
        if (who) {
          flag(signInRoute, `a session is stored as the cookie itself in table sessions: anyone who reads the database (a backup) can sign in as anyone signed in`, "store only its hash: insert { id: hashToken(id) } in startSession (app/api/auth.ts), look it up and delete it by hashToken(sid) in app/api/_guard.ts, auth.ts and endSessions; bunx crmrails upgrade does it where the files are as crmrails wrote them")
          break
        }
      }
    }
  }

  // ---- two-factor sign-in ----
  const start = route('staff', 'POST', '/two-factor/start')
  const turnOn = route('staff', 'POST', '/two-factor/on')
  const login = route('public', 'POST', '/login')
  if (start && turnOn && login) {
    const u = (await person())
    const c = cookie((await sessionFor(u.id)))
    const started = await call(start.router, 'POST', '/two-factor/start', c)
    let key: string | null = null
    try {
      key = JSON.parse(started.text).secret ?? null
    } catch {}
    const step = Math.floor(Date.now() / 30_000)
    const on = key ? await call(turnOn.router, 'POST', '/two-factor/on', c, { code: probeTotp(key, step) }) : null
    let recovery: string[] = []
    try {
      recovery = on ? (JSON.parse(on.text).recoveryCodes ?? []) : []
    } catch {}
    if (!key || !on || !ok(on.status)) skipped('two-factor sign-in', `POST ${start.shown} and ${turnOn.shown} did not turn it on (answered ${started.status}${on ? `, ${on.status} ${on.text.slice(0, 100)}` : ''})`)
    else {
      checked.push('two-factor')
      const signIn = (code?: string) => call(login.router, 'POST', '/login', undefined, { email: u.email, password: PW, ...(code === undefined ? {} : { code }) })
      /** Calls `fn`; true when it created a session for u. */
      const signsIn = async (fn: () => Promise<unknown>) => {
        const before = (await sessionIds(u.id)).length
        await fn()
        return (await sessionIds(u.id)).length > before
      }
      if (await signsIn(() => signIn())) flag(login, `POST ${login.shown} signed in an account with two-factor sign-in on without a code`, 'when user.totpOn, answer { needsCode: true } without a session unless secondFactorOk(user, code) from ./_signin')
      const right = new Set([-1, 0, 1, 2].map((d) => probeTotp(key!, step + d)))
      const wrong = ['000000', '111111', '222222'].find((x) => !right.has(x))!
      if (await signsIn(() => signIn(wrong))) flag(login, `POST ${login.shown} signed in an account with two-factor sign-in on with a wrong code`, 'check the code with secondFactorOk(user, code) from ./_signin')
      const next = probeTotp(key, step + 2)
      const firstUse = await withClock(60_000, () => signsIn(() => signIn(next)))
      if (firstUse) {
        if (await withClock(60_000, () => signsIn(() => signIn(next)))) flag(login, `the same two-factor code signed in twice (POST ${login.shown})`, 'remember the time step of the last code used (totpLastStep) and refuse codes at or before it: secondFactorOk from ./_signin')
      } else skipped(`two-factor codes on POST ${login.shown}`, 'a right code did not sign in')
      if (recovery[0]) {
        if (await signsIn(() => signIn(recovery[0]))) {
          if (await signsIn(() => signIn(recovery[0]))) flag(login, `a recovery code signed in twice (POST ${login.shown})`, 'remove a recovery code once it is used: secondFactorOk from ./_signin')
        } else skipped(`recovery codes on POST ${login.shown}`, 'a fresh recovery code did not sign in')
      }
    }
  }
  if (checked.length) stats.signin = checked
}

/**
 * Every migration must also apply to a database that has data. SQLite accepts ADD COLUMN ... NOT NULL
 * without a default on an empty table but refuses it when the table has rows, and a drizzle table rebuild
 * that makes a column NOT NULL fails on rows where it is NULL. For each migration k: apply 0..k-1 to a fresh
 * in-memory database, insert one row per table (only required columns get a value), then apply k.
 */
function migrationsOnData() {
  const dir = join(root, 'drizzle')
  const journalPath = join(dir, 'meta', '_journal.json')
  if (!existsSync(journalPath)) return
  const entries = (JSON.parse(readFileSync(journalPath, 'utf8')).entries ?? []) as { tag: string }[]
  const statements = entries.map((e) => {
    const path = join(dir, `${e.tag}.sql`)
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
      .split('--> statement-breakpoint')
      .filter((s) => s.split('\n').some((l) => l.trim() && !l.trim().startsWith('--')))
  })
  // Like drizzle's migrator: one transaction per migration, foreign keys on.
  const apply = (d: Database, list: string[]) => {
    d.run('BEGIN')
    try {
      for (const s of list) d.run(s)
      d.run('COMMIT')
    } catch (e) {
      d.run('ROLLBACK')
      throw e
    }
  }
  type Col = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }
  type Fk = { table: string; from: string; to: string | null }
  const fillRows = (d: Database) => {
    const names = (d.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'").all() as { name: string }[]).map((r) => r.name)
    const info = new Map(names.map((t) => [t, { cols: d.query(`PRAGMA table_info("${t}")`).all() as Col[], fks: d.query(`PRAGMA foreign_key_list("${t}")`).all() as Fk[] }]))
    const done = new Map<string, Record<string, unknown> | null>()
    const insert = (t: string, stack: Set<string>): Record<string, unknown> | null => {
      if (done.has(t)) return done.get(t)!
      if (stack.has(t)) return null
      stack.add(t)
      let row: Record<string, unknown> | null = null
      try {
        const { cols, fks } = info.get(t)!
        const keys: string[] = []
        const values: (string | number | Uint8Array)[] = []
        for (const c of cols) {
          if (!c.notnull || c.dflt_value !== null) continue
          if (c.pk && /^INTEGER$/i.test(c.type)) continue
          const fk = fks.find((f) => f.from === c.name)
          let v: string | number | Uint8Array
          if (fk && fk.table !== t && info.has(fk.table)) {
            const parent = insert(fk.table, stack)
            if (!parent) throw new Error('no parent row')
            const to = fk.to ?? info.get(fk.table)!.cols.find((x) => x.pk)?.name ?? 'id'
            v = parent[to] as string | number
          } else v = /INT/i.test(c.type) ? 1 : /REAL|FLOA|DOUB|NUM/i.test(c.type) ? 1 : /BLOB/i.test(c.type) ? new Uint8Array([0]) : 'x'
          keys.push(c.name)
          values.push(v)
        }
        const sql = keys.length ? `INSERT INTO "${t}" (${keys.map((k) => `"${k}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})` : `INSERT INTO "${t}" DEFAULT VALUES`
        const r = d.query(sql).run(...values)
        row = d.query(`SELECT * FROM "${t}" WHERE rowid = ?`).get(r.lastInsertRowid) as Record<string, unknown> | null
      } catch {
        row = null
      }
      stack.delete(t)
      done.set(t, row)
      return row
    }
    for (const t of names) insert(t, new Set())
  }
  for (let k = 1; k < entries.length; k++) {
    if (!statements[k]) continue
    const d = new Database(':memory:')
    try {
      d.run('PRAGMA foreign_keys = ON')
      try {
        for (let j = 0; j < k; j++) if (statements[j]) apply(d, statements[j]!)
      } catch {
        continue // an earlier migration fails on its own; that one is reported in its turn
      }
      fillRows(d)
      try {
        apply(d, statements[k]!)
      } catch (e) {
        errors.push({
          check: 'migrations',
          file: `drizzle/${entries[k].tag}.sql`,
          line: 1,
          message: `fails on a database that already has rows: ${String((e as Error)?.message ?? e).split('\n')[0]}`,
          fix: 'make the new or changed column optional or give it a default in app/db, then bunx crmrails db --redo',
        })
      }
    } finally {
      d.close()
    }
  }
}

/** The SQL statements of every migration in drizzle/, in journal order (null: the file is missing). */
function migrationStatements() {
  const dir = join(root, 'drizzle')
  const journalPath = join(dir, 'meta', '_journal.json')
  if (!existsSync(journalPath)) return null
  const entries = (JSON.parse(readFileSync(journalPath, 'utf8')).entries ?? []) as { tag: string }[]
  const statements = entries.map((e) => {
    const path = join(dir, `${e.tag}.sql`)
    if (!existsSync(path)) return null
    return readFileSync(path, 'utf8')
      .split('--> statement-breakpoint')
      .filter((s) => s.split('\n').some((l) => l.trim() && !l.trim().startsWith('--')))
  })
  return { entries, statements }
}

/**
 * migrationsOnData on Postgres (PGlite, the app's own in-memory database, before its migrations run): one transaction,
 * rolled back at the end. Migrations are applied one after another; before each one (from the second), a savepoint,
 * a row in every table (only required columns get a value), the migration, and back to the savepoint.
 */
async function migrationsOnDataPg(db: any, orm: any) {
  const found = migrationStatements()
  if (!found) return
  const { entries, statements } = found
  const exec = async (tx: any, text: string) => ((await tx.execute(orm.sql.raw(text))).rows ?? []) as Record<string, any>[]
  const quote = (v: string) => `'${v.replace(/'/g, "''")}'`
  const literal = (type: string) =>
    /int|numeric|double|real|decimal/.test(type) ? '1' : type === 'boolean' ? 'false' : /timestamp/.test(type) ? 'now()' : type === 'date' ? 'current_date' : /json/.test(type) ? "'{}'" : type === 'bytea' ? "'\\x00'" : type === 'uuid' ? 'gen_random_uuid()' : "'x'"
  let savepoints = 0
  const fillRows = async (tx: any) => {
    const names = (await exec(tx, "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'")).map((r) => String(r.name))
    const info = new Map<string, { cols: Record<string, any>[]; fks: Record<string, any>[] }>()
    for (const t of names) {
      const cols = await exec(tx, `SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt, is_identity AS identity FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${quote(t)} ORDER BY ordinal_position`)
      const fks = await exec(
        tx,
        `SELECT kcu.column_name AS "from", ccu.table_name AS "table", ccu.column_name AS "to" FROM information_schema.table_constraints tc JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public' AND tc.table_name = ${quote(t)}`,
      )
      info.set(t, { cols, fks })
    }
    const done = new Map<string, Record<string, unknown> | null>()
    const insert = async (t: string, stack: Set<string>): Promise<Record<string, unknown> | null> => {
      if (done.has(t)) return done.get(t)!
      if (stack.has(t)) return null
      stack.add(t)
      let row: Record<string, unknown> | null = null
      const sp = `crmrails_row_${++savepoints}`
      await exec(tx, `SAVEPOINT ${sp}`)
      try {
        const { cols, fks } = info.get(t)!
        const keys: string[] = []
        const values: string[] = []
        for (const c of cols) {
          if (c.nullable !== 'NO' || c.dflt !== null || c.identity === 'YES') continue
          const fk = fks.find((f) => f.from === c.name)
          let v: string
          if (fk && fk.table !== t && info.has(fk.table)) {
            const parent = await insert(fk.table, stack)
            if (!parent) throw new Error('no parent row')
            const pv = parent[fk.to]
            v = typeof pv === 'number' ? String(pv) : quote(String(pv))
          } else v = literal(String(c.type))
          keys.push(`"${c.name}"`)
          values.push(v)
        }
        const text = keys.length ? `INSERT INTO "${t}" (${keys.join(', ')}) VALUES (${values.join(', ')}) RETURNING *` : `INSERT INTO "${t}" DEFAULT VALUES RETURNING *`
        row = (await exec(tx, text))[0] ?? null
        await exec(tx, `RELEASE SAVEPOINT ${sp}`)
      } catch {
        await exec(tx, `ROLLBACK TO SAVEPOINT ${sp}`)
        row = null
      }
      stack.delete(t)
      done.set(t, row)
      return row
    }
    for (const t of names) await insert(t, new Set())
  }
  class Rollback extends Error {}
  try {
    await db.transaction(async (tx: any) => {
      for (let k = 0; k < entries.length; k++) {
        const list = statements[k]
        if (!list) continue
        if (k > 0) {
          await exec(tx, `SAVEPOINT crmrails_data_${k}`)
          await fillRows(tx)
          try {
            for (const s of list) await exec(tx, s)
          } catch (e) {
            errors.push({
              check: 'migrations',
              file: `drizzle/${entries[k].tag}.sql`,
              line: 1,
              message: `fails on a database that already has rows: ${String((e as { cause?: Error })?.cause?.message ?? (e as Error)?.message ?? e).split('\n')[0]}`,
              fix: 'make the new or changed column optional or give it a default in app/db, then bunx crmrails db --redo',
            })
          }
          await exec(tx, `ROLLBACK TO SAVEPOINT crmrails_data_${k}`)
        }
        // On the empty database; a migration that fails here is reported when the app's migrations run.
        for (const s of list) await exec(tx, s)
      }
      throw new Rollback()
    })
  } catch (e) {
    if (!(e instanceof Rollback) && !String((e as Error)?.message).includes('Failed query')) throw e
  }
}

try {
  if (!pg) migrationsOnData()
} catch (e) {
  warnings.push({ check: 'migrations', message: `could not replay migrations on data: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
}

try {
  if (!existsSync(join(root, 'app', 'db', 'client.ts'))) throw new Error('app/db/client.ts is missing')
  await main()
} catch (e) {
  errors.push({ check: 'probe', message: `the probe could not run: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the reported type errors first; if this stays, run "bun server.ts" to see the error' })
}
if (plantedDir) rmSync(plantedDir, { recursive: true, force: true })
for (const url of blockedCalls) warnings.push({ check: 'probe', message: `a route tried to call ${url} during the check; the call was blocked`, fix: 'skip outside calls when NODE_ENV is test (see sendMail in app/api/_mail.ts)' })
console.log("\n@@crmrails-probe@@" + JSON.stringify({ errors, warnings, stats }))
process.exit(0)
