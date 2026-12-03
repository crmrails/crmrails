// crmrails route probe. Run by `crmrails check` as: bun <crmrails>/src/probe/probe.ts <app root>
// with cwd = app root and DATABASE_PATH=':memory:'. Loads the app's routers and calls them for real:
//   access    — every route of a protected file answers 401/403 without a session (and with the wrong kind of session);
//   ownership — rows owned by manager A never reach manager B (GET), and B cannot PATCH/DELETE them;
//   portal    — rows of portal account A never reach portal account B;
//   public    — public GET routes (app/api files marked crmrails:public, and app/site/*.ts) never return to a visitor a row of
//               an owned table, nor of a shared (staff-only) table unless app/db marks it `// crmrails:public-read: <table>`;
//               they are called bare and with ?date=<today>&<link>Id=<seeded row> for every link column;
//   empty edits — a PATCH/PUT with the body {} on manager A's own row answers 4xx, never a server error;
//   migrations-on-data — each migration also applies to a database that already has a row in every table.
// Prints one JSON object: { errors, warnings, stats }. Nothing here is copied into the app.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'

type Issue = { check: string; file?: string; line?: number; message: string; fix?: string }
type Route = { method: string; path: string }
type Router = { routes: Route[]; request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> | Response }
type Kind = 'staff' | 'public' | 'portal'

const root = process.argv[2] ?? process.cwd()
process.env.DATABASE_PATH = ':memory:'
const errors: Issue[] = []
const warnings: Issue[] = []
const stats = { files: 0, routes: 0, seeded: [] as string[], shared: [] as string[] }
const ENV = { ip: 'crmrails-probe' }
// Handlers really run during the probe; nothing may reach the network (payment, mail and other outside services).
const blockedCalls = new Set<string>()
globalThis.fetch = ((input: unknown) => {
  blockedCalls.add(String(input instanceof Request ? input.url : input).slice(0, 120))
  return Promise.reject(new Error('crmrails check: network calls are blocked during the probe'))
}) as unknown as typeof fetch
const CANARY = 'crmrails-canary'
const NEUTRAL = 'crmrails-probe'
// Rows of shared tables: every signed-in user may see them, a visitor may not (unless the table is marked public-read).
const STAFF_ONLY = 'crmrails-staffonly'

/** Tables visitors may read: `// crmrails:public-read: products, product_images` anywhere in app/db/*.ts (SQL or export names). */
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

/** Comment lines at the top of the file: that is where crmrails:public / crmrails:portal must be. */
export function headerKind(text: string): Kind {
  const head: string[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!t.startsWith('//')) break
    head.push(t)
  }
  const h = head.join('\n')
  if (/\/\/\s*crmrails:public\b/.test(h)) return 'public'
  if (/\/\/\s*crmrails:portal\b/.test(h)) return 'portal'
  return 'staff'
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

const isRouter = (v: unknown): v is Router =>
  !!v && typeof (v as Router).request === 'function' && Array.isArray((v as Router).routes) && typeof (v as { fetch?: unknown }).fetch === 'function'

async function main() {
  const client = await import(join(root, 'app', 'db', 'client.ts'))
  client.runMigrations()
  const db = client.db
  const schema = await import(join(root, 'app', 'db', 'schema.ts'))
  const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
  const sqliteCore = await import(Bun.resolveSync('drizzle-orm/sqlite-core', root + '/'))

  // ---- load routers ------------------------------------------------------------------
  const apiDir = join(root, 'app', 'api')
  const indexText = existsSync(join(apiDir, 'index.ts')) ? readFileSync(join(apiDir, 'index.ts'), 'utf8') : ''
  const mountOf = (exportName: string) => indexText.match(new RegExp(`\\.route\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*,\\s*${exportName}\\s*\\)`))?.[1] ?? ''
  const files: { file: string; text: string; kind: Kind; routers: Router[]; mount: Map<Router, string> }[] = []
  for (const name of readdirSync(apiDir).sort()) {
    if (!name.endsWith('.ts') || name === 'index.ts' || name.startsWith('_') || name.endsWith('.test.ts')) continue
    const file = `app/api/${name}`
    const text = readFileSync(join(apiDir, name), 'utf8')
    try {
      const mod = await import(join(apiDir, name))
      const entries = Object.entries(mod).filter(([, v]) => isRouter(v)) as [string, Router][]
      files.push({ file, text, kind: headerKind(text), routers: entries.map(([, v]) => v), mount: new Map(entries.map(([k, v]) => [v, mountOf(k)])) })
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

  const call = async (router: Router, method: string, path: string, cookie?: string, json?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (cookie) headers.cookie = cookie
    try {
      const res = await router.request(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(json ?? {}) }, ENV)
      return { status: res.status, text: await res.text() }
    } catch (e) {
      return { status: 500, text: String(e) }
    }
  }

  // ---- sessions: two managers, and two portal accounts when the portal pack is installed ----
  const tables = Object.entries(schema).filter(([, v]) => orm.is(v, sqliteCore.SQLiteTable)) as [string, any][]
  const tableByName = new Map(tables.map(([, t]) => [orm.getTableName(t), t]))
  const users = schema.users
  const sessions = schema.sessions
  let guard: { SESSION_COOKIE?: string } = {}
  try {
    guard = await import(join(apiDir, '_guard.ts'))
  } catch {}
  const sid = guard.SESSION_COOKIE ?? 'sid'
  const later = new Date(Date.now() + 3600_000)
  const manager = (n: string) => {
    const u = db.insert(users).values({ email: `probe-${n}@crmrails.invalid`, name: `Probe ${n}`, passwordHash: 'x', role: 'manager' }).returning().get()
    const id = crypto.randomUUID()
    db.insert(sessions).values({ id, userId: u.id, expiresAt: later }).run()
    return { id: u.id as number, cookie: `${sid}=${id}` }
  }
  const A = manager('a')
  const B = manager('b')

  // ---- canary rows -------------------------------------------------------------------
  // Only rows that someone owns carry the canary text: tables with ownerId (staff) or with contactId and
  // no createdBy (a customer's rows). Parents created only to satisfy a foreign key (shared tables, lookups)
  // get neutral text, so a shared list that shows them is not a leak.
  const seeded = new Map<any, Record<string, unknown>>()
  const canaryRows: Record<string, unknown>[] = []
  const inProgress = new Set<any>()
  const skipTable = (t: any) => [users, sessions].includes(t) || orm.getTableName(t).startsWith('portal_')
  const publicRead = publicReadTables(join(root, 'app', 'db'))
  const isPublicRead = (t: any) => publicRead.has(orm.getTableName(t)) || tables.some(([exp, tt]) => tt === t && publicRead.has(exp))
  const isOwnedTable = (t: any) => {
    const cols = orm.getTableColumns(t) as Record<string, unknown>
    return 'ownerId' in cols || ('contactId' in cols && !('createdBy' in cols))
  }

  function seed(table: any, overrides: Record<string, unknown> = {}, { canary = isOwnedTable(table) }: { canary?: boolean } = {}): Record<string, unknown> {
    if (seeded.has(table) && !Object.keys(overrides).length) return seeded.get(table)!
    if (inProgress.has(table)) throw new Error(`circular reference through ${orm.getTableName(table)}`)
    inProgress.add(table)
    try {
      const name = orm.getTableName(table)
      const mark = `${canary ? CANARY : isPublicRead(table) ? NEUTRAL : STAFF_ONLY}-${name}`
      const cols = orm.getTableColumns(table) as Record<string, any>
      const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
      const fkFor = new Map<string, { parent: any; column: any }>()
      for (const fk of sqliteCore.getTableConfig(table).foreignKeys) {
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
        const fk = fkFor.get(key)
        if (fk) {
          if (fk.parent === users) row[key] = A.id
          else if (fk.parent === table) continue
          else {
            try {
              const parent = seed(fk.parent)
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
        switch (col.dataType) {
          case 'string':
            row[key] = col.isUnique ? `${mark}-${crypto.randomUUID().slice(0, 8)}` : mark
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
            row[key] = { probe: mark }
            break
          case 'buffer':
            if (col.notNull) row[key] = Buffer.from(mark)
            break
          default:
            if (col.notNull && !col.hasDefault) row[key] = mark
        }
      }
      const inserted = db.insert(table).values(row).returning().get()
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

  const owned = tables.filter(([, t]) => 'ownerId' in orm.getTableColumns(t) && !skipTable(t))
  for (const [, t] of owned) {
    try {
      seed(t)
    } catch (e) {
      warnings.push({ check: 'ownership', message: `could not seed ${orm.getTableName(t)}; leak probe skipped (${String((e as Error)?.message ?? e).split('\n')[0]})` })
    }
  }

  // Shared tables (no owner) get a staff-only row too, so a public route that hands them to visitors is caught.
  const sharedSeeded: string[] = []
  for (const [, t] of tables) {
    if (skipTable(t) || seeded.has(t) || isOwnedTable(t) || isPublicRead(t)) continue
    try {
      seed(t)
      sharedSeeded.push(orm.getTableName(t))
      stats.shared.push(orm.getTableName(t))
    } catch (e) {
      warnings.push({ check: 'public', message: `could not seed ${orm.getTableName(t)}; public leak probe skipped for it (${String((e as Error)?.message ?? e).split('\n')[0]})` })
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
      const contactA = seeded.get(contactsTable) ?? seed(contactsTable)
      const contactB = db.insert(contactsTable).values({ name: 'Probe portal B', ownerId: B.id }).returning().get()
      const account = (contactId: unknown, n: string) => {
        const acc = db.insert(schema.portalAccounts).values({ contactId, email: `portal-${n}@crmrails.invalid`, passwordHash: 'x' }).returning().get()
        const id = crypto.randomUUID()
        db.insert(schema.portalSessions).values({ id, accountId: acc.id, expiresAt: later }).run()
        return `${psid}=${id}`
      }
      portal = { A: account(contactA.id, 'a'), B: account(contactB.id, 'b') }
      // Rows that point at contact A (via contactId) are portal account A's data.
      for (const [, t] of tables) {
        if (skipTable(t) || seeded.has(t) || !isOwnedTable(t) || !('contactId' in orm.getTableColumns(t))) continue
        try {
          seed(t)
        } catch (e) {
          warnings.push({ check: 'portal', message: `could not seed ${orm.getTableName(t)}; portal leak probe skipped (${String((e as Error)?.message ?? e).split('\n')[0]})` })
        }
      }
    } catch (e) {
      warnings.push({ check: 'portal', message: `could not create portal probe accounts: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
    }
  }

  const canaryIds = [...new Set(canaryRows.map((r) => String(r.id)).filter((v) => v !== 'undefined'))]
  // The planted rows as they are in the database now: a PATCH or DELETE that answers 2xx is a leak only if one of them
  // changed (ids repeat across tables, and a shared table that every manager may edit can have a row with the same id).
  const canaryTables = [...seeded.entries()].filter(([t, r]) => canaryRows.includes(r) && 'id' in orm.getTableColumns(t))
  const canaryState = () => JSON.stringify(canaryTables.map(([t, r]) => db.select().from(t).where(orm.eq(t.id, r.id)).get() ?? null))
  // Public GET routes are also called with ?date=<today>&<link>Id=<seeded row> for every link column (masterId=…),
  // so a route that reads rows only when asked (the free slots of one master on one day) is probed with the planted rows.
  const asked = new URLSearchParams({ date: new Date().toISOString().slice(0, 10) })
  for (const [, t] of tables) {
    const cols = Object.entries(orm.getTableColumns(t) as Record<string, unknown>)
    for (const fk of sqliteCore.getTableConfig(t).foreignKeys) {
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
        errors.push({ check: 'access', file: f.file, line, message: `${r.method} ${r.shown} answers ${anon.status} without sign-in`, fix: f.kind === 'portal' ? fixPortalAccess : fixAccess })
        continue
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
  /** A fix that names only columns that exist. */
  const leakFix = (kind: Kind, exp: string | undefined) => {
    const cols = exp ? (orm.getTableColumns(schema[exp]) as Record<string, unknown>) : {}
    if (exp && kind === 'portal' && 'contactId' in cols) return `filter the query (or join) that reads ${exp} with mine(c.get('account'), ${exp}.contactId) from ./_portal`
    if (exp && kind === 'staff' && 'ownerId' in cols) return `add visibleTo(c.get("user"), ${exp}.ownerId) to the query (or join) that reads ${exp}`
    if (exp && kind === 'staff' && 'contactId' in cols && contactsExport) return `join ${contactsExport} and add visibleTo(c.get("user"), ${contactsExport}.ownerId) to the query that reads ${exp}`
    return kind === 'portal'
      ? "filter every query of this file with mine(c.get('account'), <table>.contactId) from ./_portal, on the customer's table it reads"
      : 'filter every query of this file with visibleTo(c.get("user"), <table>.ownerId) on the owned table it reads (or on the owned parent it joins)'
  }
  const who = (kind: Kind) => (kind === 'portal' ? 'another customer' : 'another manager')
  const sharedIds = sharedSeeded.map((n) => String(seeded.get(tableByName.get(n))?.id)).filter((v) => v !== 'undefined')
  const staffOnlyLeak = (text: string) => {
    const m = text.match(new RegExp(`${STAFF_ONLY}-(\\w+)`))
    return m ? m[1] : null
  }
  if (canaryRows.length || sharedSeeded.length) {
    for (const phase of ['GET', 'PATCH', 'PUT', 'DELETE']) {
      for (const f of files) {
        const cookie = viewer(f.kind)
        if (f.kind === 'public' ? phase !== 'GET' : !cookie) continue
        for (const r of routesOf(f)) {
          if (r.method !== phase) continue
          const hasParams = r.path.includes(':')
          if (phase !== 'GET' && !hasParams) continue
          const ids = f.kind === 'public' ? [...new Set([...canaryIds, ...sharedIds])] : canaryIds
          const paths = hasParams ? ids.map((id) => fill(r.path, id)) : [fill(r.path, 'x'), ...(f.kind === 'public' ? [`${fill(r.path, 'x')}?${asked}`] : [])]
          const line = lineOfRoute(f.text, r.method, r.path)
          for (const path of paths) {
            if (phase === 'GET') {
              const res = await call(r.router, 'GET', path, cookie)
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
              if (res.status < 300 && leaked(res.text)) {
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
                const before = canaryState()
                const res = await call(r.router, phase, path, cookie, json)
                if (res.status >= 200 && res.status < 300 && (canaryState() !== before || leaked(res.text))) hit = res.status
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

try {
  migrationsOnData()
} catch (e) {
  warnings.push({ check: 'migrations', message: `could not replay migrations on data: ${String((e as Error)?.message ?? e).split('\n')[0]}` })
}

try {
  if (!existsSync(join(root, 'app', 'db', 'client.ts'))) throw new Error('app/db/client.ts is missing')
  await main()
} catch (e) {
  errors.push({ check: 'probe', message: `the probe could not run: ${String((e as Error)?.message ?? e).split('\n')[0]}`, fix: 'fix the reported type errors first; if this stays, run "bun server.ts" to see the error' })
}
for (const url of blockedCalls) warnings.push({ check: 'probe', message: `a route tried to call ${url} during the check; the call was blocked`, fix: 'skip outside calls when NODE_ENV is test (see sendMail in app/api/_mail.ts)' })
console.log("\n@@crmrails-probe@@" + JSON.stringify({ errors, warnings, stats }))
process.exit(0)
