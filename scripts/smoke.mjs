#!/usr/bin/env node
// End-to-end smoke test: create apps from this checkout (empty, built by generators, the crm example), check them, run them over HTTP.
// Usage: node scripts/smoke.mjs   (needs bun on PATH)
//        node scripts/smoke.mjs --jobs [N]   (or SMOKE_JOBS=N): the sections in N worker processes, each with its own temp
// folder, port range, Postgres cluster; N defaults to min(4, cpus - 2). Output: one block per section, then the same last
// line as a sequential run. SMOKE_TIMES=1 prints each section's seconds to stderr (the table SECTION_SECONDS below).
// SMOKE_ONLY=main|entity|crm|frozen|ship|docker|s3|fly|provider|i18n|import|try|totals|booking|tenants|accounts|files|jobs|combined|reports|reports-access|signin|leads|unique-tests|creator-edit|date-filters|library|garden|certificates|classes|payments|invoices|notifications|problems|move|theme|rights|leaks|langs|visual|changes|everyday|firstlook|stripe-live runs one section (main + entity share one app, so entity implies main).
// stripe-live runs only with STRIPE_SECRET_KEY set to a Stripe test-mode key (sk_test_…): an app's payments against Stripe's
// own test mode (real Checkout Sessions and a PaymentIntent paid with pm_card_visa); without it the section says why and passes.
// SMOKE_DB=postgres: every app is made with --db postgres and the sections in PG_SECTIONS run. crmrails check, try and the
// apps' tests use PGlite as always; the app servers the smoke test starts use a real Postgres (a throwaway cluster made with
// initdb in the work folder: the Postgres binaries must be installed, e.g. brew install postgresql@17).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync, realpathSync } from 'node:fs'
import { createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { availableParallelism, networkInterfaces, tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { crc32, deflateRawSync } from 'node:zlib'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'bin', 'crmrails.mjs')
const ONLY = process.env.SMOKE_ONLY ?? ''
const PG = process.env.SMOKE_DB === 'postgres'
// Sections that run in SMOKE_DB=postgres mode: all but frozen (frozen packs are SQLite-only; main checks they are refused).
const PG_SECTIONS = ['main', 'entity', 'crm', 'try', 'totals', 'booking', 'tenants', 'accounts', 'import', 'reports', 'reports-access', 'classes', 'payments', 'invoices', 'notifications', 'problems', 'files', 'jobs', 'leads', 'signin', 'date-filters', 'library', 'garden', 'certificates', 'unique-tests', 'creator-edit', 'combined', 'ship', 'docker', 's3', 'fly', 'provider', 'move', 'i18n', 'theme', 'rights', 'leaks', 'langs', 'visual', 'changes', 'everyday', 'firstlook', 'stripe-live']
// Every section in the order a sequential run takes them.
const SECTIONS = ['main', 'entity', 'crm', 'frozen', 'ship', 'docker', 's3', 'fly', 'provider', 'i18n', 'import', 'try', 'totals', 'booking', 'tenants', 'accounts', 'files', 'jobs', 'combined', 'reports', 'reports-access', 'signin', 'leads', 'unique-tests', 'creator-edit', 'date-filters', 'library', 'garden', 'certificates', 'classes', 'payments', 'invoices', 'notifications', 'problems', 'move', 'theme', 'rights', 'leaks', 'langs', 'visual', 'changes', 'everyday', 'firstlook', 'stripe-live']
// Set by --jobs for its worker processes: the comma-separated sections this worker runs (SMOKE_ONLY is applied by the coordinator).
const WORKER = process.env.SMOKE_WORKER_SECTIONS
const runs = (section) => (!PG || PG_SECTIONS.includes(section)) && (WORKER !== undefined ? WORKER.split(',').includes(section) : !ONLY || ONLY === section || (section === 'main' && ONLY === 'entity'))
/**
 * Typical seconds of each section alone on an idle machine, [SQLite, SMOKE_DB=postgres] (measured with SMOKE_TIMES=1 on a
 * sequential run on a 12-core Mac, 2026-12-05; frozen does not run on Postgres). Only the balance of the workers depends
 * on them; a missing section counts 30 s.
 */
const SECTION_SECONDS = {
  main: [43, 85],
  entity: [37, 92],
  crm: [20, 48],
  frozen: [22, null],
  ship: [30, 48],
  docker: [20, 32],
  s3: [13, 16],
  fly: [24, 38],
  provider: [7, 7],
  i18n: [10, 18],
  import: [38, 56],
  try: [12, 22],
  totals: [15, 28],
  booking: [35, 61],
  tenants: [53, 91],
  accounts: [45, 80],
  files: [13, 22],
  jobs: [15, 28],
  combined: [13, 24],
  reports: [21, 40],
  'reports-access': [7, 11],
  signin: [24, 48],
  leads: [17, 34],
  'unique-tests': [6, 8],
  'creator-edit': [12, 22],
  'date-filters': [10, 18],
  library: [13, 27],
  garden: [11, 20],
  certificates: [6, 8],
  classes: [20, 38],
  payments: [31, 61],
  invoices: [30, 90],
  notifications: [25, 47],
  problems: [60, 100],
  move: [12, 9],
  theme: [13, 22],
  rights: [121, 378],
  leaks: [93, 275],
  langs: [22, 34],
  visual: [65, 68],
  changes: [60, 90],
  everyday: [45, 70],
  firstlook: [70, 100],
  'stripe-live': [20, 25],
}

/**
 * Sections that run after the parallel phase, on their own. Each worker has its own folders, ports, Postgres cluster and
 * databases, so this is for sections that are not safe next to others. None is today: every section, docker included
 * (its image tag and container name are its own), passed next to the others on SQLite and on Postgres.
 */
const RUN_ALONE = []
const JOBS = WORKER === undefined ? jobsWanted() : 0
// stripe-live (opt-in) reads a Stripe test key; no other section's app gets it in its environment.
const STRIPE_LIVE_KEY = process.env.STRIPE_SECRET_KEY ?? ''
if (JOBS) process.exit(await coordinate(JOBS))
delete process.env.STRIPE_SECRET_KEY
const work = mkdtempSync(join(tmpdir(), 'crmrails-smoke-'))
// crmrails try builds the Dockerfile when Docker runs; only the docker section does (each app would build an image).
process.env.CRMRAILS_DOCKER = 'off'
const app = join(work, 'app')
// A --jobs worker owns CRMRAILS_PORTS=lo-hi: the smoke hands out the lower half in turn (PORT is the first), crmrails try and
// the fake flyctl pick from the upper half, so no two workers take the same port and the smoke's own ports never meet those of try.
const PORTS = /^(\d+)-(\d+)$/.exec(process.env.CRMRAILS_PORTS ?? '')
let nextPort = PORTS ? Number(PORTS[1]) : 0
const PORT = PORTS ? nextPort++ : 3900 + Math.floor(Math.random() * 90)
let failures = 0
let server

const ok = (cond, what) => {
  console.log(`${cond ? '✓' : '✗'} ${what}`)
  if (!cond) failures++
}
const cli = (...args) => spawnSync('node', [CLI, ...args], { cwd: app, encoding: 'utf8' })

/**
 * fetch, once more on a dropped connection: after a deploy restarts the server, the next request can
 * reuse a kept-alive socket of the old process and get ECONNRESET.
 */
async function fetchAgain(url, init) {
  try {
    return await fetch(url, init)
  } catch {
    await new Promise((r) => setTimeout(r, 200))
    return fetch(url, init)
  }
}

function session(port = PORT) {
  let cookie = ''
  const send = async (method, path, json, extra = {}) => {
    // A FormData is a file upload (multipart); anything else goes as JSON.
    const form = json instanceof FormData
    const res = await fetchAgain(`http://localhost:${port}/api${path}`, {
      method,
      headers: form ? { cookie, ...extra } : { 'content-type': 'application/json', cookie, ...extra },
      body: json === undefined ? undefined : form ? json : JSON.stringify(json),
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const text = await res.text()
    let body = text
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: res.status, body, headers: res.headers }
  }
  send.cookie = () => cookie
  return send
}

/**
 * An admin invites a person and the person sets `password` from the one-time link (the invite answer carries it).
 * Answers { status, body }: 200 when both steps worked, else the failing step's status; body is the invite's answer.
 */
async function addPerson(admin, { email, name, role = 'manager', password = 'secret123', port = PORT, ...extra }) {
  const invited = await admin('POST', '/users/invites', { email, name, role, ...extra })
  const token = String(invited.body?.link ?? '').split('/').pop()
  if (invited.status !== 200 || !token) return { status: invited.status === 200 ? 0 : invited.status, body: invited.body }
  const accepted = await session(port)('POST', '/auth/accept-invite', { token, password })
  return { status: accepted.status, body: invited.body }
}

async function startServer(env = {}, { cwd = app, port = PORT } = {}) {
  // The sections count days in UTC; create writes this computer's zone as APP_TZ in .env, which an env setting overrides.
  server = spawn('bun', ['server.ts'], { cwd, env: { ...process.env, PORT: String(port), APP_TZ: 'UTC', ...env }, stdio: 'pipe' })
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/api/health`)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server did not start')
}

async function stopServer() {
  if (!server) return
  const s = server
  server = null
  const done = new Promise((r) => s.once('exit', r))
  s.kill()
  await done
}

/** A TCP port nobody listens on (in a --jobs worker: the next free one of the lower half of its range). */
function freePort() {
  if (PORTS) {
    const lo = Number(PORTS[1])
    const mid = Math.ceil((lo + Number(PORTS[2])) / 2)
    return new Promise((resolve, reject) => {
      const attempt = (left) => {
        if (nextPort >= mid) nextPort = lo + 1
        const want = nextPort++
        const srv = createServer()
        srv.once('error', () => (left > 0 ? attempt(left - 1) : reject(new Error(`no free port in CRMRAILS_PORTS=${PORTS[0]}`))))
        srv.listen(want, '127.0.0.1', () => srv.close(() => resolve(want)))
      }
      attempt(mid - lo)
    })
  }
  return new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// ---- SMOKE_DB=postgres: a throwaway Postgres cluster; each app gets a database of its own in its .env ----
const PG_BIN = ['/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/bin', '/usr/lib/postgresql/17/bin', '/usr/lib/postgresql/16/bin', '/usr/local/bin', '/usr/bin'].find((d) => existsSync(join(d, 'initdb')) && existsSync(join(d, 'pg_ctl')))
let pgPort = 0
const pgDatabases = new Map()
async function startPostgres() {
  if (!PG_BIN) throw new Error('SMOKE_DB=postgres needs the Postgres binaries (initdb, pg_ctl): brew install postgresql@17 or apt install postgresql')
  pgPort = await freePort()
  const data = join(work, '.pg')
  const init = spawnSync(join(PG_BIN, 'initdb'), ['-D', data, '-U', 'smoke', '--auth=trust', '-E', 'UTF8', '--locale=C', '--no-sync'], { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
  if (init.status !== 0) throw new Error(`initdb: ${init.stderr}`)
  const start = spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', data, '-l', join(work, 'pg.log'), '-o', `-p ${pgPort} -k ${work} -c listen_addresses=127.0.0.1 -c max_connections=300 -c fsync=off`, '-w', 'start'], { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
  if (start.status !== 0) throw new Error(`pg_ctl start: ${start.stderr} ${readFileSync(join(work, 'pg.log'), 'utf8')}`)
  // pg_dump, pg_restore and psql for ship (the "server" of local: deploys) and deploy/backup.ts
  process.env.PATH = `${PG_BIN}:${process.env.PATH}`
  console.log(`postgres ${pgPort} (${PG_BIN})`)
}
function stopPostgres() {
  if (pgPort) spawnSync(join(PG_BIN, 'pg_ctl'), ['-D', join(work, '.pg'), '-m', 'immediate', 'stop'], { encoding: 'utf8' })
}
/** The database of the app in `dir` (made on first use), as a URL. */
function pgUrl(dir) {
  if (!pgDatabases.has(dir)) {
    const name = `app_${pgDatabases.size + 1}`
    const r = spawnSync(join(PG_BIN, 'createdb'), ['-h', '127.0.0.1', '-p', String(pgPort), '-U', 'smoke', name], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`createdb ${name}: ${r.stderr}`)
    pgDatabases.set(dir, `postgres://smoke@127.0.0.1:${pgPort}/${name}`)
  }
  return pgDatabases.get(dir)
}
/** crmrails create; with SMOKE_DB=postgres the app is made with --db postgres and its .env points at a database of its own. */
function createSync(args, opts) {
  const r = spawnSync('node', [CLI, 'create', ...args, ...(PG ? ['--db', 'postgres'] : [])], opts)
  if (PG && r.status === 0) {
    const dir = join(opts.cwd, args[0])
    const env = join(dir, '.env')
    writeFileSync(env, `${existsSync(env) ? readFileSync(env, 'utf8') : ''}DATABASE_URL=${pgUrl(dir)}\n`)
  }
  return r
}

/**
 * Run a query on a SQLite file with bun; returns the parsed JSON the script prints. With SMOKE_DB=postgres `file` is the
 * data.db of an app and the same script runs against the app's Postgres database through psql (db.query(sql).all()/.get(),
 * db.run(sql)); timestamps come back in seconds, as SQLite stores them.
 */
function sqlite(file, script) {
  if (PG) {
    const url = pgUrl(dirname(file))
    const shim = `const url = process.argv.at(-1); const psql = (sql) => { const r = Bun.spawnSync([${JSON.stringify(join(PG_BIN ?? '', 'psql'))}, url, '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]); if (r.exitCode !== 0) throw new Error(r.stderr.toString()); return r.stdout.toString() }; const rows = (sql) => { const out = JSON.parse(psql("select coalesce(json_agg(smoke_row), '[]') from (" + sql + ") smoke_row") || '[]'); const named = [...sql.matchAll(/\\bAS\\s+([A-Za-z_]\\w*)/gi)].map((m) => m[1]).filter((a) => a !== a.toLowerCase()); return out.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [named.find((a) => a.toLowerCase() === k) ?? k, typeof v === 'string' && /^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d+)?[+-]\\d\\d:\\d\\d$/.test(v) ? Math.floor(Date.parse(v) / 1000) : v]))) }; const db = { query: (sql) => ({ all: () => rows(sql), get: () => rows(sql)[0] ?? null }), run: (sql) => psql(sql) }; console.log(JSON.stringify((${script})(db)))`
    const r = spawnSync('bun', ['-e', shim, url], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`postgres query for ${file}: ${r.stderr}`)
    return JSON.parse(r.stdout.trim().split('\n').pop())
  }
  return sqliteFile(file, script)
}

/** A query on a SQLite file, in either mode (crmrails db --to postgres reads one). */
function sqliteFile(file, script) {
  const r = spawnSync('bun', ['-e', `import { Database } from 'bun:sqlite'; const db = new Database(process.argv.at(-1)); const out = (${script})(db); db.close(); console.log(JSON.stringify(out))`, file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`sqlite on ${file}: ${r.stderr}`)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}

/** The last JSON object a command printed (ship prints progress to stderr, dry runs print scripts first). */
function lastJson(text) {
  const at = text.lastIndexOf('\n{')
  return JSON.parse(at >= 0 ? text.slice(at + 1) : text)
}

let admin, mgr, mgr2, anon, mgrContact
// The generated rules an agent reads on every turn; the old base + crm rules were 15.5 KB.
const AGENTS_MAX_BYTES = 6500
/** AGENTS.md points to a recipe: `crmrails help <topic>` on its own, or the topic in the one line that lists them. */
const pointsTo = (agents, topic) => agents.split('\n').some((l) => l.includes('crmrails help') && (l.includes(`help ${topic}`) || l.includes(`\`${topic}\``)))
/** An Agent Skill's front matter: a name and a one-line description in plain YAML (no ": ", at most 1024 characters), or null. */
function skillMeta(text) {
  const m = /^---\nname: ([a-z0-9-]{1,64})\ndescription: ([^\n]+)\n---\n/.exec(text)
  return m && m[2].length <= 1024 && !/: |\{\{|^[\s"'&*!|>%@`[{#-]/.test(m[2]) ? { name: m[1], description: m[2] } : null
}
const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const SKILL_REL = join('.claude', 'skills', 'crmrails', 'SKILL.md')

const SECTION_RUN = {
  main: mainSection,
  entity: entitySection,
  crm: crmSection,
  frozen: frozenSection,
  ship: shipSection,
  docker: dockerSection,
  s3: s3Section,
  fly: flySection,
  provider: providerSection,
  i18n: i18nSection,
  import: importSection,
  try: trySection,
  totals: totalsSection,
  booking: bookingSection,
  tenants: tenantsSection,
  accounts: accountsSection,
  files: filesSection,
  jobs: jobsSection,
  combined: combinedSection,
  reports: reportsSection,
  'reports-access': reportsAccessSection,
  signin: signinSection,
  leads: leadsSection,
  'unique-tests': uniqueTestsSection,
  'creator-edit': creatorEditSection,
  'date-filters': dateFiltersSection,
  library: librarySection,
  garden: gardenSection,
  certificates: certificatesSection,
  classes: classesSection,
  payments: paymentsSection,
  invoices: invoicesSection,
  notifications: notificationsSection,
  problems: problemsSection,
  move: moveSection,
  theme: themeSection,
  rights: rightsSection,
  leaks: leaksSection,
  langs: langsSection,
  visual: visualSection,
  changes: changesSection,
  everyday: everydaySection,
  firstlook: firstlookSection,
  'stripe-live': stripeLiveSection,
}
try {
  if (PG) await startPostgres()
  for (const section of SECTIONS) {
    if (!runs(section)) continue
    const t = Date.now()
    if (WORKER === undefined) await SECTION_RUN[section]()
    else {
      // A worker of --jobs: markers let the coordinator print each section as one block; a section that throws is one
      // failure and the worker goes on with its next section.
      console.log(`@@smoke-section ${section}`)
      try {
        await SECTION_RUN[section]()
      } catch (e) {
        console.log(e?.stack ?? String(e))
        failures++
        await stopServer()
      }
      console.log(`@@smoke-section-done ${section} ${Date.now() - t}`)
    }
    if (process.env.SMOKE_TIMES) console.error(`section ${section}: ${((Date.now() - t) / 1000).toFixed(1)} s`)
  }
} catch (e) {
  console.error(e)
  failures++
} finally {
  await stopServer()
  stopPostgres()
  if (!failures) rmSync(work, { recursive: true, force: true })
  else console.log(`app kept for inspection: ${work}`)
}

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)

// ---- stripe-live (opt-in): an app's invoices paid through Stripe's own test mode ----
async function stripeLiveSection() {
  const key = STRIPE_LIVE_KEY
  if (!key) return console.log('- stripe-live skipped: STRIPE_SECRET_KEY is not set (opt-in: a Stripe test-mode secret key, sk_test_…)')
  if (!/^(sk|rk)_test_/.test(key)) return console.log('- stripe-live skipped: STRIPE_SECRET_KEY is not a test-mode key; this section never runs against live mode')
  const stripe = async (method, path, form) => {
    const res = await fetch(`https://api.stripe.com/v1/${path}`, { method, headers: { authorization: `Bearer ${key}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, body: form ? new URLSearchParams(form) : undefined })
    return { status: res.status, body: await res.json() }
  }
  const base = join(work, 'stripe-live')
  mkdirSync(base, { recursive: true })
  const sapp = join(base, 'app')
  const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8' })
  const made = [createSync(['app'], { cwd: base, encoding: 'utf8' }), scli('add', 'entity', 'clients', 'name:text:required', 'email:email'), scli('add', 'invoices', '--customer', 'clients')]
  ok(made.every((r) => r.status === 0), `an app with invoices for stripe-live (${made.map((r) => r.stderr.trim()).filter(Boolean).join(' | ').slice(0, 300)})`)
  // The webhook secret is made here and given to the app; events are Stripe's objects, signed with it as Stripe signs them.
  // No webhook endpoint is made at Stripe (nothing stays in the account).
  const WHSEC = `whsec_${randomBytes(24).toString('hex')}`
  const SPORT = await freePort()
  const opened = new Set()
  const sessionOf = (url) => String(url ?? '').match(/cs_test_[A-Za-z0-9]+/)?.[0]
  await startServer({ PAYMENTS_PROVIDER: 'stripe', PAYMENTS_CURRENCY: 'USD', STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: WHSEC, APP_URL: `http://localhost:${SPORT}` }, { cwd: sapp, port: SPORT })
  const deliver = async (event) => {
    const body = JSON.stringify(event)
    const t = Math.floor(Date.now() / 1000)
    const res = await fetchAgain(`http://localhost:${SPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}` }, body })
    return res.status
  }
  // Paid at Stripe: a PaymentIntent of the session's amount confirmed with Stripe's test card; the session completed with it
  // is delivered as Stripe sends checkout.session.completed (Checkout's own page is not driven here).
  const payAtStripe = async (sessionId) => {
    const s = (await stripe('GET', `checkout/sessions/${sessionId}`)).body
    const pi = (await stripe('POST', 'payment_intents', { amount: String(s.amount_total), currency: s.currency, payment_method: 'pm_card_visa', confirm: 'true', 'automatic_payment_methods[enabled]': 'true', 'automatic_payment_methods[allow_redirects]': 'never', 'metadata[crmrails_smoke]': sessionId })).body
    const event = { id: `evt_crmrails_smoke_${randomBytes(8).toString('hex')}`, object: 'event', type: 'checkout.session.completed', livemode: false, created: Math.floor(Date.now() / 1000), data: { object: { ...s, status: 'complete', payment_status: 'paid', payment_intent: pi.id } } }
    return { session: s, pi, event }
  }
  const realEvent = async (type, id) => {
    for (let i = 0; i < 20; i++) {
      const found = ((await stripe('GET', `events?type=${type}&limit=20`)).body.data ?? []).find((e) => e.data?.object?.id === id)
      if (found) return found
      await new Promise((r) => setTimeout(r, 1000))
    }
    return null
  }
  const eventsOf = (key) => sqlite(join(sapp, 'data.db'), `(db) => db.query("select count(*) as n from payment_events where provider = 'stripe' and key = '${key}'").get()`)?.n
  try {
    const admin = session(SPORT)
    await admin('POST', '/auth/setup', { email: 'boss@live.test', password: 'secret123', name: 'Boss' })
    const client = (await admin('POST', '/clients', { name: 'Live Client', email: 'client@live.test' })).body
    const invoiceOf = async (cents) => {
      const inv = (await admin('POST', '/invoices', { customerId: client.id, lines: [{ description: 'crmrails smoke', quantity: 1, unitCents: cents }] })).body
      await admin('POST', `/invoices/${inv.id}/send`)
      return inv
    }

    // 1. An invoice of $25.00: Pay, Pay again: one Checkout Session at Stripe, open, for $25.00.
    const inv1 = await invoiceOf(2500)
    const charge1 = (await admin('POST', '/payments/charge', { table: 'invoices', id: inv1.id })).body
    const pay1 = await admin('POST', `/payments/${charge1.id}/pay`)
    const pay1again = await admin('POST', `/payments/${charge1.id}/pay`)
    const s1 = sessionOf(pay1.body.redirectUrl)
    if (s1) opened.add(s1)
    const atStripe1 = s1 ? (await stripe('GET', `checkout/sessions/${s1}`)).body : {}
    ok(
      pay1.status === 200 && !!s1 && pay1again.status === 200 && pay1again.body.redirectUrl === pay1.body.redirectUrl && atStripe1.status === 'open' && atStripe1.amount_total === 2500 && atStripe1.currency === 'usd' && atStripe1.client_reference_id === String(charge1.id),
      `stripe-live: Pay twice on a $25.00 invoice gives one Checkout Session, open at Stripe for 2500 usd with the charge as its reference (${pay1.status}/${pay1again.status}, ${s1}, ${atStripe1.status} ${atStripe1.amount_total} ${atStripe1.currency}${atStripe1.error ? ' ' + atStripe1.error.message : ''})`,
    )

    // 2. Paid at Stripe (pm_card_visa); the completed session delivered, signed: the invoice is paid. Delivered again: ignored.
    const paid1 = await payAtStripe(s1)
    const hook1 = await deliver(paid1.event)
    const inv1Now = (await admin('GET', `/invoices/${inv1.id}`)).body
    const charge1Now = (await admin('GET', `/payments/${charge1.id}`)).body
    ok(
      paid1.pi.status === 'succeeded' && hook1 === 200 && inv1Now.status === 'paid' && inv1Now.paidCents === 2500 && charge1Now.status === 'paid' && charge1Now.providerId === paid1.pi.id && !charge1Now.problem,
      `stripe-live: a PaymentIntent of 2500 usd confirmed with pm_card_visa (${paid1.pi.status ?? paid1.pi.error?.message}); its checkout.session.completed marks the charge paid (${charge1Now.status}, ${charge1Now.providerId === paid1.pi.id ? 'the PaymentIntent recorded' : charge1Now.providerId}) and the invoice paid (${inv1Now.status} ${inv1Now.paidCents})`,
    )
    const again1 = await deliver(paid1.event)
    const charge1Again = (await admin('GET', `/payments/${charge1.id}`)).body
    ok(again1 === 200 && eventsOf(paid1.event.id) === 1 && charge1Again.status === 'paid' && !charge1Again.problem && (await admin('GET', `/invoices/${inv1.id}`)).body.paidCents === 2500, `stripe-live: the same event delivered twice is counted once; nothing changes (${again1}, ${eventsOf(paid1.event.id)} recorded, problem ${charge1Again.problem})`)
    const realPaid = await realEvent('payment_intent.succeeded', paid1.pi.id)
    const realHook = realPaid ? await deliver(realPaid) : 0
    ok(!!realPaid && realHook === 200 && (await admin('GET', `/payments/${charge1.id}`)).body.status === 'paid', `stripe-live: Stripe's own payment_intent.succeeded event of that payment, signed and delivered, is accepted and changes nothing (${realPaid?.id ?? 'not found'} ${realHook})`)

    // 3. A partial payment: $40.00 owed, Pay opens a session; $15.00 comes by bank transfer; Pay again asks Stripe for the
    // $25.00 left on a new session and the $40.00 one is expired at Stripe; paid, the invoice is paid in two parts.
    const inv2 = await invoiceOf(4000)
    const charge2 = (await admin('POST', '/payments/charge', { table: 'invoices', id: inv2.id })).body
    const pay2 = await admin('POST', `/payments/${charge2.id}/pay`)
    const s2a = sessionOf(pay2.body.redirectUrl)
    if (s2a) opened.add(s2a)
    const part = await admin('POST', `/invoices/${inv2.id}/mark-paid`, { amountCents: 1500 })
    const partly = (await admin('GET', `/invoices/${inv2.id}`)).body
    const charge2b = (await admin('POST', '/payments/charge', { table: 'invoices', id: inv2.id })).body
    const pay2b = await admin('POST', `/payments/${charge2b.id}/pay`)
    const s2b = sessionOf(pay2b.body.redirectUrl)
    if (s2b) opened.add(s2b)
    const was2a = s2a ? (await stripe('GET', `checkout/sessions/${s2a}`)).body : {}
    const now2b = s2b ? (await stripe('GET', `checkout/sessions/${s2b}`)).body : {}
    ok(
      pay2.status === 200 && part.status === 200 && partly.status === 'partly_paid' && charge2b.id !== charge2.id && charge2b.amountCents === 2500 && pay2b.status === 200 && !!s2b && s2b !== s2a && was2a.status === 'expired' && now2b.status === 'open' && now2b.amount_total === 2500,
      `stripe-live: $15.00 of $40.00 paid by transfer (${partly.status}); Pay asks Stripe for the $25.00 left on a new session (${now2b.status} ${now2b.amount_total}) and the $40.00 session is expired at Stripe (${was2a.status})`,
    )
    const realExpired = s2a ? await realEvent('checkout.session.expired', s2a) : null
    const expiredHook = realExpired ? await deliver(realExpired) : 0
    const paid2 = await payAtStripe(s2b)
    const hook2 = await deliver(paid2.event)
    const inv2Now = (await admin('GET', `/invoices/${inv2.id}`)).body
    ok(
      !!realExpired && expiredHook === 200 && paid2.pi.status === 'succeeded' && hook2 === 200 && inv2Now.status === 'paid' && inv2Now.paidCents === 4000,
      `stripe-live: Stripe's checkout.session.expired of the $40.00 session changes nothing (${realExpired?.id ?? 'not found'} ${expiredHook}); the $25.00 paid at Stripe settles the invoice (${inv2Now.status} ${inv2Now.paidCents})`,
    )
    const dup2 = await deliver(paid2.event)
    ok(dup2 === 200 && eventsOf(paid2.event.id) === 1 && (await admin('GET', `/invoices/${inv2.id}`)).body.paidCents === 4000, `stripe-live: the second delivery of that event is ignored (${dup2}, ${eventsOf(paid2.event.id)} recorded)`)
  } finally {
    await stopServer()
    // Clean up at Stripe: every session this run opened that is still open is expired (PaymentIntents paid in test mode stay).
    const left = []
    for (const id of opened) {
      const s = (await stripe('GET', `checkout/sessions/${id}`)).body
      if (s.status === 'open') left.push([id, (await stripe('POST', `checkout/sessions/${id}/expire`, {})).body.status])
    }
    ok(left.every(([, st]) => st === 'expired'), `stripe-live: ${opened.size} sessions opened; ${left.length} still open expired at Stripe (${left.map(([id, st]) => `${id.slice(0, 16)}… ${st}`).join(', ') || 'none open'})`)
  }
}

/** An app as crmrails before 0.10 made it, but for the error log: no Changes page (app/api/changes.ts, its page, mount, menu entry, 'changes' in ADMIN_ONLY). */
function dropChangesPage(dir) {
  rmSync(join(dir, 'app', 'api', 'changes.ts'))
  rmSync(join(dir, 'app', 'ui', 'pages', 'Changes.tsx'))
  edit(join(dir, 'app', 'api', 'index.ts'), "import { changesRoutes } from './changes'\n", '')
  edit(join(dir, 'app', 'api', 'index.ts'), "  .route('/changes', changesRoutes)\n", '')
  edit(join(dir, 'app', 'ui', 'pages.ts'), "import { Changes } from './pages/Changes'\n", '')
  edit(join(dir, 'app', 'ui', 'pages.ts'), "  { path: '/changes', title: t('Changes'), component: Changes, role: 'admin', icon: 'history' },\n", '')
  const rights = join(dir, 'app', 'rights.ts')
  edit(rights, "export const ADMIN_ONLY: string[] = ['changes', 'appErrors']", "export const ADMIN_ONLY: string[] = ['appErrors']")
}

/** The setup code ship wrote to the app's .env.production (the first admin of a deployed app needs it). */
function setupCodeOf(dir) {
  return existsSync(join(dir, '.env.production')) ? readFileSync(join(dir, '.env.production'), 'utf8').match(/^SETUP_CODE=(\S+)$/m)?.[1] : undefined
}

/** Replace `from` in a file; fails loudly when the generated code no longer has it, so a test never breaks nothing. */
function edit(path, from, to) {
  const text = readFileSync(path, 'utf8')
  if (!text.includes(from)) throw new Error(`smoke: ${path} has no ${JSON.stringify(from)}`)
  writeFileSync(path, text.replace(from, to))
  return text
}


async function mainSection() {
  const created = createSync(['app'], { cwd: work, encoding: 'utf8' })
  ok(created.status === 0, 'create app')
  const tables = readdirSync(join(app, 'app', 'db')).sort().join()
  const pages = readdirSync(join(app, 'app', 'ui', 'pages')).sort().join()
  ok(tables === 'auth.ts,client.ts,errors.ts,mail.ts,schema.ts' && pages === 'Account.tsx,Changes.tsx,Home.tsx,Password.tsx,Problems.tsx,Team.tsx' && !existsSync(join(app, 'app', 'api', 'contacts.ts')), `a fresh app is empty: no domain tables or pages, only sign-in, the team and the changes (${tables}; ${pages})`)
  const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8')
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES && !/kanban rules|DEAL_STAGES|Pack: crm|orgId|help tenants/.test(agents), `AGENTS.md of a fresh app is ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES}) with no domain or organization rules`)
  const helpRun = spawnSync('node', [CLI, 'help', 'import'], { encoding: 'utf8' })
  const helpBad = spawnSync('node', [CLI, 'help', 'nope'], { encoding: 'utf8' })
  ok(helpRun.status === 0 && helpRun.stdout.includes('imports/<service>.json') && helpBad.status !== 0 && helpBad.stderr.includes('deploy') && agents.includes('crmrails help check|database|deploy|import|lists|owners|problems|public|rights|tests'), 'crmrails help <topic> prints a recipe; AGENTS.md points to the topics; an unknown topic lists them')
  // The Agent Skills (0.9): one in every app (src/rules/skill.md), one in the repository's Claude Code plugin.
  const skillPath = join(app, SKILL_REL)
  const skill = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : ''
  const meta = skillMeta(skill)
  ok(meta?.name === 'crmrails' && meta.description.includes(`crmrails ${PKG_VERSION}`) && skill.includes('<!-- crmrails:skill ') && !skill.includes('{{') && !skill.includes('organizations') && ['add entity', 'add booking', 'add accounts', 'crmrails check', 'crmrails try', 'app/rights.ts', 'drizzle/'].every((x) => skill.includes(x)), `a new app has ${SKILL_REL} with valid front matter, the version and the first steps (${skill.length} bytes; ${JSON.stringify(meta)?.slice(0, 120)})`)
  ok(!skillMeta(skill.replace('description: Change', 'description: Use: change')) && !skillMeta(skill.replace('description: ', `description: ${'x'.repeat(1025)}`)) && !skillMeta(skill.replace('---\n', '')), 'the front matter test refuses a description with ": ", one over 1024 characters and a file without front matter')
  rmSync(join(app, '.claude'), { recursive: true, force: true })
  const upSkill = cli('upgrade')
  const readded = existsSync(skillPath) ? readFileSync(skillPath, 'utf8') : ''
  writeFileSync(skillPath, readded.replace('<!-- crmrails:skill ', '<!-- ours ') + '\nOur own note.\n')
  const upMine = cli('upgrade')
  ok(upSkill.status === 0 && upSkill.stdout.includes(`${SKILL_REL} added`) && readded === skill && upMine.status === 0 && upMine.stdout.includes('left as is') && readFileSync(skillPath, 'utf8').includes('Our own note.'), `crmrails upgrade adds the skill to an app without it and leaves one taken over by hand (${(upSkill.stdout + upMine.stdout).trim().slice(0, 300)})`)
  writeFileSync(skillPath, skill)
  {
    const plugin = JSON.parse(readFileSync(join(ROOT, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'))
    const market = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'marketplace.json'), 'utf8'))
    const entry = market.plugins?.find((p) => p.name === plugin.name)
    const chooser = readFileSync(join(ROOT, 'plugin', 'skills', 'crmrails', 'SKILL.md'), 'utf8')
    const evals = JSON.parse(readFileSync(join(ROOT, 'plugin', 'evals', 'trigger-eval.json'), 'utf8'))
    const files = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).files
    ok(plugin.name === 'crmrails' && plugin.version === PKG_VERSION && market.name === 'crmrails' && market.owner?.name && entry?.source === './plugin' && existsSync(join(ROOT, entry.source, '.claude-plugin', 'plugin.json')) && skillMeta(chooser)?.name === 'crmrails' && files.includes('plugin/skills'), `the Claude Code plugin: plugin.json and marketplace.json parse, the entry points at plugin/ under the same name, the version is the package's (${plugin.version}), its skill has valid front matter and ships in the npm package`)
    const marketVersions = [market.version, market.metadata?.version, ...(market.plugins ?? []).map((p) => p.version)].filter((v) => v !== undefined)
    ok(plugin.version === PKG_VERSION && marketVersions.every((v) => v === PKG_VERSION), `plugin.json's version (${plugin.version}) is package.json's (${PKG_VERSION}); marketplace.json agrees (${marketVersions.join(', ') || 'carries none'})`)
    ok(evals.filter((e) => e.should_trigger === true).length >= 30 && evals.filter((e) => e.should_trigger === false).length >= 30 && evals.every((e) => typeof e.query === 'string' && e.query.length > 20), `the skill's trigger eval set has at least 30 requests that should load it and 30 that should not (${evals.length})`)
  }
  const t0 = Date.now()
  const raw = cli('check').stdout
  const check = JSON.parse(raw)
  const checkSeconds = (Date.now() - t0) / 1000
  ok(check.ok && raw.trim().split('\n').length === 1, `fresh app passes check, one line of JSON ${check.ok ? '' : JSON.stringify(check.errors)}`)
  ok(check.probe?.ran && check.probe.seeded.length === 0 && check.tests.files === 2 && check.tests.failed === 0 && check.tests.passed >= 8 && ['forgot', 'reset', 'invite', 'password', 'two-factor'].every((x) => check.probe.signin?.includes(x)), `check ran the route probe (sign-in misuse included) and the sign-in tests; nothing to seed (${JSON.stringify({ probe: check.probe, tests: check.tests })})`)
  ok(checkSeconds < 20, `check on a fresh app takes under 20 s (${checkSeconds.toFixed(1)} s)`)
  const freshTry = cli('try')
  ok(freshTry.status === 0 && /^✓ team: /m.test(freshTry.stdout) && /^✓ pages: /m.test(freshTry.stdout) && freshTry.stdout.trim().endsWith('all passed') && !existsSync(join(app, 'data.db')), `try passes on a fresh app and leaves data.db alone (${(freshTry.stdout + freshTry.stderr).trim()})`)

  if (PG) {
    const frozen = cli('add', 'crm', '--frozen')
    ok(frozen.status !== 0 && frozen.stderr.includes('SQLite only') && !existsSync(join(app, 'app', 'api', 'contacts.ts')), `a frozen pack is refused in a Postgres app (${frozen.stderr.trim().slice(0, 200)})`)
  }
  // The "database" guard: a table written for the other database compiles, but its migration never comes. Broken on purpose.
  const otherDb = join(app, 'app', 'db', 'legacy.ts')
  writeFileSync(otherDb, PG ? "import { sqliteTable, integer } from 'drizzle-orm/sqlite-core'\n\nexport const legacy = sqliteTable('legacy', { id: integer('id').primaryKey() })\n" : "import { pgTable, serial } from 'drizzle-orm/pg-core'\n\nexport const legacy = pgTable('legacy', { id: serial('id').primaryKey() })\n")
  const wrongDb = JSON.parse(cli('check').stdout)
  rmSync(otherDb)
  const dbError = wrongDb.errors?.find((e) => e.check === 'database')
  ok(!wrongDb.ok && dbError?.file === 'app/db/legacy.ts' && dbError.fix.includes(PG ? 'pgTable' : 'sqliteTable'), `check fails on a table written for the other database (${JSON.stringify(wrongDb.errors).slice(0, 300)})`)

  await startServer()
  admin = session()
  mgr = session()
  anon = session()
  ok((await anon('GET', '/users/names')).status === 401, 'anonymous cannot read the team')
  ok((await admin('POST', '/auth/setup', { email: 'admin@example.com', password: 'secret123', name: 'Admin' })).status === 200, 'first account becomes admin')
  ok((await anon('POST', '/auth/setup', { email: 'x@example.com', password: 'secret123', name: 'X' })).status === 403, 'setup closed after first account')
  ok((await addPerson(admin, { email: 'mgr@example.com', name: 'Mgr' })).status === 200, 'admin invites a manager, who sets a password from the link')
  ok((await mgr('POST', '/auth/login', { email: 'mgr@example.com', password: 'secret123' })).status === 200, 'manager signs in')
  ok((await mgr('GET', '/users')).status === 403, 'manager cannot manage the team')
  ok((await fetch(`http://localhost:${PORT}/`)).ok, 'app page is served')
  await stopServer()

  // ---- check calls the routes (probe) and runs the tests ----
  const indexPath = join(app, 'app', 'api', 'index.ts')
  const indexOriginal = readFileSync(indexPath, 'utf8')
  const mount = (file, name) =>
    writeFileSync(indexPath, readFileSync(indexPath, 'utf8').replace('// crmrails:imports', `import { ${name} } from './${file}'\n// crmrails:imports`).replace('  // crmrails:routes', `  .route('/${file}', ${name})\n  // crmrails:routes`))
  writeFileSync(join(app, 'app', 'api', 'sneaky.ts'), "// requireUser\nimport { Hono } from 'hono'\n\nexport const sneakyRoutes = new Hono().get('/', (c) => c.json({ secret: true }))\n")
  mount('sneaky', 'sneakyRoutes')
  const sneaky = JSON.parse(cli('check').stdout)
  ok(!sneaky.ok && sneaky.errors.some((e) => e.check === 'access' && e.file === 'app/api/sneaky.ts' && e.line === 4), `a comment "// requireUser" does not pass the access check (${JSON.stringify(sneaky.errors.map((e) => e.check + ' ' + e.file))})`)
  rmSync(join(app, 'app', 'api', 'sneaky.ts'))
  writeFileSync(indexPath, indexOriginal)

  writeFileSync(
    join(app, 'app', 'api', 'early.ts'),
    "import { Hono } from 'hono'\nimport { requireUser, type Env } from './_guard'\n\nexport const earlyRoutes = new Hono<Env>()\n  .get('/x', (c) => c.json({ ok: true }))\n  .use('*', requireUser)\n  .get('/y', (c) => c.json({ ok: true }))\n",
  )
  mount('early', 'earlyRoutes')
  const early = JSON.parse(cli('check').stdout)
  const earlyErrors = early.errors.filter((e) => e.file === 'app/api/early.ts')
  ok(earlyErrors.length === 1 && earlyErrors[0].check === 'access' && earlyErrors[0].message.includes('/x') && earlyErrors[0].line === 5, `a route registered before .use('*', requireUser) is flagged (${JSON.stringify(earlyErrors)})`)
  rmSync(join(app, 'app', 'api', 'early.ts'))
  writeFileSync(indexPath, indexOriginal)

  writeFileSync(join(app, 'app', 'test', 'fail.test.ts'), "import { expect, test } from 'bun:test'\n\ntest('stock never goes negative', () => {\n  expect(1 + 1).toBe(3)\n})\n")
  const failing = JSON.parse(cli('check').stdout)
  ok(!failing.ok && failing.errors.some((e) => e.check === 'tests' && e.file === 'app/test/fail.test.ts' && e.line === 4 && e.message.includes('stock never goes negative')), `a failing test fails the check (${JSON.stringify(failing.errors)})`)
  rmSync(join(app, 'app', 'test', 'fail.test.ts'))

  // ---- crmrails add entity ----
  const addContacts = cli('add', 'entity', 'contacts', 'name:text!', 'email:email', 'notes:text')
  ok(addContacts.status === 0 && addContacts.stdout.includes('/#/activity (activity log, new)') && existsSync(join(app, 'app', 'api', '_activity.ts')), `the first add entity brings the activity log (${(addContacts.stderr || addContacts.stdout).trim().slice(0, 300)})`)
  ok(addContacts.stdout.trim().split('\n').length <= 10, `add entity prints a few lines (${addContacts.stdout.trim().split('\n').length})`)
  const addCars = cli('add', 'entity', 'cars', 'make:text!', 'model:text', 'vin:text', 'year:int', '--parent', 'contacts')
  ok(addCars.status === 0 && addCars.stdout.includes('app/api/cars.ts') && addCars.stdout.includes('tab on /#/contacts/:id'), `add entity cars --parent contacts (${(addCars.stderr || '').trim()})`)
  const carsCheck = JSON.parse(cli('check').stdout)
  ok(carsCheck.ok && carsCheck.probe.seeded.includes('cars') && carsCheck.probe.seeded.includes('contacts'), `check is green after add entity, probe included (${JSON.stringify(carsCheck.errors)})`)
  ok(readFileSync(join(app, 'app', 'ui', 'pages', 'ContactCard.tsx'), 'utf8').includes("{ key: 'cars', title: t('Cars'), content: <CarsOfContact contactId={r.id} /> },"), 'add entity --parent contacts adds a Cars tab to the contact page')
  ok(cli('add', 'entity', 'cars', 'make:text').status !== 0, 'add entity refuses a name that exists')
  const carsApi = join(app, 'app', 'api', 'cars.ts')
  const carsOriginal = edit(carsApi, '    visibleTo(user, cars.ownerId),\n', '')
  const leaky = JSON.parse(cli('check').stdout)
  ok(!leaky.ok && leaky.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/cars.ts' && e.message.includes('GET /cars') && e.fix.includes('cars.ownerId')), `a list without visibleTo is flagged as ownership (${JSON.stringify(leaky.errors)})`)
  writeFileSync(carsApi, carsOriginal)
  ok(JSON.parse(cli('check').stdout).ok, 'putting visibleTo back makes check green')
  // An edit with an empty body: 400 from the generated code; without that line drizzle throws and the probe flags the 500.
  const emptyLine = "    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })\n"
  edit(carsApi, emptyLine, '')
  const emptyPatch = JSON.parse(cli('check').stdout)
  ok(emptyPatch.errors.some((e) => e.check === 'input' && e.file === 'app/api/cars.ts' && e.message.includes('PATCH /cars/:id answers 500 to an empty body') && e.fix.includes('400')), `the probe flags a PATCH that answers 500 to {} (${JSON.stringify(emptyPatch.errors.map((e) => e.check + ' ' + e.message))})`)
  writeFileSync(carsApi, carsOriginal)

  const addShared = cli('add', 'entity', 'tools', 'title:text!', 'price:money', 'boughtOn:date', 'working:bool', 'state:enum(new|used|broken)!', '--shared')
  ok(addShared.status === 0, `add entity tools --shared (${(addShared.stderr || '').trim()})`)
  const sharedCheck = JSON.parse(cli('check').stdout)
  ok(sharedCheck.ok, `check is green after a shared entity (${JSON.stringify(sharedCheck.errors)})`)

  // ---- owned rows under a shared parent: no false leak, fixes name the table that leaked ----
  const sqlFiles = () => readdirSync(join(app, 'drizzle')).filter((f) => f.endsWith('.sql'))
  ok(cli('add', 'entity', 'services', 'name:text!', '--shared').status === 0 && cli('add', 'entity', 'bookings', 'note:text', '--parent', 'services').status === 0, 'add entity services --shared, bookings --parent services')
  const parentCheck = JSON.parse(cli('check').stdout)
  ok(parentCheck.ok && !parentCheck.errors.some((e) => e.check === 'ownership') && parentCheck.probe.seeded.includes('bookings') && !parentCheck.probe.seeded.includes('services'), `a shared parent of owned rows is not a leak (${JSON.stringify(parentCheck.errors)})`)
  const bookingsApi = join(app, 'app', 'api', 'bookings.ts')
  const bookingsOriginal = edit(bookingsApi, '    visibleTo(user, bookings.ownerId),\n', '')
  const bookingsLeak = JSON.parse(cli('check').stdout)
  ok(bookingsLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/bookings.ts' && e.fix.includes('bookings.ownerId')), `a child list without visibleTo is flagged with bookings.ownerId (${JSON.stringify(bookingsLeak.errors)})`)
  writeFileSync(bookingsApi, bookingsOriginal)
  const servicesApi = join(app, 'app', 'api', 'services.ts')
  edit(servicesApi, "import { services } from '../db/schema'", "import { bookings, services } from '../db/schema'")
  const servicesOriginal = edit(
    servicesApi,
    'db.select().from(services).where(where)',
    'db.select({ id: services.id, name: services.name, note: bookings.note }).from(services).leftJoin(bookings, eq(bookings.serviceId, services.id)).where(where)',
  )
  const joinLeak = JSON.parse(cli('check').stdout)
  const joinErr = joinLeak.errors.find((e) => e.check === 'ownership' && e.file === 'app/api/services.ts')
  ok(joinErr && joinErr.fix.includes('bookings.ownerId') && !joinErr.fix.includes('services.ownerId'), `a shared list that joins owned rows names the joined table in the fix (${JSON.stringify(joinLeak.errors)})`)
  writeFileSync(servicesApi, servicesOriginal.replace("import { bookings, services } from '../db/schema'", "import { services } from '../db/schema'"))

  // ---- migrations must work on a database that has rows ----
  const bookingsDb = join(app, 'app', 'db', 'bookings.ts')
  const bookingsDbOriginal = readFileSync(bookingsDb, 'utf8')
  const migsBeforeRequired = sqlFiles().length
  edit(bookingsDb, "    note: text('note'),\n", "    note: text('note'),\n    endsAt: integer('ends_at', { mode: 'timestamp' }).notNull(),\n")
  const requiredDb = cli('db')
  ok(requiredDb.status === 1 && requiredDb.stdout.includes('NOT created: column bookings.ends_at is required but has no default') && sqlFiles().length === migsBeforeRequired, `db refuses a required column without a default (${requiredDb.stdout.trim()})`)
  writeFileSync(
    bookingsDb,
    bookingsDbOriginal
      .replace("import { users } from './auth'", "import { sql } from 'drizzle-orm'\nimport { users } from './auth'")
      .replace("    note: text('note'),\n", `    note: text('note'),\n    endsAt: integer('ends_at', { mode: 'timestamp' }).notNull().default(sql\`${PG ? 'now()' : '0'}\`),\n`),
  )
  const defaultDb = cli('db')
  ok(defaultDb.status === 0 && sqlFiles().length === migsBeforeRequired + 1, `with .default(...) the migration is created (${defaultDb.stdout.trim().slice(0, 200)})`)
  const withDefault = JSON.parse(cli('check').stdout)
  ok(withDefault.ok, `check is green with the defaulted column (${JSON.stringify(withDefault.errors)})`)
  const bookingsDbDefaulted = edit(bookingsDb, "    note: text('note'),\n", "    note: text('note').notNull(),\n")
  const beforeRebuild = sqlFiles()
  const rebuild = cli('db')
  const rebuildFile = sqlFiles().find((f) => !beforeRebuild.includes(f))
  const onData = JSON.parse(cli('check').stdout)
  ok(rebuildFile && onData.errors.some((e) => e.check === 'migrations' && e.file === `drizzle/${rebuildFile}` && e.message.includes('already has rows') && e.fix.includes('--redo')), `a rebuild that makes a nullable column NOT NULL fails on data (${rebuild.stdout.trim().slice(0, 200)} ${JSON.stringify(onData.errors.filter((e) => e.check === 'migrations'))})`)
  writeFileSync(bookingsDb, bookingsDbDefaulted)
  const redo = cli('db', '--redo')
  ok(redo.status === 0 && !sqlFiles().includes(rebuildFile) && sqlFiles().length === migsBeforeRequired + 1, `db --redo removes the unapplied migration after app/db is reverted (${redo.stdout.trim().slice(0, 200)})`)
  ok(JSON.parse(cli('check').stdout).ok, 'check is green after --redo')

  const cardTest = spawnSync('bun', ['-e', "const { pages } = await import('./app/ui/pages.ts'); const { findPage } = await import('./app/ui/kit.tsx'); const a = findPage(pages, '/contacts/5'); const b = findPage(pages, '/cars/7'); const c = findPage(pages, '/contacts'); console.log(JSON.stringify([a?.page.component.name, a?.params, b?.page.component.name, b?.params, c?.page.component.name]))"], { cwd: app, encoding: 'utf8' })
  ok(cardTest.stdout.trim() === JSON.stringify(['ContactCard', { id: '5' }, 'CarCard', { id: '7' }, 'Contacts']), `record pages resolve with params (${cardTest.stdout.trim()}${cardTest.stderr.trim()})`)

  const activityDb = join(app, 'app', 'db', 'activity.ts')
  const activityOriginal = edit(activityDb, "entity: text('entity').notNull()", "entity: text('entity', { enum: ['contact', 'car'] }).notNull()")
  const enumDb = cli('db')
  ok(enumDb.stdout.includes('no schema changes'), `the activities entity enum is TypeScript-only: no migration (${enumDb.stdout.trim()})`)
  writeFileSync(activityDb, activityOriginal)

  await startServer()
  ok((await admin('POST', '/auth/login', { email: 'admin@example.com', password: 'secret123' })).status === 200, 'admin signs in again')
  await mgr('POST', '/auth/login', { email: 'mgr@example.com', password: 'secret123' })
  mgr2 = session()
  await addPerson(admin, { email: 'mgr2@example.com', name: 'Mgr2' })
  ok((await mgr2('POST', '/auth/login', { email: 'mgr2@example.com', password: 'secret123' })).status === 200, 'second manager signs in')
  ok((await anon('GET', '/contacts')).status === 401, 'anonymous cannot read contacts')
  mgrContact = (await mgr('POST', '/contacts', { name: 'Ivan', email: 'ivan@example.com' })).body
  ok(mgrContact.id > 0, 'manager adds a contact')
  ok((await mgr('POST', '/contacts', { name: 'Bad', email: 'not-an-email' })).body.error?.includes('email'), 'an invalid email gets a readable error')
  const otherContact = (await mgr('POST', '/contacts', { name: 'Olga' })).body
  const car = (await mgr('POST', '/cars', { make: 'Lada', model: 'Niva', contactId: mgrContact.id })).body
  ok(car.id > 0 && car.ownerId > 0, 'manager adds a car to own contact')
  await mgr('POST', '/cars', { make: 'Volga', contactId: otherContact.id })
  ok((await mgr2('GET', `/cars/${car.id}`)).status === 404, "another manager gets 404 on GET of someone's car")
  ok((await mgr2('PATCH', `/cars/${car.id}`, { make: 'Taken' })).status === 404, "another manager gets 404 on PATCH of someone's car")
  ok((await mgr2('DELETE', `/cars/${car.id}`)).status === 404, "another manager gets 404 on DELETE of someone's car")
  ok((await mgr2('POST', '/cars', { make: 'Sneaky', contactId: mgrContact.id })).status === 404, "another manager cannot attach a car to someone's contact")
  const ofContact = (await mgr('GET', `/cars?contactId=${mgrContact.id}`)).body.rows
  ok(ofContact.length === 1 && ofContact[0].make === 'Lada' && ofContact[0].contactName === 'Ivan', `?contactId= lists only that contact's cars, with the contact's name (${JSON.stringify(ofContact)})`)
  ok((await mgr2('GET', '/cars')).body.total === 0, 'another manager sees no cars')
  ok((await mgr('GET', '/activity')).body.some((a) => a.entity === 'car' && a.action === 'created'), 'car creation is in the activity log')
  const blocked = await mgr('DELETE', `/contacts/${mgrContact.id}`)
  ok(blocked.status === 409 && blocked.body.error.includes('linked records'), `deleting a contact that has a car is refused with 409 (${blocked.status})`)
  ok((await mgr('GET', `/contacts/${mgrContact.id}`)).status === 200 && (await mgr('GET', `/cars/${car.id}`)).status === 200, 'the refused delete removed nothing')
  const tool = (await mgr('POST', '/tools', { title: 'Drill', state: 'new', priceCents: 1999 })).body
  ok(tool.id > 0 && tool.createdBy > 0, 'shared entity: manager adds a row')
  ok((await mgr2('GET', '/tools')).body.rows.some((t) => t.id === tool.id), 'shared entity: another manager sees it in the list')
  const sharedPatch = await mgr2('PATCH', `/tools/${tool.id}`, { title: 'Mine now' })
  ok(sharedPatch.status === 403 || sharedPatch.status === 404, `shared entity: another manager cannot edit it (${sharedPatch.status})`)
  ok((await mgr2('DELETE', `/tools/${tool.id}`)).status === 403, 'shared entity: another manager cannot delete it')
  ok((await admin('PATCH', `/tools/${tool.id}`, { title: 'Drill 2' })).status === 200, 'shared entity: admin can edit it')

  // Lists: pages with a total, search, filters by enum and date range; an empty PATCH answers 400.
  const newest = (await mgr('GET', '/cars?limit=1')).body
  const second = (await mgr('GET', '/cars?limit=1&offset=1')).body
  ok(newest.rows.length === 1 && newest.total === 2 && newest.rows[0].make === 'Volga' && second.rows[0].make === 'Lada', `?limit=1 gives the newest car and the total, ?offset=1 the next (${JSON.stringify({ newest, second })})`)
  const lad = (await mgr('GET', '/cars?q=lAD')).body
  ok(lad.total === 1 && lad.rows[0].make === 'Lada' && (await mgr2('GET', '/cars?q=lad')).body.total === 0, `?q= finds a car by a part of a text field, ignoring Latin case, never another manager's (${JSON.stringify(lad)})`)
  ok((await mgr('GET', '/cars?limit=501')).status === 400 && (await mgr('GET', '/cars?offset=-1')).status === 400, 'limit above 500 or a negative offset answers 400')
  const saw = (await mgr('POST', '/tools', { title: 'Saw', state: 'used', boughtOn: '2026-03-10' })).body
  const used = (await mgr('GET', '/tools?state=used')).body
  const march = (await mgr('GET', '/tools?boughtOnFrom=2026-03-01&boughtOnTo=2026-03-10')).body
  ok(used.rows.length >= 1 && used.rows.every((t) => t.state === 'used') && march.rows.map((t) => t.id).join() === String(saw.id), `?state= filters an enum, ?boughtOnFrom=&boughtOnTo= a date range with both ends included (${JSON.stringify({ used: used.rows.map((t) => t.state), march: march.rows.map((t) => t.title) })})`)
  ok((await mgr('GET', '/tools?state=gone')).status === 400, 'an unknown enum value in a filter answers 400')
  const blank = await mgr('PATCH', `/cars/${car.id}`, {})
  ok(blank.status === 400 && blank.body.error === 'nothing to change: send at least one field', `a PATCH with an empty body answers 400 (${JSON.stringify(blank)})`)
  const carsPage = readFileSync(join(app, 'app', 'ui', 'pages', 'Cars.tsx'), 'utf8')
  const toolsPage = readFileSync(join(app, 'app', 'ui', 'pages', 'Tools.tsx'), 'utf8')
  const toolsDb = readFileSync(join(app, 'app', 'db', 'tools.ts'), 'utf8')
  ok(
    carsPage.includes("onChange={narrow('q')}") && carsPage.includes('<Pager offset={offset}') && toolsPage.includes("narrow('state')") && toolsPage.includes('value={filter.boughtOnFrom}') && toolsDb.includes("index('tools_state').on(t.state)") && toolsDb.includes("index('tools_bought_on').on(t.boughtOn)"),
    'the list pages have a search box, filters and a pager; enum and date columns are indexed',
  )
  await stopServer()

  const appliedRedo = cli('db', '--redo')
  ok(appliedRedo.status === 1 && appliedRedo.stdout.includes('is already applied to data.db'), `db --redo refuses a migration already applied to data.db (${appliedRedo.stdout.trim()})`)

  // ---- public endpoints: a GET that returns owned rows is a leak; writes need a rate limit ----
  const indexBeforeDump = readFileSync(indexPath, 'utf8')
  writeFileSync(join(app, 'app', 'api', 'dump.ts'), "// crmrails:public\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { contacts } from '../db/schema'\n\nexport const dumpRoutes = new Hono().get('/', async (c) => c.json(await db.select().from(contacts)))\n")
  mount('dump', 'dumpRoutes')
  const dump = JSON.parse(cli('check').stdout)
  ok(
    dump.errors.length === 1 && dump.errors[0].check === 'ownership' && dump.errors[0].file === 'app/api/dump.ts' && dump.errors[0].line === 6 && dump.errors[0].message.includes('public GET /dump') && dump.errors[0].message.includes('contacts'),
    `a public GET that returns contacts fails the check, and only that file (${JSON.stringify(dump.errors)})`,
  )
  rmSync(join(app, 'app', 'api', 'dump.ts'))
  writeFileSync(indexPath, indexBeforeDump)
  mkdirSync(join(app, 'app', 'site'), { recursive: true })
  writeFileSync(join(app, 'app', 'site', 'leak.ts'), "import { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { cars } from '../db/schema'\n\nexport const leakSite = new Hono().get('/leak', async (c) => c.json(await db.select().from(cars)))\n")
  const siteLeak = JSON.parse(cli('check').stdout)
  ok(siteLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/site/leak.ts' && e.line === 5), `server-rendered pages in app/site are probed as a visitor (${JSON.stringify(siteLeak.errors.map((e) => e.file + ' ' + e.message))})`)
  rmSync(join(app, 'app', 'site', 'leak.ts'))
  writeFileSync(join(app, 'app', 'api', 'open.ts'), "// crmrails:public\nimport { Hono } from 'hono'\nexport const openRoutes = new Hono().post('/', (c) => c.json({ ok: true }))\n")
  const openCheck = JSON.parse(cli('check').stdout)
  ok(openCheck.errors.some((e) => e.file === 'app/api/open.ts' && e.message.includes('no rate limit')), 'check flags a public write without rate limit')
  rmSync(join(app, 'app', 'api', 'open.ts'))
  writeFileSync(join(app, 'app', 'site', 'open.ts'), "import { Hono } from 'hono'\nexport const openSite = new Hono().post('/subscribe', (c) => c.json({ ok: true }))\n")
  const openSite = JSON.parse(cli('check').stdout)
  ok(openSite.errors.some((e) => e.file === 'app/site/open.ts' && e.line === 2 && e.message.includes('no rate limit')), 'check flags a write in app/site without rate limit')
  rmSync(join(app, 'app', 'site', 'open.ts'))

  // Data-loss guard: removing a column must not create a migration without approval.
  const schemaPath = join(app, 'app', 'db', 'contacts.ts')
  const original = edit(schemaPath, "    notes: text('notes'),\n", '')
  const migsBefore = sqlFiles().length
  const refused = cli('db')
  ok(refused.status !== 0 && refused.stdout.includes('NOT created'), 'db refuses a data-deleting migration')
  ok(sqlFiles().length === migsBefore, 'no migration file left behind')
  const afterRemoval = JSON.parse(cli('check').stdout)
  ok(afterRemoval.errors.some((e) => e.file?.endsWith('Contacts.tsx')), 'removing a column flags the page that shows it')
  writeFileSync(schemaPath, original)
  ok(JSON.parse(cli('check').stdout).ok, 'reverting the schema makes check green again')
}

// ---- add entity: datetime, unique, rows follow the parent's owner, ledgers, team names, test visitors ----
async function entitySection() {
  const adds = [
    cli('add', 'entity', 'visits', 'startsAt:datetime!', '--parent', 'contacts'),
    cli('add', 'entity', 'vehicles', 'vin:text!,unique', '--parent', 'contacts'),
    cli('add', 'entity', 'plates', 'num:text!,unique', '--shared'),
    cli('add', 'entity', 'moves', 'qty:int!', '--parent', 'tools', '--shared', '--ledger'),
    cli('add', 'entity', 'frames', 'vin:text:required:unique:global', '--parent', 'contacts'),
    cli('add', 'entity', 'tickets', 'subject:text:required', 'contact:ref:contacts:required'),
    cli('add', 'entity', 'memos', 'note:text', 'contact:ref:contacts:required', '--owner-from', 'creator'),
  ]
  ok(adds.every((r) => r.status === 0) && ['visits', 'vehicles', 'plates', 'moves', 'frames', 'tickets', 'memos'].every((n) => existsSync(join(app, 'app', 'test', `${n}.test.ts`))), `add entity with datetime, ,unique, :unique:global, --shared --ledger, --owner-from writes the files and a test each (${adds.map((r) => r.stderr.trim()).join(' ')})`)
  const entities = JSON.parse(readFileSync(join(app, 'crmrails.json'), 'utf8')).entities
  const ticketsApiText = readFileSync(join(app, 'app', 'api', 'tickets.ts'), 'utf8')
  const memosApiText = readFileSync(join(app, 'app', 'api', 'memos.ts'), 'utf8')
  ok(
    readFileSync(join(app, 'app', 'db', 'frames.ts'), 'utf8').includes("uniqueIndex('frames_vin').on(t.vin)") &&
      readFileSync(join(app, 'app', 'db', 'vehicles.ts'), 'utf8').includes("uniqueIndex('vehicles_vin_owner').on(t.ownerId, t.vin)") &&
      adds[4].stdout.includes('vin* text unique for all') &&
      adds[4].stdout.includes('validFrame()'),
    `:unique:global is one index over the whole table, :unique one per owner; the summary says which and where the test values live (${adds[4].stdout.trim()})`,
  )
  ok(
    ticketsApiText.includes('const ownerId = await ownerOfContact(user, data.contactId)') && entities.tickets.ownerFrom === 'contactId' && memosApiText.includes('ownerId: user.id') && !memosApiText.includes('ownerOfContact') && entities.memos.ownerFrom === null,
    'a required link to an owned table decides the owner of a new row; --owner-from creator keeps whoever adds it',
  )
  const optionalOwner = cli('add', 'entity', 'pins', 'contact:ref:contacts', '--owner-from', 'contact')
  ok(optionalOwner.status !== 0 && optionalOwner.stderr.includes('cannot decide the owner') && !existsSync(join(app, 'app', 'api', 'pins.ts')), `--owner-from refuses an optional link (${optionalOwner.stderr.trim()})`)
  const movesApi = readFileSync(join(app, 'app', 'api', 'moves.ts'), 'utf8')
  ok(!movesApi.includes('.patch(') && !movesApi.includes('.delete(') && !readFileSync(join(app, 'app', 'ui', 'pages', 'MoveCard.tsx'), 'utf8').includes('$patch'), 'a ledger has no PATCH or DELETE route and a read-only record page')
  ok(readFileSync(join(app, 'app', 'ui', 'pages', 'VisitCard.tsx'), 'utf8').includes('type="datetime-local"'), 'a datetime field is edited with datetime-local')
  const entCheck = JSON.parse(cli('check').stdout)
  ok(entCheck.ok && entCheck.tests.failed === 0 && entCheck.probe.seeded.includes('visits') && entCheck.probe.seeded.includes('vehicles'), `check is green with the new entities and their generated tests (${JSON.stringify({ errors: entCheck.errors, tests: entCheck.tests })})`)
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi.replace('.max(1_000_000_000).positive(),', '.max(1_000_000_000),'))
  const movesBroken = JSON.parse(cli('check').stdout)
  ok(movesBroken.errors.some((e) => e.check === 'tests' && e.file?.includes('moves.test.ts') && e.message.includes('above zero')), `the generated ledger test catches a quantity of 0 (${JSON.stringify(movesBroken.errors.map((e) => e.message))})`)
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi)

  // Generated tests take their values from valid<Name>(n): a VIN format rule does not break them; a plate format
  // they do not meet is fixed by changing that one function.
  const framesApi = join(app, 'app', 'api', 'frames.ts')
  const framesOriginal = edit(framesApi, 'vin: z.string().trim().min(1),', 'vin: z.string().trim().regex(/^[A-HJ-NPR-Z0-9]{17}$/),')
  const vinRule = JSON.parse(cli('check').stdout)
  ok(vinRule.ok && vinRule.tests.failed === 0, `a 17-character VIN rule leaves the generated tests green (${JSON.stringify(vinRule.errors.map((e) => e.message))})`)
  writeFileSync(framesApi, framesOriginal)
  const platesApi = join(app, 'app', 'api', 'plates.ts')
  const platesTest = join(app, 'app', 'test', 'plates.test.ts')
  const platesApiOriginal = edit(platesApi, 'num: z.string().trim().min(1),', 'num: z.string().trim().regex(/^[A-Z]-\\d+$/),')
  const plateRule = JSON.parse(cli('check').stdout)
  const platesTestOriginal = edit(platesTest, 'const validPlate = (n: number) => ({ num: `Test num ${n}` })', 'const validPlate = (n: number) => ({ num: `A-${n}` })')
  const plateAdapted = JSON.parse(cli('check').stdout)
  ok(plateRule.errors.some((e) => e.check === 'tests' && e.file?.includes('plates.test.ts')) && plateAdapted.ok, `a plate format the values miss fails the tests, and changing validPlate() alone makes them pass (${JSON.stringify(plateAdapted.errors.map((e) => e.message))})`)
  writeFileSync(platesApi, platesApiOriginal)
  writeFileSync(platesTest, platesTestOriginal)

  // A public route that hands a SHARED table (no owner) to visitors is a leak too, unless app/db marks it public-read.
  const dumpFile = join(app, 'app', 'api', 'platedump.ts')
  writeFileSync(dumpFile, "// crmrails:public\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { plates } from '../db/schema'\nexport const plateDumpRoutes = new Hono().get('/', async (c) => c.json(await db.select().from(plates)))\n")
  const indexFile = join(app, 'app', 'api', 'index.ts')
  const indexOriginal = readFileSync(indexFile, 'utf8')
  writeFileSync(indexFile, indexOriginal.replace('// crmrails:imports', "import { plateDumpRoutes } from './platedump'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/platedump', plateDumpRoutes)\n  // crmrails:routes"))
  const sharedLeak = JSON.parse(cli('check').stdout)
  ok(sharedLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/platedump.ts' && e.message.includes('plates') && e.fix.includes('crmrails:public-read: plates')), `a public GET returning a shared table is flagged (${JSON.stringify(sharedLeak.errors.map((e) => e.message))})`)
  const platesDb = join(app, 'app', 'db', 'plates.ts')
  const platesOriginal = readFileSync(platesDb, 'utf8')
  writeFileSync(platesDb, '// crmrails:public-read: plates\n' + platesOriginal)
  const marked = JSON.parse(cli('check').stdout)
  ok(!marked.errors.some((e) => e.file === 'app/api/platedump.ts'), `marking the table public-read clears it (${JSON.stringify(marked.errors.map((e) => e.message))})`)
  writeFileSync(platesDb, platesOriginal)
  writeFileSync(indexFile, indexOriginal)
  rmSync(dumpFile)

  // A public lookup by one ordinary column (?num=) hands out a private row; it also needs a rate limit.
  const findFile = join(app, 'app', 'api', 'platefind.ts')
  const findCode = (limited) =>
    "// crmrails:public\nimport { Hono } from 'hono'\nimport { eq } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { plates } from '../db/schema'\nimport { rateLimit } from './_guard'\n" +
    `export const plateFindRoutes = new Hono().get('/', ${limited ? "rateLimit({ max: 30, windowSec: 60 }), " : ''}async (c) => c.json(await db.select().from(plates).where(eq(plates.num, String(c.req.query('num'))))))\n`
  writeFileSync(indexFile, indexOriginal.replace('// crmrails:imports', "import { plateFindRoutes } from './platefind'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/platefind', plateFindRoutes)\n  // crmrails:routes"))
  writeFileSync(findFile, findCode(true))
  const lookupLeak = JSON.parse(cli('check').stdout)
  ok(lookupLeak.errors.some((e) => e.file === 'app/api/platefind.ts' && e.check === 'ownership'), `a public lookup by one ordinary query parameter is flagged (${JSON.stringify(lookupLeak.errors.map((e) => e.message))})`)
  writeFileSync(findFile, findCode(false))
  const noLimit = JSON.parse(cli('check').stdout)
  ok(noLimit.errors.some((e) => e.file === 'app/api/platefind.ts' && e.check === 'auth' && e.message.includes('rate limit')), `a public GET that looks rows up needs a rate limit (${JSON.stringify(noLimit.errors.map((e) => e.message))})`)
  // The parameter is named differently from the column (?number= read into the id): the probe reads the name from the file.
  writeFileSync(findFile, findCode(true).replace("eq(plates.num, String(c.req.query('num')))", "eq(plates.id, Number(c.req.query('number')))"))
  const renamedLeak = JSON.parse(cli('check').stdout)
  ok(renamedLeak.errors.some((e) => e.file === 'app/api/platefind.ts' && e.check === 'ownership'), `a public lookup whose parameter name differs from the column is flagged (${JSON.stringify(renamedLeak.errors.map((e) => e.message))})`)
  writeFileSync(findFile, findCode(true).replace("eq(plates.num, String(c.req.query('num')))", "and(eq(plates.id, Number(c.req.query('number'))), eq(plates.num, String(c.req.query('code'))))").replace("import { eq }", "import { and, eq }"))
  const withCode = JSON.parse(cli('check').stdout)
  ok(!withCode.errors.some((e) => e.file === 'app/api/platefind.ts' && e.check === 'ownership'), `a lookup that also needs a secret code stays green (${JSON.stringify(withCode.errors.map((e) => e.message))})`)
  rmSync(findFile)

  // A hand-written action on a shared table must not let manager B change manager A's row.
  const touchFile = join(app, 'app', 'api', 'platetouch.ts')
  writeFileSync(touchFile, "import { Hono } from 'hono'\nimport { eq } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { plates } from '../db/schema'\nimport { requireUser, type Env } from './_guard'\nexport const plateTouchRoutes = new Hono<Env>().use('*', requireUser).post('/:id/touch', async (c) => {\n  await db.update(plates).set({ num: 'touched-' + c.req.param('id') }).where(eq(plates.id, Number(c.req.param('id'))))\n  return c.json({ ok: true })\n})\n")
  writeFileSync(indexFile, indexOriginal.replace('// crmrails:imports', "import { plateTouchRoutes } from './platetouch'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/platetouch', plateTouchRoutes)\n  // crmrails:routes"))
  const touched = JSON.parse(cli('check').stdout)
  ok(touched.errors.some((e) => e.file === 'app/api/platetouch.ts' && e.message.includes('manager A created')), `a hand-written action that edits another manager's shared row is flagged (${JSON.stringify(touched.errors.map((e) => e.message))})`)
  writeFileSync(platesDb, '// crmrails:team-edit: plates\n' + platesOriginal)
  const teamEdit = JSON.parse(cli('check').stdout)
  ok(!teamEdit.errors.some((e) => e.file === 'app/api/platetouch.ts'), `marking the table team-edit clears it (${JSON.stringify(teamEdit.errors.map((e) => e.message))})`)
  writeFileSync(platesDb, platesOriginal)
  writeFileSync(indexFile, indexOriginal)
  rmSync(touchFile)

  const redoSql = cli('db', '--redo')
  ok(redoSql.status === 0 && redoSql.stdout.includes('CREATE TABLE') && redoSql.stdout.includes('-- drizzle/'), `crmrails db prints the SQL of the migration it wrote (${redoSql.stdout.slice(0, 120)})`)

  // A public form on a generated entity; visitors in tests get their own IP, one fixed IP still hits the limit.
  const addJoin = cli('add', 'form', 'contacts', 'name', 'email', '--path', 'join-us', '--title', 'Join us')
  ok(addJoin.status === 0 && existsSync(join(app, 'app', 'api', 'form-join-us.ts')), `add form contacts --path join-us (${(addJoin.stderr || '').trim()})`)
  ok(cli('add', 'form', 'cars').status !== 0, 'add form refuses an entity that needs a parent row')
  writeFileSync(
    join(app, 'app', 'test', 'visitors.test.ts'),
    "import { expect, test } from 'bun:test'\nimport { anon } from './harness'\n\ntest('20 visitors send the form', async () => {\n  for (let i = 0; i < 20; i++) expect((await anon().request('POST', '/forms/join-us', { name: `V${i}`, email: `v${i}@example.com` })).status).toBe(200)\n})\n\ntest('one IP is rate-limited', async () => {\n  let last = 0\n  for (let i = 0; i < 6; i++) last = (await anon({ ip: '1.1.1.1' }).request('POST', '/forms/join-us', { name: 'Same', email: 'same@example.com' })).status\n  expect(last).toBe(429)\n})\n",
  )
  const visitors = JSON.parse(cli('check').stdout)
  ok(visitors.ok, `20 anon() form posts pass without 429, anon({ ip }) repeated gets 429 (${JSON.stringify(visitors.errors)})`)
  rmSync(join(app, 'app', 'test', 'visitors.test.ts'))

  // /api/users/names is a protected route the probe calls.
  const usersApi = join(app, 'app', 'api', 'users.ts')
  const usersOriginal = readFileSync(usersApi, 'utf8')
  writeFileSync(usersApi, usersOriginal.replace(".get('/names', requireUser, ", ".get('/names', "))
  const namesOpen = JSON.parse(cli('check').stdout)
  ok(namesOpen.errors.some((e) => e.check === 'access' && e.file === 'app/api/users.ts' && e.message.includes('/users/names')), `the probe calls GET /users/names and flags it without requireUser (${JSON.stringify(namesOpen.errors.map((e) => e.message))})`)
  writeFileSync(usersApi, usersOriginal)

  await startServer()
  await admin('POST', '/auth/login', { email: 'admin@example.com', password: 'secret123' })
  await mgr('POST', '/auth/login', { email: 'mgr@example.com', password: 'secret123' })
  await mgr2('POST', '/auth/login', { email: 'mgr2@example.com', password: 'secret123' })
  const mgrId = (await admin('GET', '/users')).body.find((u) => u.email === 'mgr@example.com').id

  const visit = await mgr('POST', '/visits', { startsAt: '2026-05-01T10:30', contactId: mgrContact.id })
  const visitBack = (await mgr('GET', `/visits/${visit.body.id}`)).body
  ok(visit.status === 200 && new Date(visitBack.startsAt).getTime() === new Date('2026-05-01T10:30').getTime(), `a datetime keeps the instant it was given (${JSON.stringify(visitBack)})`)

  ok((await mgr('POST', '/vehicles', { vin: 'VIN-1', contactId: mgrContact.id })).status === 200, 'a manager adds a vehicle')
  const dupe = await mgr('POST', '/vehicles', { vin: 'VIN-1', contactId: mgrContact.id })
  ok(dupe.status === 409 && dupe.body.error === 'vin already exists', `the same manager gets 409 on the same VIN (${JSON.stringify(dupe.body)})`)
  const olga2 = (await mgr2('POST', '/contacts', { name: 'Olga Two' })).body
  ok((await mgr2('POST', '/vehicles', { vin: 'VIN-1', contactId: olga2.id })).status === 200, "another manager stores the same VIN: unique per owner, no signal about others' data")
  ok((await mgr('POST', '/plates', { num: 'A-1' })).status === 200 && (await mgr2('POST', '/plates', { num: 'A-1' })).status === 409, 'on a --shared table a duplicate is refused for everyone')
  ok((await mgr('POST', '/frames', { vin: 'WVWZZZ1JZXW000001', contactId: mgrContact.id })).status === 200, 'a manager adds a frame with a VIN')
  const globalDupe = await mgr2('POST', '/frames', { vin: 'WVWZZZ1JZXW000001', contactId: olga2.id })
  ok(globalDupe.status === 409 && JSON.stringify(globalDupe.body) === JSON.stringify({ error: 'vin already exists' }), `:unique:global refuses another manager's duplicate and names only the field (${JSON.stringify(globalDupe.body)})`)

  const byAdmin = (await admin('POST', '/vehicles', { vin: 'ADM-1', contactId: mgrContact.id })).body
  ok(byAdmin.ownerId === mgrId, `a vehicle an admin adds to a manager's contact belongs to that manager (${byAdmin.ownerId} vs ${mgrId})`)
  ok((await mgr('GET', '/vehicles')).body.rows.some((v) => v.id === byAdmin.id) && (await mgr('GET', `/vehicles/${byAdmin.id}`)).status === 200, 'that manager sees it in the list and on its page')
  ok((await mgr2('GET', `/vehicles/${byAdmin.id}`)).status === 404, 'another manager gets 404 on it')
  const ticket = (await admin('POST', '/tickets', { subject: 'Broken', contactId: mgrContact.id })).body
  ok(ticket.ownerId === mgrId && (await mgr('GET', '/tickets')).body.rows.some((t) => t.id === ticket.id) && (await mgr2('GET', `/tickets/${ticket.id}`)).status === 404, `a ticket an admin adds through a required link (not --parent) belongs to the contact's manager (${JSON.stringify(ticket)})`)
  const memo = (await admin('POST', '/memos', { contactId: mgrContact.id })).body
  ok(memo.ownerId !== mgrId && (await mgr('GET', `/memos/${memo.id}`)).status === 404, `with --owner-from creator the admin's memo stays the admin's (${JSON.stringify(memo)})`)

  const bolt = (await admin('POST', '/tools', { title: 'Bolt', state: 'new' })).body
  const move = await admin('POST', '/moves', { qty: 2, toolId: bolt.id })
  ok(move.status === 200, `a ledger row is added (${JSON.stringify(move.body)})`)
  ok((await admin('PATCH', `/moves/${move.body.id}`, { qty: 5 })).status === 404 && (await admin('DELETE', `/moves/${move.body.id}`)).status === 404, 'PATCH and DELETE on a ledger row answer 404')
  ok((await admin('POST', '/moves', { qty: 0, toolId: bolt.id })).status === 400, 'a ledger quantity of 0 answers 400')
  ok((await admin('POST', '/moves', { qty: 9007199254740991, toolId: bolt.id })).status === 400, 'a huge quantity answers 400, so sums cannot overflow')

  const names = await mgr('GET', '/users/names')
  ok(names.status === 200 && names.body.length >= 3 && names.body.every((u) => Object.keys(u).sort().join() === 'id,name'), `a manager gets the team's ids and names only (${JSON.stringify(names.body)})`)
  ok((await mgr('GET', '/users')).status === 403, 'the rest of /api/users stays admin-only')
  await stopServer()
}

// ---- crmrails ship to a local: target, rollback of code and data, backups, undo with the database ----
async function shipSection() {
  const base = join(work, 'ship')
  mkdirSync(base, { recursive: true })
  const sapp = join(base, 'app')
  const srv = join(base, 'srv')
  // Postgres: pg_dump, pg_restore and psql of the smoke cluster on PATH (ship runs them on the "server").
  const shipEnv = PG ? { ...process.env, PATH: `${PG_BIN}:${process.env.PATH}` } : process.env
  const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8', env: shipEnv })
  const sh = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  ok(createSync(['app', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create the crm example for deploys')
  // Postgres: the "server" database is a database of the smoke cluster, given in .env.production as for a managed one.
  if (PG) writeFileSync(join(sapp, '.env.production'), `DATABASE_URL=${pgUrl(join(srv, 'shared'))}\n`)
  const ext = PG ? 'dump' : 'db'
  const SPORT = await freePort()
  const live = session(SPORT)
  const health = async () => (await fetchAgain(`http://127.0.0.1:${SPORT}/api/health`)).json()
  const liveDb = join(srv, 'shared', 'data.db')
  const contactsState = () => sqlite(liveDb, "(db) => { const rows = db.query('SELECT * FROM contacts ORDER BY id').all(); return { n: rows.length, hash: new Bun.CryptoHasher('sha256').update(JSON.stringify(rows)).digest('hex') } }")
  const journal = () => JSON.parse(readFileSync(join(sapp, 'drizzle', 'meta', '_journal.json'), 'utf8')).entries.length

  const init = scli('ship', 'init', `local:${srv}`, '--port', String(SPORT))
  const unit = existsSync(join(srv, 'etc', 'crmrails-app.service')) ? readFileSync(join(srv, 'etc', 'crmrails-app.service'), 'utf8') : ''
  ok(
    init.status === 0 && sh(init).ok && ['releases', 'shared', 'backups', 'bin/svc'].every((p) => existsSync(join(srv, p))) && (PG ? !unit.includes('DATABASE_PATH=') && unit.includes(`EnvironmentFile=-${srv}/shared/database.env`) : unit.includes(`DATABASE_PATH=${srv}/shared/data.db`)) && unit.includes('EnvironmentFile='),
    `ship init local:<dir> creates the folders, bin/svc and the systemd unit${init.status === 0 ? '' : ` (${init.stdout.slice(-300)}${init.stderr.slice(-300)})`}`,
  )
  // With a domain, Caddy on the server is the only way in: the unit has the app listen on 127.0.0.1 only (HOST), and a
  // HOST in .env.production cannot undo it. Without a domain the app answers on its port and trusts no forwarding header.
  {
    const plan = await import(pathToFileURL(join(ROOT, 'src', 'deploy', 'plan.mjs')).href)
    const target = { app: 'smoke', dir: '/srv/smoke', port: 3000, keep: 14, db: 'sqlite', local: false }
    const unitOf = (script) => script.slice(script.indexOf('[Unit]\nDescription=crmrails app'), script.indexOf('CRMRAILS_EOF', script.indexOf('[Unit]\nDescription=crmrails app')))
    const withDomain = unitOf(plan.setupScript({ ...target, domain: 'crm.example.test' }))
    const bare = unitOf(plan.setupScript({ ...target, domain: null }))
    ok(
      withDomain.includes('Environment=HOST=127.0.0.1\n') && !bare.includes('HOST=') && !unit.includes('HOST=') && plan.RESERVED_ENV.includes('HOST'),
      `ship init with a domain has the app listen on 127.0.0.1 only, behind Caddy; without one on every address (${JSON.stringify({ withDomain: withDomain.slice(-200), bare: bare.slice(-120) })})`,
    )
  }
  try {
    const r1 = sh(scli('ship'))
    const h1 = await health().catch(() => ({}))
    ok(r1.ok && r1.release && h1.release === r1.release && h1.migrations === journal(), `ship on a fresh app: ok, /api/health serves the release with every migration (${JSON.stringify({ r1, h1 })})`)

    // The first admin of a deployed app: only with the setup code ship wrote to .env.production and printed.
    const code = setupCodeOf(sapp)
    const thief = await live('POST', '/auth/setup', { email: 'thief@example.com', password: 'secret123', name: 'Thief' })
    const wrong = await live('POST', '/auth/setup', { email: 'thief@example.com', password: 'secret123', name: 'Thief', setupCode: 'guess' })
    const asks = (await live('GET', '/auth/me')).body
    const made = await live('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss', setupCode: code })
    ok(code && r1.firstAdmin?.includes(`/#/?setup=${code}`) && readFileSync(join(srv, 'shared', '.env'), 'utf8').includes(`SETUP_CODE=${code}`) && thief.status === 403 && wrong.status === 403 && asks.needsSetup && asks.setupCode === true && made.status === 200, `a deployed app makes its first admin only with the setup code ship printed (${JSON.stringify({ code: !!code, firstAdmin: r1.firstAdmin, thief: thief.status, wrong: wrong.status, asks, made: made.status })})`)
    for (const name of ['One', 'Two', 'Three']) await live('POST', '/contacts', { name })
    const r2 = sh(scli('ship'))
    ok(r2.ok && r2.release && r2.release !== r1.release && (await health()).release === r2.release, `a second ship deploys a new release (${JSON.stringify(r2)})`)
    ok((await live('GET', '/contacts')).body.total === 3 && existsSync(join(srv, 'backups', `pre-${r2.release}.${ext}`)), `the data survives the deploy and backups/pre-<id>.${ext} was written`)
    const modeOf = (f) => (statSync(f).mode & 0o777).toString(8)
    ok(modeOf(join(srv, 'backups', `pre-${r2.release}.${ext}`)) === '600', `the copy before a deploy is readable by its owner only (mode ${modeOf(join(srv, 'backups', `pre-${r2.release}.${ext}`))})`)

    // A broken type stops the deploy before anything is uploaded.
    const homePath = join(sapp, 'app', 'ui', 'pages', 'Home.tsx')
    const home = readFileSync(homePath, 'utf8')
    writeFileSync(homePath, home.replace('export function Home() {', "export function Home() {\n  const broken: number = 'text'\n  void broken"))
    const releasesBefore = readdirSync(join(srv, 'releases')).length
    const snapsBefore = readdirSync(join(sapp, '.crmrails', 'snapshots')).length
    const broken = scli('ship')
    const rb = sh(broken)
    ok(broken.status === 1 && rb.step === 'check' && rb.errors?.some((e) => e.check === 'types') && readdirSync(join(srv, 'releases')).length === releasesBefore && readdirSync(join(sapp, '.crmrails', 'snapshots')).length === snapsBefore, `a type error stops ship at the check: nothing uploaded, no snapshot (${JSON.stringify(rb).slice(0, 300)})`)
    writeFileSync(homePath, home)

    // A real failure: a unique index that the live data breaks. The check passes (one row per table); the server does not start.
    await live('POST', '/contacts', { name: 'Dup A', email: 'dup@example.com' })
    await live('POST', '/contacts', { name: 'Dup B', email: 'dup@example.com' })
    const before = contactsState()
    const crmDb = join(sapp, 'app', 'db', 'contacts.ts')
    const crmOriginal = readFileSync(crmDb, 'utf8')
    writeFileSync(crmDb, crmOriginal.replace(/(import \{[^}]*?)\s*\} from 'drizzle-orm\/(sqlite|pg)-core'/, "$1, uniqueIndex } from 'drizzle-orm/$2-core'"))
    edit(crmDb, "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId)],", "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId), uniqueIndex('contacts_email').on(t.email)],")
    const idxDb = scli('db')
    ok(idxDb.status === 0 && sh(scli('check')).ok, `the unique index migration is created and check passes (${idxDb.stdout.trim().slice(0, 200)})`)
    const r3 = sh(scli('ship'))
    const h3 = await health().catch(() => ({}))
    const after = contactsState()
    ok(r3.ok === false && r3.rolledBack === true && r3.step === 'health' && h3.release === r2.release, `the failed release is rolled back by itself (${JSON.stringify({ ...r3, logTail: r3.logTail?.slice(-3) })} health ${JSON.stringify(h3)})`)
    ok(after.n === before.n && after.hash === before.hash && Array.isArray(r3.logTail) && r3.logTail.length > 0, `the live data is exactly as before, and the log tail explains why (${JSON.stringify({ before, after })})`)
    writeFileSync(crmDb, crmOriginal)
    ok(scli('db', '--redo').status === 0, 'db --redo drops the unapplied unique-index migration')

    // Backups: keep the newest KEEP; --pull copies the newest off the server.
    const bk = join(base, 'bk')
    for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
      spawnSync('bun', ['deploy/backup.ts'], { cwd: sapp, encoding: 'utf8', env: { ...shipEnv, BACKUP_DATE: day, KEEP: '2', BACKUP_DIR: bk, ...(PG ? { DATABASE_URL: pgUrl(join(srv, 'shared')) } : { DATABASE_PATH: liveDb }) } })
    }
    const kept = existsSync(bk) ? readdirSync(bk).filter((f) => f.startsWith('db-') && f.endsWith(`.${ext}`)).sort() : []
    ok(kept.join() === `db-2026-01-03.${ext},db-2026-01-04.${ext}`, `backup.ts with KEEP=2 keeps the newest two (${kept.join()})`)
    // Without BACKUP_DATE: the UTC time to the minute, so two backups of one day are two files, in order; mode 600.
    const bk2 = join(base, 'bk2')
    const backupNow = (at) => spawnSync('bun', ['deploy/backup.ts'], { cwd: sapp, encoding: 'utf8', env: { ...shipEnv, KEEP: '5', BACKUP_DIR: bk2, ...(at ? { BACKUP_DATE: at } : {}), ...(PG ? { DATABASE_URL: pgUrl(join(srv, 'shared')) } : { DATABASE_PATH: liveDb }) } })
    const plain = backupNow()
    backupNow('2026-01-04T0900Z')
    backupNow('2026-01-04T1730Z')
    const timed = readdirSync(bk2).filter((f) => f.startsWith('db-')).sort()
    const listed = JSON.parse(spawnSync('bun', ['deploy/restore.ts', '--list'], { cwd: sapp, encoding: 'utf8', env: { ...shipEnv, BACKUP_DIR: bk2 } }).stdout.trim().split('\n').pop() || '{}')
    ok(plain.status === 0 && timed.length === 3 && new RegExp(`^db-\\d{4}-\\d\\d-\\d\\dT\\d{4}Z\\.${ext}$`).test(timed[2]) && timed[0] === `db-2026-01-04T0900Z.${ext}` && timed[1] === `db-2026-01-04T1730Z.${ext}` && timed.every((f) => modeOf(join(bk2, f)) === '600') && JSON.stringify(listed.here?.filter((f) => f.startsWith('db-'))) === JSON.stringify(timed), `backup names carry the UTC time (two the same day are two files), restore --list shows them in order, each readable by its owner only (${JSON.stringify({ timed, modes: timed.map((f) => modeOf(join(bk2, f))), listed: listed.here })})`)
    const pulled = sh(scli('ship', 'backup', '--pull'))
    ok(pulled.ok && pulled.pulled?.some((f) => f.startsWith('.crmrails/backups/db-')) && pulled.pulled.every((f) => existsSync(join(sapp, f))), `ship backup --pull copies the newest backup to .crmrails/backups (${JSON.stringify(pulled)})`)

    // Manual rollback: code only, then code and data.
    const r4 = sh(scli('ship'))
    ok(r4.ok, `ship again after removing the index (${JSON.stringify(r4).slice(0, 300)})`)
    await live('POST', '/contacts', { name: 'After deploy' })
    const beforeRollback = contactsState()
    const back1 = sh(scli('ship', 'rollback'))
    ok(back1.ok && back1.release === r2.release && (await health()).release === r2.release && contactsState().hash === beforeRollback.hash, `ship rollback returns to the previous release and keeps the data (${JSON.stringify(back1)})`)
    const preR2File = join(srv, 'backups', `pre-${r2.release}.${ext}`)
    // Postgres: the dump is loaded into a database of its own to be read.
    if (PG) spawnSync(join(PG_BIN, 'pg_restore'), ['--no-owner', '--dbname', pgUrl(join(base, 'pre-r2')), preR2File], { encoding: 'utf8' })
    const preR2 = sqlite(PG ? join(base, 'pre-r2', 'data.db') : preR2File, "(db) => { const rows = db.query('SELECT * FROM contacts ORDER BY id').all(); return { n: rows.length, hash: new Bun.CryptoHasher('sha256').update(JSON.stringify(rows)).digest('hex') } }")
    const back2 = sh(scli('ship', 'rollback', '--data'))
    const afterData = contactsState()
    ok(back2.ok && back2.release === r1.release && (await health()).release === r1.release && afterData.hash === preR2.hash && afterData.n === 3 && back2.data.includes('gone'), `ship rollback --data also puts back the data from before that deploy (${JSON.stringify({ back2, afterData, preR2 })})`)
    const status = sh(scli('ship', 'status'))
    ok(status.ok && status.current === r1.release && status.running === true && status.health?.release === r1.release, `ship status (${JSON.stringify(status).slice(0, 200)})`)
  } finally {
    spawnSync(join(srv, 'bin', 'svc'), ['stop'])
  }

  // A dry run against a real-looking server connects to nothing (no ssh on PATH).
  const dryInit = scli('ship', 'init', 'root@203.0.113.1', '--name', 'vps', '--domain', 'crm.example.com', '--dry-run')
  const dry = spawnSync(process.execPath, [CLI, 'ship', '--name', 'vps', '--dry-run'], { cwd: sapp, encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } })
  ok(dryInit.status === 0 && dry.status === 0 && dry.stdout.includes('BatchMode=yes') && dry.stdout.includes('install --production --frozen-lockfile') && dry.stdout.includes('root@203.0.113.1'), `ship --dry-run prints the ssh command and the scripts without ssh on PATH (${dry.stderr.slice(-300)})`)

  // What ship says about the first account follows app/api/auth.ts: the setup-code link only when /setup asks for it; an
  // earlier first-admin form that does not gets a warning to upgrade; a tenants app's open sign-up is said to be by design.
  {
    const authPath = join(sapp, 'app', 'api', 'auth.ts')
    const fresh = readFileSync(authPath, 'utf8')
    const said = (name, auth) => {
      writeFileSync(authPath, auth)
      try {
        const r = scli('ship', 'init', 'root@203.0.113.2', '--name', name, '--dry-run')
        return { status: r.status, steps: sh(r).steps ?? [] }
      } finally {
        writeFileSync(authPath, fresh)
      }
    }
    const withCode = said('vps-code', fresh)
    const older = said('vps-old', genFixesBefore010('app/api/auth.ts', fresh))
    const open = said('vps-open', readFileSync(join(ROOT, 'template', 'tenants', 'base', 'app', 'api', 'auth.ts'), 'utf8'))
    // setupCodeOk still in the file, but the setup route no longer calls it: no link either.
    const uncalled = said('vps-uncalled', swapAll(fresh, [["    if (!setupCodeOk(c.req.valid('json').setupCode)) throw new HTTPException(403, { message: 'the setup code is wrong' })\n", '']], 'app/api/auth.ts'))
    const link = (r) => r.steps.some((x) => x.includes('/#/?setup='))
    ok(withCode.status === 0 && link(withCode), `ship init prints the setup-code link of the first admin when /setup asks for the code (${JSON.stringify(withCode.steps).slice(-300)})`)
    ok(older.status === 0 && !link(older) && older.steps.some((x) => x.startsWith('warning: ') && x.includes('does not ask for the setup code') && x.includes('bunx crmrails upgrade')), `an app whose first-admin form does not ask for the setup code gets no link, but a warning to run crmrails upgrade (${JSON.stringify(older.steps).slice(-400)})`)
    ok(uncalled.status === 0 && !link(uncalled) && uncalled.steps.some((x) => x.startsWith('warning: ') && x.includes('does not ask for the setup code')), `a setup route that no longer calls setupCodeOk (the function still in auth.ts) gets the warning, not the link (${JSON.stringify(uncalled.steps).slice(-300)})`)
    ok(open.status === 0 && !link(open) && open.steps.some((x) => x.includes('sign-up is open by design')), `a tenants app (open sign-up) gets no setup-code link: its sign-up is open by design (${JSON.stringify(open.steps).slice(-300)})`)
  }

  // undo restores the local database too (the add entity snapshot came after the contact was entered). Postgres: the
  // snapshot is a pg_dump, and the replaced database is kept as one (loaded into a database of its own to be read).
  const DPORT = await freePort()
  const dev = session(DPORT)
  const localDb = join(sapp, 'data.db')
  await startServer({}, { cwd: sapp, port: DPORT })
  const devSetup = await dev('POST', '/auth/setup', { email: 'dev@example.com', password: 'secret123', name: 'Dev' })
  ok(devSetup.status === 200 && !!setupCodeOf(sapp), `on this computer (bun server.ts, no SETUP_CODE in .env) the first admin needs no setup code (${devSetup.status})`)
  await stopServer()
  ok(scli('snapshot').stdout.includes('database'), 'snapshot includes the database')
  await startServer({}, { cwd: sapp, port: DPORT })
  await dev('POST', '/auth/login', { email: 'dev@example.com', password: 'secret123' })
  await dev('POST', '/contacts', { name: 'Undo me' })
  await stopServer()
  ok(scli('add', 'entity', 'cars', 'make:text!').status === 0, 'add entity cars (takes its own snapshot)')
  await startServer({}, { cwd: sapp, port: DPORT })
  await stopServer()
  const tableList = PG ? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'" : "SELECT name FROM sqlite_master WHERE type = 'table'"
  const tables = (file = localDb) => sqlite(file, `(db) => db.query(${JSON.stringify(tableList)}).all().map((r) => r.name)`)
  const undoMe = (file) => sqlite(file, "(db) => db.query(\"SELECT count(*) AS n FROM contacts WHERE name = 'Undo me'\").get().n")
  ok(tables().includes('cars'), 'the cars migration was applied to data.db')
  const undo1 = scli('undo')
  const undone = existsSync(join(sapp, '.crmrails', 'undone')) ? readdirSync(join(sapp, '.crmrails', 'undone')) : []
  let keptDb = undone.length ? join(sapp, '.crmrails', 'undone', undone[0], PG ? 'data.dump' : 'data.db') : ''
  if (PG && keptDb && existsSync(keptDb)) {
    spawnSync(join(PG_BIN, 'pg_restore'), ['--no-owner', '--dbname', pgUrl(join(base, 'kept')), keptDb], { encoding: 'utf8' })
    keptDb = join(base, 'kept', 'data.db')
  }
  ok(undo1.status === 0 && !existsSync(join(sapp, 'app', 'db', 'cars.ts')) && !tables().includes('cars') && undo1.stdout.includes('database restored'), `undo removes the code and the applied table (${undo1.stdout.trim()})`)
  ok(keptDb && (PG || existsSync(keptDb)) && tables(keptDb).includes('cars') && undoMe(keptDb) === 1, 'the replaced database is kept in .crmrails/undone/<time>/ with the table and the contact')
  const refused = scli('undo')
  ok(refused.status !== 0 && refused.stdout.includes('Contacts (1 added)') && undoMe(localDb) === 1, `undo again would lose the contact added after the manual snapshot, so it refuses and says so (${refused.stdout.trim().split('\n')[0]})`)
  const undo2 = scli('undo', '--force')
  ok(undo2.status === 0 && undoMe(localDb) === 0, `undo --force returns to the manual snapshot, before the contact (${undo2.stdout.trim()})`)
  scli('snapshot')
  sqlite(localDb, `(db) => db.run("INSERT INTO contacts (name, owner_id, created_at) VALUES ('Kept', 1, ${PG ? 'now()' : '0'})")`)
  const undoCode = scli('undo', '--code')
  ok(undoCode.status === 0 && undoCode.stdout.includes('not touched') && sqlite(localDb, "(db) => db.query(\"SELECT count(*) AS n FROM contacts WHERE name = 'Kept'\").get().n") === 1, 'undo --code leaves the database alone')
}

// ---- deploys for beginners: the Dockerfile, ship fly (fake flyctl), backups in an S3 bucket (fake S3), provider init ----

/** Start one of the fake services in scripts/ and wait until `probe` answers. */
async function startFake(script, port, env, probe) {
  const child = spawn('node', [join(ROOT, 'scripts', script), String(port)], { env: { ...process.env, ...env }, stdio: 'ignore' })
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}${probe}`)).ok) return child
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  child.kill()
  throw new Error(`${script} did not start`)
}

/** The S3 settings of .env.production for the fake bucket at `port`. */
function s3Env(port, extra = '') {
  return `BACKUP_S3_BUCKET=smoke-backups\nBACKUP_S3_ENDPOINT=http://127.0.0.1:${port}\nBACKUP_S3_REGION=auto\nBACKUP_S3_ACCESS_KEY_ID=smoke-key\nBACKUP_S3_SECRET_ACCESS_KEY=smoke-secret-value\n${extra}`
}
/** The fake bucket's key (scripts/fake-s3.mjs), the same as in s3Env. */
function s3FakeEnv() {
  return { FAKE_S3_KEY: 'smoke-key', FAKE_S3_SECRET: 'smoke-secret-value' }
}
function contactNames(body) {
  return (body?.rows ?? []).map((r) => r.name).sort().join(',')
}

async function dockerSection() {
  const base = join(work, 'docker')
  mkdirSync(base, { recursive: true })
  const dapp = join(base, 'dk')
  ok(createSync(['dk'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for the Dockerfile')
  const dockerfile = readFileSync(join(dapp, 'Dockerfile'), 'utf8')
  const ignore = existsSync(join(dapp, '.dockerignore')) ? readFileSync(join(dapp, '.dockerignore'), 'utf8') : ''
  ok(
    /^FROM oven\/bun:1-slim/m.test(dockerfile) && /^VOLUME \/data$/m.test(dockerfile) && dockerfile.includes('UPLOADS_DIR=/data/uploads') && (PG ? dockerfile.includes('DATABASE_URL=pglite:/data/data.pglite') && dockerfile.includes('postgresql-client-17') : dockerfile.includes('DATABASE_PATH=/data/data.db')) && dockerfile.includes('deploy/entrypoint.sh') && ['.env*', 'data.db*', 'node_modules'].every((l) => ignore.split('\n').includes(l)) && ['entrypoint.sh', 'start.ts', 'health.ts', 'restore.ts', 's3.ts'].every((f) => existsSync(join(dapp, 'deploy', f))),
    'a new app has a Dockerfile (oven/bun slim, data on the volume /data, not root) and a .dockerignore that keeps secrets and local data out',
  )
  const dcli = (env, ...args) => spawnSync('node', [CLI, ...args], { cwd: dapp, encoding: 'utf8', env: { ...process.env, ...env } })

  // The guard: break each rule on purpose, check fails with a fix, then put it back.
  const dockerErr = (r) => JSON.parse(r.stdout).errors.filter((e) => e.check === 'docker')
  const breaks = [
    ['.dockerignore', ignore, ignore.replace('.env*\n', ''), '.env*'],
    ['Dockerfile', dockerfile, dockerfile.replace('UPLOADS_DIR=/data/uploads', 'UPLOADS_DIR=/app/uploads'), 'not on the volume'],
    ['Dockerfile', dockerfile, dockerfile.replace('ENTRYPOINT ["sh", "/app/deploy/entrypoint.sh"]\n', '') + 'USER root\n', 'as root'],
    ['Dockerfile', dockerfile, dockerfile.replace('COPY . .', 'COPY . .\nCOPY .env.production .env'), 'copies a .env'],
    ['fly.toml', null, 'app = "x"\n[[mounts]]\n  source = "data"\n  destination = "/data"\n[http_service]\n  auto_stop_machines = "stop"\n  min_machines_running = 0\n', 'reminders and jobs would not run'],
    ['fly.toml', null, 'app = "x"\n[http_service]\n  auto_stop_machines = "off"\n  min_machines_running = 2\n', 'more than one machine'],
  ]
  for (const [file, original, broken, expect] of breaks) {
    writeFileSync(join(dapp, file), broken)
    const errs = dockerErr(dcli({}, 'check'))
    ok(errs.some((e) => e.file === file && (e.message + e.fix).includes(expect) && e.fix), `check fails when ${file} breaks a deploy rule (${expect}): ${JSON.stringify(errs).slice(0, 300)}`)
    if (original === null) rmSync(join(dapp, file))
    else writeFileSync(join(dapp, file), original)
  }
  const clean = JSON.parse(dcli({}, 'check').stdout)
  ok(clean.ok, `check passes again with the files as crmrails wrote them (${JSON.stringify(clean.errors).slice(0, 200)})`)

  // Visitors' addresses in a container: the Dockerfile trusts no forwarding header. With TRUST_PROXY=10.0.0.0/8 set (the
  // host's environment), each visitor behind a proxy in 10.x counts on its own; unset, they share the proxy's one address
  // and the app leaves one warning in the error log; a public peer's X-Forwarded-For is never read.
  ok(!dockerfile.includes('ENV TRUST_PROXY') && dockerfile.includes('# No TRUST_PROXY here:'), `a new app's Dockerfile sets no TRUST_PROXY (${(dockerfile.match(/^ENV TRUST_PROXY=.*$/m) ?? ['none'])[0]})`)
  const bucket = (trust) =>
    spawnSync('bun', ['-e', `import { Hono } from 'hono'
import { runMigrations, db } from './app/db/client'
import { appErrors } from './app/db/schema'
import { and, eq } from 'drizzle-orm'
await runMigrations()
await db.delete(appErrors).where(eq(appErrors.place, 'TRUST_PROXY'))
const { clientIp, rateLimit } = await import('./app/api/_guard.ts')
const app = new Hono().post('/x', rateLimit({ max: 2, windowSec: 60 }), (c) => c.text('ok'))
const hit = async (peer, xff) => (await app.request('/x', { method: 'POST', headers: xff ? { 'x-forwarded-for': xff } : {} }, { ip: peer })).status
const out = []
for (const xff of ['198.51.100.1', '198.51.100.1', '198.51.100.1', '198.51.100.2', '198.51.100.3']) out.push(await hit('10.1.2.3', xff))
const ip = (peer, xff) => clientIp({ req: { header: (n) => (n === 'x-forwarded-for' ? xff : undefined) }, env: { ip: peer } })
const ips = [ip('203.0.113.9', '198.51.100.7'), ip('10.1.2.3', '198.51.100.8')]
// More visitors behind the same proxy, and behind a public address (no warning for that one: it is no proxy of a host).
for (let i = 10; i < 30; i++) ip('10.1.2.3', '198.51.100.' + i), ip('203.0.113.9', '198.51.100.' + i)
await new Promise((r) => setTimeout(r, 600))
const warned = await db.select({ level: appErrors.level, kind: appErrors.kind, count: appErrors.count, message: appErrors.message }).from(appErrors).where(and(eq(appErrors.place, 'TRUST_PROXY')))
console.log(JSON.stringify({ out, ips, warned: warned.map((w) => [w.level, w.kind, w.count, w.message.includes('TRUST_PROXY does not list') && w.message.includes('crmrails help deploy')]) }))
process.exit(0)`], { cwd: dapp, encoding: 'utf8', env: { ...process.env, TRUST_PROXY: trust, FLY_APP_NAME: '', DATABASE_PATH: join(base, 'proxy-warning.db'), NODE_ENV: 'production' } })
  const behind = bucket('10.0.0.0/8')
  const unset = bucket('')
  ok(behind.stdout.trim() === '{"out":[200,200,429,200,200],"ips":["203.0.113.9","198.51.100.8"],"warned":[]}', `with TRUST_PROXY=10.0.0.0/8 set by the host, each visitor behind a proxy in 10.x gets a rate limit of their own; a public peer's X-Forwarded-For is not read; no warning (${behind.stdout.trim()}${behind.stderr.slice(-300)})`)
  ok(unset.stdout.trim() === '{"out":[200,200,429,429,429],"ips":["203.0.113.9","10.1.2.3"],"warned":[["warning","background",1,true]]}', `without TRUST_PROXY, visitors behind a proxy in 10.x share its one rate limit, and the error log gets one warning naming TRUST_PROXY (not one per request) (${unset.stdout.trim()}${unset.stderr.slice(-300)})`)
  const deployDoc = readFileSync(join(ROOT, 'src', 'rules', 'topics', 'deploy.md'), 'utf8')
  ok(deployDoc.includes("set `TRUST_PROXY` to that proxy's range in the host's environment settings") && deployDoc.includes('`TRUST_PROXY=10.0.0.0/8`') && deployDoc.includes('one person\ncan lock everyone out') && deployDoc.includes('-p 127.0.0.1:3000:3000 -e TRUST_PROXY=172.16.0.0/12') && !deployDoc.includes('-e TRUST_PROXY= '), "crmrails help deploy: TRUST_PROXY is set in the host's environment for its proxy's range; without it visitors share one rate limit; a VPS publishes on 127.0.0.1 behind its proxy")
  // Upgrade: the Dockerfile of 0.6-0.10.0 (TRUST_PROXY=1) and of an earlier 0.10.1 build (the private ranges) get the
  // comment of a new app, word for word, and a line on setting TRUST_PROXY in the host's environment.
  const blockAt = dockerfile.indexOf('# No TRUST_PROXY here:')
  const block = dockerfile.slice(blockAt, dockerfile.indexOf('(crmrails help deploy).\n', blockAt) + '(crmrails help deploy).\n'.length)
  const old0100 = dockerfile.replace(/(UPLOADS_DIR=\/data\/uploads BACKUP_DIR=\/data\/backups)\n/, '$1 TRUST_PROXY=1\n').replace(block, '')
  const ranges = dockerfile.replace(block, "# Hosts like Render, Railway and Coolify pass every visitor through their proxy on a private address: X-Forwarded-For\n# from those addresses names the visitor (rate limits count each one). On Fly the app reads Fly-Client-IP. A container\n# exposed straight on a public port (docker run -p, no proxy) gets -e TRUST_PROXY= (empty): crmrails help deploy.\nENV TRUST_PROXY=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7\n")
  for (const [name, older] of [['0.10.0 (TRUST_PROXY=1)', old0100], ['an earlier 0.10.1 build (the private ranges)', ranges]]) {
    writeFileSync(join(dapp, 'Dockerfile'), older)
    const up = dcli({}, 'upgrade')
    ok(older !== dockerfile && readFileSync(join(dapp, 'Dockerfile'), 'utf8') === dockerfile && up.stdout.includes('TRUST_PROXY is no longer set in the image') && up.stdout.includes("behind a host's proxy on a private address") && !up.stdout.includes('by hand: Dockerfile') && up.status === 0, `crmrails upgrade gives the Dockerfile of ${name} the new comment word for word, and says to set TRUST_PROXY in the host's environment (${up.status} ${up.stdout.split('\n').filter((l) => l.includes('Dockerfile')).join(' | ').slice(0, 400)}${up.stderr.slice(0, 200)})`)
  }
  writeFileSync(join(dapp, 'Dockerfile'), dockerfile)
  const upNew = dcli({}, 'upgrade')
  ok(!upNew.stdout.includes('Dockerfile'), `a Dockerfile as a new app has it is left alone, with nothing to do by hand (${upNew.stdout.split('\n').filter((l) => l.includes('Dockerfile')).join(' | ')})`)

  // An app made before the Dockerfile: the next add (or ship) brings the deploy files; an edited backup.ts stays the app's.
  const deployFiles = ['Dockerfile', '.dockerignore', 'deploy/entrypoint.sh', 'deploy/start.ts', 'deploy/health.ts', 'deploy/restore.ts', 'deploy/s3.ts']
  const legacyBackup = readFileSync(join(ROOT, 'src', 'deploy', 'legacy', PG ? 'backup.postgres.ts' : 'backup.sqlite.ts'), 'utf8')
  for (const f of deployFiles) rmSync(join(dapp, f))
  writeFileSync(join(dapp, 'deploy', 'backup.ts'), legacyBackup)
  const upgraded = dcli({}, 'add', 'entity', 'notes', 'title:text:required')
  ok(upgraded.status === 0 && upgraded.stdout.includes('deploy files added to this app') && deployFiles.every((f) => existsSync(join(dapp, f))) && readFileSync(join(dapp, 'Dockerfile'), 'utf8') === dockerfile && readFileSync(join(dapp, 'deploy', 'backup.ts'), 'utf8').includes('sendOffsite'), `an older app gets the Dockerfile and the deploy files with its next add; its untouched backup.ts copies to a bucket now (${upgraded.stdout.split('\n').find((l) => l.includes('deploy files')) ?? upgraded.stderr.slice(-300)})`)
  writeFileSync(join(dapp, 'deploy', 'backup.ts'), legacyBackup + '// kept by the app\n')
  rmSync(join(dapp, 'Dockerfile'))
  const shipAdds = dcli({}, 'ship', 'status')
  ok(existsSync(join(dapp, 'Dockerfile')) && shipAdds.stderr.includes('added to this app: Dockerfile') && readFileSync(join(dapp, 'deploy', 'backup.ts'), 'utf8').endsWith('// kept by the app\n'), `ship adds a missing Dockerfile too, and leaves an edited backup.ts alone (${shipAdds.stderr.trim().split('\n')[0]})`)
  writeFileSync(join(dapp, 'deploy', 'backup.ts'), readFileSync(join(ROOT, 'template', PG ? 'postgres' : 'base', 'deploy', 'backup.ts'), 'utf8'))

  // No Docker here: try says so and passes. Docker here: try builds the image once, then trusts the same four files.
  const nodocker = join(base, 'nodocker-bin')
  mkdirSync(nodocker, { recursive: true })
  for (const b of ['bun', 'node']) {
    const at = spawnSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' }).stdout.trim()
    if (at && !existsSync(join(nodocker, b))) spawnSync('ln', ['-s', at, join(nodocker, b)])
  }
  const noTry = dcli({ PATH: nodocker, CRMRAILS_DOCKER: '' }, 'try')
  ok(noTry.status === 0 && /^- docker: not tried, Docker is not installed here/m.test(noTry.stdout), `try without Docker notes it and passes (${noTry.stdout.split('\n').filter((l) => l.includes('docker')).join(' ')})`)
  const hasDocker = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 20_000 }).status === 0
  if (!hasDocker) {
    console.log('- docker is not running here: the image build and the container run were not tried')
    return
  }
  const t0 = Date.now()
  const built = dcli({ CRMRAILS_DOCKER: '' }, 'try')
  const tag = (built.stdout.match(/docker build passes \(image ([\w-]+), (\d+) MB\)/) ?? [])[1]
  const mb = Number((built.stdout.match(/docker build passes \(image [\w-]+, (\d+) MB\)/) ?? [])[1])
  ok(built.status === 0 && tag && mb > 0 && mb < (PG ? 800 : 500), `try builds the Dockerfile (${((Date.now() - t0) / 1000).toFixed(0)} s, ${mb} MB): ${built.stdout.split('\n').filter((l) => l.includes('docker')).join(' ')}${built.status ? built.stdout.slice(-500) : ''}`)
  const again = dcli({ CRMRAILS_DOCKER: '' }, 'try')
  ok(again.status === 0 && /✓ docker: the image built on .* from the same Dockerfile/.test(again.stdout), 'a second try does not build again while the Dockerfile, package.json and bun.lock are the same')

  // The container: a root-owned volume (as hosts mount them), the app as the user bun, data that outlives the container.
  const name = `crmrails-smoke-${process.pid}`
  const vol = `${name}-data`
  const CPORT = await freePort()
  const docker = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 120_000 })
  const run = () => docker('run', '-d', '--name', name, '-p', `127.0.0.1:${CPORT}:3000`, '-v', `${vol}:/data`, '-e', 'DAILY_BACKUP=off', tag)
  const up = async () => {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${CPORT}/api/health`)).ok) return true
      } catch {}
      await new Promise((r) => setTimeout(r, 200))
    }
    return false
  }
  try {
    docker('volume', 'create', vol)
    docker('run', '--rm', '--user', 'root', '--entrypoint', 'sh', '-v', `${vol}:/data`, tag, '-c', 'chown root:root /data && chmod 755 /data')
    const started = run()
    ok(started.status === 0 && (await up()), `the image runs with a root-owned volume at /data and answers /api/health (${started.stderr.trim()} ${docker('logs', name).stderr.slice(-300)})`)
    const uid = docker('exec', name, 'sh', '-c', 'grep ^Uid /proc/1/status').stdout
    const owner = docker('exec', name, 'stat', '-c', '%U', PG ? '/data/data.pglite' : '/data/data.db').stdout.trim()
    ok(/^Uid:\s+1000\s/.test(uid) && owner === 'bun', `the app runs as the user bun, not root, and owns its data (${uid.trim()}; ${owner})`)
    if (PG) {
      const tools = docker('exec', name, 'sh', '-c', 'pg_dump --version && pg_restore --version && psql --version').stdout
      ok(/pg_dump \(PostgreSQL\) 17/.test(tools) && /pg_restore/.test(tools) && /psql/.test(tools), `the Postgres image has pg_dump, pg_restore and psql 17 for backups and restores (${tools.trim().replace(/\n/g, '; ')})`)
    }
    const box = session(CPORT)
    await box('POST', '/auth/setup', { email: 'docker@example.com', password: 'secret123', name: 'Docker' })
    const report = JSON.parse(docker('exec', name, 'bun', '/app/deploy/health.ts').stdout.trim().split('\n').pop() || '{}')
    ok(report.health?.ok === true && report.journal >= 1 && report.health.migrations === report.journal && report.root?.startsWith('200 text/html'), `deploy/health.ts inside the container reports health, migrations and GET / (${JSON.stringify(report)})`)
    // A new container from the same image on the same volume, as a redeploy does: the data is there.
    docker('rm', '-f', name)
    ok(run().status === 0 && (await up()), 'a new container on the same volume starts')
    const again2 = session(CPORT)
    ok((await again2('POST', '/auth/login', { email: 'docker@example.com', password: 'secret123' })).status === 200, 'the account made in the first container signs in from the second: the data lives on the volume')
    const backup = docker('exec', name, 'sh', '/app/deploy/entrypoint.sh', 'bun', '/app/deploy/backup.ts')
    const files = docker('exec', name, 'ls', '-ln', '/data/backups').stdout
    ok(backup.status === 0 && files.includes(PG ? '' : 'db-') && !/\s0\s+0\s/.test(files.split('\n').slice(1).join('\n')), `a backup run as root through the entrypoint leaves files the app owns (${backup.stdout.trim()} | ${files.trim().split('\n').slice(1).join('; ')})`)
  } finally {
    docker('rm', '-f', name)
    docker('volume', 'rm', '-f', vol)
    docker('image', 'rm', '-f', tag)
  }
}

async function s3Section() {
  const base = join(work, 's3')
  mkdirSync(base, { recursive: true })
  const sapp = join(base, 'app')
  const srv = join(base, 'srv')
  const SPORT3 = await freePort()
  const store = join(base, 'bucket')
  const fake = await startFake('fake-s3.mjs', SPORT3, { ...s3FakeEnv(), FAKE_S3_DIR: store }, '/_stats')
  const stats = async () => (await fetch(`http://127.0.0.1:${SPORT3}/_stats`)).json()
  const inBucket = () => (existsSync(join(store, 'smoke-backups', 'app')) ? readdirSync(join(store, 'smoke-backups', 'app')).sort() : [])
  const shipEnv = PG ? { ...process.env, PATH: `${PG_BIN}:${process.env.PATH}` } : process.env
  const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8', env: shipEnv })
  const sh = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  const ext = PG ? 'dump' : 'db'
  try {
    // Signature V4 of deploy/s3.ts against the examples AWS publishes (GET with a range, PUT, a bucket listing).
    ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for off-server backups')
    const vectors = spawnSync('bun', ['-e', `import { signRequest } from ${JSON.stringify(join(sapp, 'deploy', 's3.ts'))}
const k = { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', now: new Date('2013-05-24T00:00:00Z') }
const sig = (h) => h.authorization.split('Signature=')[1]
console.log(JSON.stringify([
  sig(signRequest({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', headers: { range: 'bytes=0-9' }, ...k })),
  sig(signRequest({ method: 'PUT', url: 'https://examplebucket.s3.amazonaws.com/test%24file.text', headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, body: 'Welcome to Amazon S3.', ...k })),
  sig(signRequest({ method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J', ...k })),
]))`], { encoding: 'utf8' })
    ok(vectors.stdout.trim() === JSON.stringify(['f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41', '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd', '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7']), `deploy/s3.ts signs AWS's three published Signature V4 examples exactly (${vectors.stdout.trim()}${vectors.stderr.slice(-200)})`)

    // Quoted as people paste them (R2's dashboard, a password manager): Bun strips the quotes, so must the server.
    const quotedEnv = (endpoint) =>
      [
        '# off-server backups',
        "export BACKUP_S3_BUCKET='smoke-backups'",
        `BACKUP_S3_ENDPOINT='${endpoint}'   # the fake bucket`,
        'BACKUP_S3_REGION="auto"',
        "BACKUP_S3_ACCESS_KEY_ID='smoke-key'",
        'BACKUP_S3_SECRET_ACCESS_KEY="smoke-secret-value"',
        ...(PG ? [`DATABASE_URL='${pgUrl(join(srv, 'shared'))}'`] : []),
        '',
      ].join('\n')
    writeFileSync(join(sapp, '.env.production'), quotedEnv(`http://127.0.0.1:${SPORT3}`))
    const SPORT = await freePort()
    const live = session(SPORT)
    const init = sh(scli('ship', 'init', `local:${srv}`, '--port', String(SPORT)))
    ok(init.ok, `ship init local:<dir> with a bucket in .env.production (${JSON.stringify(init).slice(0, 200)})`)
    const r1 = sh(scli('ship'))
    ok(r1.ok, `first ship (${JSON.stringify(r1).slice(0, 300)})`)
    await live('POST', '/auth/setup', { email: 'boss@s3.test', password: 'secret123', name: 'Boss', setupCode: setupCodeOf(sapp) })
    for (const n of ['Ann', 'Bob']) await addPerson(live, { email: `${n.toLowerCase()}@s3.test`, name: n, port: SPORT })
    const r2 = sh(scli('ship'))
    ok(r2.ok && r2.offsite?.startsWith('1 file(s) copied to s3://smoke-backups/app/') && inBucket().includes(`pre-${r2.release}.${ext}`) && !r2.warnings, `with the values of .env.production in quotes ('…' and "…", export, a comment), the copy before a deploy goes to the bucket too (${JSON.stringify({ offsite: r2.offsite, warnings: r2.warnings, bucket: inBucket() })})`)
    const b = sh(scli('ship', 'backup'))
    const daily = String(b.db ?? '').split('/').pop()
    ok(b.ok && new RegExp(`^db-\\d{4}-\\d\\d-\\d\\dT\\d{4}Z\\.${ext}$`).test(daily) && b.offsite?.includes('copied to s3://smoke-backups/app/') && inBucket().includes(daily) && !b.note, `ship backup copies the daily backup, named by its UTC time, to the bucket (${JSON.stringify(b)})`)
    // ship status lists the bucket's backups too, with sizes and times.
    const st = sh(scli('ship', 'status'))
    const inStatus = st.bucket?.newest?.find((f) => f.name === daily)
    ok(st.ok && st.bucket?.files === inBucket().length && inStatus?.size > 0 && !Number.isNaN(Date.parse(inStatus?.modified)) && st.bucket.newest.some((f) => f.name === `pre-${r2.release}.${ext}`), `ship status lists the backups in the bucket with sizes and times (${JSON.stringify(st.bucket)})`)
    ok((await stats()).rejected.length === 0, `the fake bucket checked every signature with its own code and refused none (${JSON.stringify((await stats()).rejected)})`)

    // Losing the server's disk: the backups folder is gone; restore fetches the daily copy from the bucket.
    const usersBefore = (await live('GET', '/users')).body
    await addPerson(live, { email: 'late@s3.test', name: 'Late', port: SPORT })
    rmSync(join(srv, 'backups'), { recursive: true, force: true })
    const restored = sh(scli('ship', 'restore', daily))
    const usersAfter = (await live('GET', '/users')).body
    const names = (u) => (Array.isArray(u) ? u : (u?.rows ?? [])).map((x) => x.email).sort().join(',')
    ok(restored.ok && restored.restored?.startsWith(`restore: the database from ${daily}`) && names(usersAfter) === names(usersBefore) && !names(usersAfter).includes('late@') && readdirSync(join(srv, 'backups')).some((f) => f.startsWith('replaced-')), `ship restore fetches the backup from the bucket, puts it back with the app stopped and keeps the replaced data (${JSON.stringify({ restored, before: names(usersBefore), after: names(usersAfter) })})`)
    const missing = sh(scli('ship', 'restore', 'db-1999-01-01.db'))
    ok(missing.ok === false && /no backup db-1999-01-01\.db/.test(missing.error) && missing.running === true, `a restore of a backup that exists nowhere fails plainly and the app is up again (${missing.error})`)

    // A backup of another version of the app (its migrations differ from the code's): refused in plain words before
    // anything changes; --force puts it back anyway.
    const otherVersion = (name, sql) => {
      const from = join(srv, 'backups', daily)
      const to = join(srv, 'backups', name)
      if (PG) {
        const url = pgUrl(join(base, name))
        spawnSync(join(PG_BIN, 'pg_restore'), ['--no-owner', '--dbname', url, from], { encoding: 'utf8' })
        spawnSync(join(PG_BIN, 'psql'), [url, '-v', 'ON_ERROR_STOP=1', '-q', '-c', sql.replaceAll('__drizzle_migrations', 'drizzle.__drizzle_migrations')], { encoding: 'utf8' })
        spawnSync(join(PG_BIN, 'pg_dump'), ['--format=custom', '--no-owner', '--no-privileges', '--file', to, url], { encoding: 'utf8' })
      } else {
        writeFileSync(to, readFileSync(from))
        sqliteFile(to, `(db) => db.run(${JSON.stringify(sql)})`)
      }
      return name
    }
    const usersNow = names((await live('GET', '/users')).body)
    // The last migration recorded a moment earlier than the code's: drizzle would run it again ("table already exists").
    const shifted = otherVersion(`db-2026-03-01T1000Z.${ext}`, 'UPDATE __drizzle_migrations SET created_at = created_at - 1 WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)')
    const refused = sh(scli('ship', 'restore', shifted))
    ok(refused.ok === false && refused.error?.includes('this backup is from another version of the app') && refused.error.includes('--force') && refused.running === true && names((await live('GET', '/users')).body) === usersNow, `a backup whose migrations are not the code's is refused in plain words; the app runs on its data as before (${refused.error})`)
    const newer = otherVersion(`db-2026-03-02T1000Z.${ext}`, "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('from-a-newer-version', (SELECT max(created_at) FROM __drizzle_migrations) + 1000)")
    const refusedNewer = sh(scli('ship', 'restore', newer))
    const forced = sh(scli('ship', 'restore', newer, '--force'))
    ok(refusedNewer.ok === false && refusedNewer.error?.includes('another version') && forced.restored?.startsWith(`restore: the database from ${newer}`) && /migrations/.test(forced.error ?? '') && (await fetchAgain(`http://127.0.0.1:${SPORT}/api/health`)).status === 200, `a backup of a newer version is refused too; --force puts it back, and ship says the release has fewer migrations than the data (${JSON.stringify({ refusedNewer: refusedNewer.error, forced })})`)
    ok(sh(scli('ship', 'restore', daily)).ok, 'the matching backup goes back in without --force')

    // Retention in the bucket, and a wrong key fails loudly.
    const bk = join(base, 'bk')
    const backupEnv = (extra) => ({ ...shipEnv, BACKUP_DIR: bk, BACKUP_S3_BUCKET: 'smoke-backups', BACKUP_S3_ENDPOINT: `http://127.0.0.1:${SPORT3}`, BACKUP_S3_ACCESS_KEY_ID: 'smoke-key', BACKUP_S3_SECRET_ACCESS_KEY: 'smoke-secret-value', BACKUP_S3_PREFIX: 'keep-test', BACKUP_S3_KEEP: '2', ...(PG ? { DATABASE_URL: pgUrl(join(srv, 'shared')) } : { DATABASE_PATH: join(srv, 'shared', 'data.db') }), ...extra })
    for (const d of ['2026-02-01', '2026-02-02', '2026-02-03']) spawnSync('bun', ['deploy/backup.ts'], { cwd: sapp, encoding: 'utf8', env: backupEnv({ BACKUP_DATE: d }) })
    const kept = readdirSync(join(store, 'smoke-backups', 'keep-test')).filter((f) => f.startsWith('db-')).sort()
    ok(kept.join() === `db-2026-02-02.${ext},db-2026-02-03.${ext}`, `BACKUP_S3_KEEP=2 keeps the newest two daily copies in the bucket (${kept.join()})`)
    const wrong = spawnSync('bun', ['deploy/backup.ts'], { cwd: sapp, encoding: 'utf8', env: backupEnv({ BACKUP_S3_SECRET_ACCESS_KEY: 'not-the-secret' }) })
    ok(wrong.status !== 0 && /403 SignatureDoesNotMatch/.test(wrong.stderr), `a wrong secret key makes the backup fail with the bucket's answer (${wrong.stderr.trim().split('\n').find((l) => l.includes('403'))})`)

    // A broken endpoint: the deploy goes on, and its warning names the real error (not Bun's version line).
    writeFileSync(join(sapp, '.env.production'), quotedEnv('http//no-colon.example'))
    const r5 = sh(scli('ship'))
    const offWarn = (r5.warnings ?? []).find((w) => w.includes('not copied to the bucket')) ?? ''
    ok(r5.ok && /TypeError: .*cannot be parsed as a URL/.test(offWarn) && !/Bun v\d/.test(offWarn), `a broken BACKUP_S3_ENDPOINT: the deploy warns with the error itself (${JSON.stringify(r5.warnings ?? r5).slice(0, 400)})`)
    // A value no server reads back as Bun does (over two lines): check warns.
    writeFileSync(join(sapp, '.env.production'), quotedEnv(`http://127.0.0.1:${SPORT3}`) + 'SIGNING_KEY="first line\nsecond line"\n')
    const envCheck = JSON.parse(scli('check').stdout)
    ok(envCheck.warnings.some((w) => w.check === 'env' && w.file === '.env.production' && w.message.startsWith('SIGNING_KEY:')) && !envCheck.warnings.some((w) => w.check === 'env' && /BACKUP_S3/.test(w.message)), `check warns about a value of .env.production a server cannot read as it is, not about quoted ones (${JSON.stringify(envCheck.warnings.filter((w) => w.check === 'env'))})`)
    writeFileSync(join(sapp, '.env.production'), quotedEnv(`http://127.0.0.1:${SPORT3}`))
  } finally {
    if (existsSync(join(srv, 'bin', 'svc'))) spawnSync(join(srv, 'bin', 'svc'), ['stop'])
    fake.kill()
  }
}

async function flySection() {
  const base = join(work, 'fly')
  mkdirSync(base, { recursive: true })
  const fapp = join(base, 'app')
  const bin = join(base, 'bin')
  const state = join(base, 'fly-state')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'fly'), `#!/bin/sh\nexec node ${JSON.stringify(join(ROOT, 'scripts', 'fake-flyctl.mjs'))} "$@"\n`, { mode: 0o755 })
  const S3PORT = await freePort()
  const store = join(base, 'bucket')
  const fakeS3 = await startFake('fake-s3.mjs', S3PORT, { ...s3FakeEnv(), FAKE_S3_DIR: store }, '/_stats')
  const flyEnv = { ...process.env, PATH: `${bin}:${PG ? `${PG_BIN}:` : ''}${process.env.PATH}`, FAKE_FLY_DIR: state }
  const fcli = (env, ...args) => spawnSync('node', [CLI, ...args], { cwd: fapp, encoding: 'utf8', env: { ...flyEnv, ...env } })
  const sh = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  const fstate = () => JSON.parse(readFileSync(join(state, 'state.json'), 'utf8'))
  const calls = () => readFileSync(join(state, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const ext = PG ? 'dump' : 'db'
  const SECRET = 'smoke-mail-secret-9f3a'
  try {
    ok(createSync(['app', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create the crm example for Fly')
    // DAILY_BACKUP=off: the daily backup a minute after each start would race the restore checks below.
    writeFileSync(join(fapp, '.env.production'), `ACME_TOKEN=${SECRET}\nDAILY_BACKUP=off\nDATABASE_PATH=/elsewhere.db\n${s3Env(S3PORT, PG ? `DATABASE_URL=${pgUrl(join(base, 'flydb'))}\n` : '')}`)

    const out = fcli({ FAKE_FLY_AUTH: '0' }, 'ship', 'fly', '--app', 'smoke-crm')
    const signedOut = sh(out)
    ok(out.status === 1 && signedOut.step === 'sign-in' && signedOut.error.includes('fly auth login') && signedOut.error.includes('Never ask for their password') && !existsSync(join(fapp, 'fly.toml')) && !JSON.parse(readFileSync(join(fapp, 'crmrails.json'), 'utf8')).deploy, `signed out of Fly: ship fly tells the person to run fly auth login and changes nothing (${signedOut.error})`)
    const dry = fcli({}, 'ship', 'fly', '--app', 'smoke-crm', '--dry-run')
    ok(dry.status === 0 && dry.stdout.includes('$ fly apps create smoke-crm') && dry.stdout.includes('$ fly volumes create data --app smoke-crm --region ams --size 1 --yes') && dry.stdout.includes('(values on stdin, not printed)') && !dry.stdout.includes(SECRET) && !existsSync(join(fapp, 'fly.toml')), `ship fly --dry-run prints the flyctl commands and changes nothing (${dry.stdout.slice(-300)})`)

    const first = fcli({}, 'ship', 'fly', '--app', 'smoke-crm')
    const r1 = sh(first)
    const app = fstate().apps['smoke-crm']
    const port = app?.port
    const toml = existsSync(join(fapp, 'fly.toml')) ? readFileSync(join(fapp, 'fly.toml'), 'utf8') : ''
    ok(first.status === 0 && r1.ok && r1.release && r1.url === `http://127.0.0.1:${port}` && toml.includes('destination = "/data"') && toml.includes('auto_stop_machines = "off"') && app.volumes[0]?.name === 'data', `ship fly creates the app, the volume and fly.toml, then deploys (${JSON.stringify(r1).slice(0, 400)}${first.stderr.slice(-400)})`)
    const importCall = calls().find((c) => c[0] === 'secrets')
    ok(app.secrets.ACME_TOKEN === SECRET && !('DATABASE_PATH' in app.secrets) && importCall?.includes('--stage') && !JSON.stringify(calls()).includes(SECRET) && !(first.stdout + first.stderr).includes(SECRET), 'the secrets of .env.production reach Fly on stdin, staged, never in arguments or output; DATABASE_PATH is left out')
    const live = session(port)
    const health = async () => (await fetchAgain(`http://127.0.0.1:${port}/api/health`)).json()
    ok((await health()).release === r1.release, 'the machine answers the first release')
    const flyCode = setupCodeOf(fapp)
    const flyThief = await live('POST', '/auth/setup', { email: 'thief@fly.test', password: 'secret123', name: 'Thief' })
    const flyBoss = await live('POST', '/auth/setup', { email: 'boss@fly.test', password: 'secret123', name: 'Boss', setupCode: flyCode })
    ok(flyCode && app.secrets.SETUP_CODE === flyCode && r1.firstAdmin?.includes(`/#/?setup=${flyCode}`) && flyThief.status === 403 && flyBoss.status === 200, `on Fly the first admin needs the setup code ship staged as a secret and printed (${JSON.stringify({ code: !!flyCode, secret: !!app.secrets.SETUP_CODE, firstAdmin: r1.firstAdmin, thief: flyThief.status, boss: flyBoss.status })})`)
    for (const name of ['One', 'Two', 'Three']) await live('POST', '/contacts', { name })

    // --memory: the default stays 512mb; given, it changes fly.toml's memory line; a size Fly has not is refused.
    const badMemory = fcli({}, 'ship', 'fly', '--memory', '3gb')
    const r2 = sh(fcli({}, 'ship', 'fly', '--memory', '1gb'))
    const toml2 = readFileSync(join(fapp, 'fly.toml'), 'utf8')
    ok(toml.includes('memory = "512mb"') && badMemory.status === 1 && /--memory: one of 256mb, 512mb, 1gb, 2gb/.test(badMemory.stderr + badMemory.stdout) && toml2.includes('memory = "1gb"') && !toml2.includes('512mb'), `ship fly --memory sets the machine's memory in fly.toml (default 512mb; 3gb is refused) (${(badMemory.stderr + badMemory.stdout).trim().slice(0, 200)})`)
    const vol = app.volumes[0].path
    ok(r2.ok && r2.previous === r1.release && r2.backup === `pre-${r2.release}.${ext}` && existsSync(join(vol, 'backups', `pre-${r2.release}.${ext}`)) && r2.volumeSnapshot && r2.offsite?.includes('copied to s3://smoke-backups/') && existsSync(join(store, 'smoke-backups', 'app', `pre-${r2.release}.${ext}`)), `a second ship backs up inside the machine (volume, snapshot, bucket) before the release (${JSON.stringify(r2).slice(0, 400)})`)
    ok((await health()).release === r2.release && (await live('GET', '/contacts')).body.total === 3, 'the new release runs with the data')

    // A real failure: a unique index the live data breaks; the check passes, the machine does not start.
    await live('POST', '/contacts', { name: 'Dup A', email: 'dup@fly.test' })
    await live('POST', '/contacts', { name: 'Dup B', email: 'dup@fly.test' })
    const before = contactNames((await live('GET', '/contacts')).body)
    const crmDb = join(fapp, 'app', 'db', 'contacts.ts')
    const crmOriginal = readFileSync(crmDb, 'utf8')
    writeFileSync(crmDb, crmOriginal.replace(/(import \{[^}]*?)\s*\} from 'drizzle-orm\/(sqlite|pg)-core'/, "$1, uniqueIndex } from 'drizzle-orm/$2-core'"))
    edit(crmDb, "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId)],", "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId), uniqueIndex('contacts_email').on(t.email)],")
    ok(fcli({}, 'db').status === 0, 'the unique index migration is created')
    const failed = fcli({ FAKE_FLY_HEALTH_S: '15' }, 'ship')
    const r3 = sh(failed)
    const after = contactNames((await live('GET', '/contacts')).body)
    const rollbackDeploy = calls().filter((c) => c[0] === 'deploy').pop()
    ok(failed.status === 1 && r3.ok === false && r3.step === 'deploy' && r3.rolledBack === true && r3.restored?.release === r2.release && r3.restored?.database === `pre-${r3.release}.${ext}` && (await health()).release === r2.release, `a release that fails Fly's health check is rolled back to the previous image by itself (${JSON.stringify(r3).slice(0, 500)})`)
    ok(rollbackDeploy.includes(`registry.fly.io/smoke-crm:${r2.release}`) && rollbackDeploy.some((a) => a.startsWith(`CRMRAILS_RESTORE=pre-${r3.release}.${ext}@`)) && after === before, `the rollback deploys the previous image with the data from before the deploy; the live data is as before (${JSON.stringify({ before, after })})`)
    writeFileSync(crmDb, crmOriginal)
    ok(fcli({}, 'db', '--redo').status === 0, 'db --redo drops the unapplied unique-index migration')

    // A health check of crmrails' own (the release answers, but with a migration missing) also rolls back.
    const healthPath = join(fapp, 'deploy', 'health.ts')
    const healthOriginal = readFileSync(healthPath, 'utf8')
    writeFileSync(healthPath, healthOriginal.replace("console.log(JSON.stringify({ health, root:", "console.log(JSON.stringify({ health: health && { ...health, migrations: health.migrations - 1 }, root:"))
    const r4 = sh(fcli({}, 'ship'))
    writeFileSync(healthPath, healthOriginal)
    ok(r4.ok === false && r4.step === 'health' && r4.rolledBack === true && /migrations applied/.test(r4.error) && (await health()).release === r2.release, `a release Fly calls healthy but crmrails' check does not is rolled back too (${JSON.stringify(r4).slice(0, 300)})`)
    // Fly can leave the machine stopped after the rollback's deploy (the failed deploy still held it): ship starts it.
    writeFileSync(healthPath, healthOriginal.replace("console.log(JSON.stringify({ health, root:", "console.log(JSON.stringify({ health: health && { ...health, migrations: health.migrations - 1 }, root:"))
    const r4b = sh(fcli({ FAKE_FLY_IMAGE_STOPPED: '1' }, 'ship'))
    writeFileSync(healthPath, healthOriginal)
    ok(r4b.ok === false && r4b.step === 'health' && r4b.rolledBack === true && r4b.warnings?.some((w) => w.includes('crmrails started it')) && calls().some((c) => c[0] === 'machine' && c[1] === 'start') && (await health()).release === r2.release, `a rollback whose deploy leaves the machine stopped starts it, waits, and reports the rollback as done (${JSON.stringify(r4b).slice(0, 500)})`)

    const status = sh(fcli({}, 'ship', 'status'))
    ok(status.ok && status.current === r2.release && status.previous === r1.release && status.running === true && status.health?.release === r2.release, `ship status on Fly (${JSON.stringify(status).slice(0, 300)})`)
    const pulled = sh(fcli({}, 'ship', 'backup', '--pull'))
    // the daily backup, named by its UTC time (db-2026-01-31T1430Z.db)
    const daily = String(pulled.db ?? '').split('/').pop()
    ok(pulled.ok && new RegExp(`^db-\\d{4}-\\d\\d-\\d\\dT\\d{4}Z\\.${ext}$`).test(daily) && pulled.offsite?.includes('copied') && pulled.pulled?.some((f) => f === `.crmrails/backups/${daily}`) && pulled.pulled.every((f) => existsSync(join(fapp, f))), `ship backup --pull on Fly: backed up in the machine, copied to the bucket and here (${JSON.stringify(pulled)})`)

    // The volume loses its backups; restore fetches the daily copy from the bucket and the app restarts on it.
    await live('POST', '/contacts', { name: 'After the backup' })
    rmSync(join(vol, 'backups', daily))
    const rs = sh(fcli({}, 'ship', 'restore', daily))
    ok(rs.ok && rs.release === r2.release && rs.restored?.startsWith(`restore: the database from ${daily}`) && contactNames((await live('GET', '/contacts')).body) === before, `ship restore on Fly brings the backup from the bucket back (${JSON.stringify(rs).slice(0, 300)})`)

    const wentBack = new Date(Date.now() - 1000)
    const back = sh(fcli({ FAKE_FLY_IMAGE_STOPPED: '1' }, 'ship', 'rollback'))
    ok(back.ok && back.release === r1.release && back.from === r2.release && back.warnings?.some((w) => w.includes('crmrails started it')) && (await health()).release === r1.release && contactNames((await live('GET', '/contacts')).body) === before, `ship rollback on Fly: the previous image (started again when Fly leaves it stopped), the data kept (${JSON.stringify(back)})`)
    const backStatus = sh(fcli({}, 'ship', 'status'))
    ok(backStatus.current === r1.release && new Date(backStatus.problems?.since ?? 0) >= wentBack, `after ship rollback on Fly, status counts problems since the rollback, not since ${r1.release} (${JSON.stringify(backStatus.problems)})`)

    // The app crashed (its process is gone): a new deploy is not blocked; it goes on after a volume snapshot.
    process.kill(-fstate().apps['smoke-crm'].machine.pid, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 300))
    const fix = sh(fcli({}, 'ship'))
    ok(fix.ok && fix.warnings?.some((w) => w.includes('not answering') && w.includes('snapshot')) && (await health()).release === fix.release && contactNames((await live('GET', '/contacts')).body) === before, `a deploy to an app that does not answer goes on with a volume snapshot and brings it back (${JSON.stringify(fix).slice(0, 300)})`)
  } finally {
    spawnSync('node', [join(ROOT, 'scripts', 'fake-flyctl.mjs'), '_stop'], { env: flyEnv })
    fakeS3.kill()
  }
}

async function providerSection() {
  const base = join(work, 'provider')
  mkdirSync(base, { recursive: true })
  const papp = join(base, 'app')
  const bin = join(base, 'bin')
  const home = join(base, 'home')
  const sshLog = join(base, 'ssh.log')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  const PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISmokeTestKeyOnly smoke@laptop'
  writeFileSync(join(home, '.ssh', 'id_ed25519.pub'), PUB + '\n')
  // A fake ssh: answers the reachability probe and the setup scripts as a server would, logs what it was given.
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\necho "ARGS $*" >> ${JSON.stringify(sshLog)}\nfor last; do :; done\ncase "$last" in\n  true) exit 0 ;;\n  'sh -s') cat >> ${JSON.stringify(sshLog)}; echo "@@step@@fake server"; echo "@@ok@@" ;;\n  *) cat > /dev/null ;;\nesac\nexit 0\n`, { mode: 0o755 })
  const TOKEN = 'smoke-cloud-token-7c1e'
  const CPORT = await freePort()
  const cloud = await startFake('fake-cloud.mjs', CPORT, { FAKE_CLOUD_TOKEN: TOKEN }, '/_log')
  const cloudLog = async () => (await fetch(`http://127.0.0.1:${CPORT}/_log`)).json()
  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CRMRAILS_HETZNER_API: `http://127.0.0.1:${CPORT}/hetzner/v1`, CRMRAILS_DIGITALOCEAN_API: `http://127.0.0.1:${CPORT}/do/v2` }
  const pcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: papp, encoding: 'utf8', env })
  const sh = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  try {
    ok(spawnSync('node', [CLI, 'create', 'app', '--no-install', ...(PG ? ['--db', 'postgres'] : [])], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for provider init')
    const none = pcli('ship', 'init', '--provider', 'hetzner')
    ok(none.status === 1 && none.stderr.includes('HCLOUD_TOKEN') && none.stderr.includes('in .env') && none.stderr.includes('Never ask for it in chat') && (await cloudLog()).length === 0, `no token in .env: ship init --provider says where to make one and calls nothing (${none.stderr.trim()})`)
    writeFileSync(join(papp, '.env'), `${PG ? `DATABASE_URL=pglite:./data.pglite\n` : ''}HCLOUD_TOKEN=wrong-token\n`)
    const wrong = pcli('ship', 'init', '--provider', 'hetzner')
    ok(wrong.status === 1 && wrong.stderr.includes('refused the token') && !wrong.stderr.includes('wrong-token'), `a wrong token: the provider's refusal in plain words, the token not printed (${wrong.stderr.trim()})`)
    writeFileSync(join(papp, '.env'), `${PG ? `DATABASE_URL=pglite:./data.pglite\n` : ''}HCLOUD_TOKEN=${TOKEN}\nDIGITALOCEAN_TOKEN="${TOKEN}"\n`)
    const made = pcli('ship', 'init', '--provider', 'hetzner', '--domain', 'crm.example.com')
    const r = sh(made)
    const config = JSON.parse(readFileSync(join(papp, 'crmrails.json'), 'utf8'))
    const log = await cloudLog()
    const created = log.filter((c) => c.method === 'POST' && c.path === '/hetzner/v1/servers')
    const keys = log.filter((c) => c.method === 'POST' && c.path === '/hetzner/v1/ssh_keys')
    const ssh = readFileSync(sshLog, 'utf8')
    ok(made.status === 0 && r.ok && r.host === 'root@203.0.113.5' && config.deploy.prod.host === 'root@203.0.113.5' && config.deploy.prod.provider?.name === 'hetzner' && config.deploy.prod.domain === 'crm.example.com', `ship init --provider hetzner makes the server and saves it as the target (${JSON.stringify(r).slice(0, 300)}${made.stderr.slice(-300)})`)
    ok(created.length === 1 && created[0].body.server_type === 'cx22' && created[0].body.image === 'ubuntu-24.04' && keys.length === 1 && keys[0].body.public_key === PUB && created[0].body.ssh_keys.length === 1 && log.some((c) => c.method === 'GET' && /\/servers\/\d+$/.test(c.path)), `one server (cx22, Ubuntu 24.04) with this computer's SSH key, polled until it has an address (${JSON.stringify(log.map((c) => `${c.method} ${c.path}`))})`)
    ok(ssh.includes('ARGS -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=accept-new root@203.0.113.5 true') && ssh.includes('systemctl enable') && ssh.includes('caddy'), 'it waits for SSH, then runs the usual server setup (systemd, Caddy for the domain)')
    const everything = made.stdout + made.stderr + JSON.stringify(config) + ssh + JSON.stringify(log)
    ok(!everything.includes(TOKEN), 'the token is in no output, no request log, not in crmrails.json and not sent to the server')
    const again = sh(pcli('ship', 'init', '--provider', 'hetzner'))
    const log2 = await cloudLog()
    ok(again.ok && log2.filter((c) => c.method === 'POST').length === 2, `run again: the server is found by name and the key reused, nothing new is created (${JSON.stringify(log2.slice(log.length).map((c) => `${c.method} ${c.path}`))})`)
    const dov = pcli('ship', 'init', '--provider', 'digitalocean', '--name', 'do', '--region', 'ams3')
    const d = sh(dov)
    const droplet = (await cloudLog()).find((c) => c.method === 'POST' && c.path === '/do/v2/droplets')
    ok(dov.status === 0 && d.ok && /^root@203\.0\.113\.\d+$/.test(d.host) && droplet?.body.size === 's-1vcpu-1gb' && droplet.body.region === 'ams3' && droplet.body.image === 'ubuntu-24-04-x64' && droplet.body.name === 'app-do', `ship init --provider digitalocean makes a droplet (${JSON.stringify(d).slice(0, 200)}${dov.stderr.slice(-300)})`)
  } finally {
    cloud.kill()
  }
}

// ---- crmrails db --to postgres: a SQLite app with rows becomes a Postgres app (PGlite, or the smoke cluster in postgres mode) ----
async function moveSection() {
  const base = join(work, 'move')
  mkdirSync(base, { recursive: true })
  const mapp = join(base, 'mv')
  const mcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: mapp, encoding: 'utf8' })
  // Always a SQLite app: that is what moves.
  ok(spawnSync('node', [CLI, 'create', 'mv', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create a SQLite crm app to move')
  const MPORT = await freePort()
  const boss = session(MPORT)
  await startServer({}, { cwd: mapp, port: MPORT })
  let before
  try {
    await boss('POST', '/auth/setup', { email: 'boss@move.test', password: 'secret123', name: 'Boss' })
    const co = (await boss('POST', '/companies', { name: 'Acme' })).body
    const ct = (await boss('POST', '/contacts', { name: 'Ann Mover', email: 'ann@move.test', companyId: co.id })).body
    await boss('POST', '/contacts', { name: 'Bob Mover' })
    await boss('POST', '/deals', { title: 'Big one', amountCents: 123456789, contactId: ct.id, companyId: co.id })
    before = { contacts: (await boss('GET', '/contacts')).body, deal: (await boss('GET', '/deals')).body.rows?.[0] }
  } finally {
    await stopServer()
  }
  const sqliteRows = () => sqliteFile(join(mapp, 'data.db'), "(db) => ['users', 'companies', 'contacts', 'deals'].map((t) => db.query('SELECT * FROM ' + t + ' ORDER BY id').all())")
  const dataDb = JSON.stringify(sqliteRows())
  const url = PG ? pgUrl(mapp) : null
  const moved = mcli('db', '--to', 'postgres', ...(url ? ['--url', url] : []))
  const config = JSON.parse(readFileSync(join(mapp, 'crmrails.json'), 'utf8'))
  ok(
    moved.status === 0 && config.db === 'postgres' && existsSync(join(mapp, 'drizzle-sqlite')) && readdirSync(join(mapp, 'drizzle')).some((f) => f.endsWith('.sql')) && JSON.stringify(sqliteRows()) === dataDb && /wrote \d+ rows/.test(moved.stdout),
    `db --to postgres moves the code and the rows; data.db stays as it was (${(moved.stdout + moved.stderr).trim().slice(-400)})`,
  )
  ok(readFileSync(join(mapp, 'app', 'db', 'contacts.ts'), 'utf8').includes("from 'drizzle-orm/pg-core'") && (!url || readFileSync(join(mapp, '.env'), 'utf8').includes(`DATABASE_URL=${url}`)), 'the tables are pgTable now; --url is kept in .env')
  const mcheck = JSON.parse(mcli('check').stdout)
  ok(mcheck.ok && mcheck.tests.failed === 0, `the moved app passes check on PGlite (${JSON.stringify(mcheck.errors).slice(0, 400)})`)
  await startServer({}, { cwd: mapp, port: MPORT })
  try {
    const again = session(MPORT)
    ok((await again('POST', '/auth/login', { email: 'boss@move.test', password: 'secret123' })).status === 200, 'the admin signs in with the same password after the move')
    const contacts = (await again('GET', '/contacts')).body
    const deal = (await again('GET', '/deals')).body.rows?.[0]
    const shape = (list) => JSON.stringify(list?.rows?.map((c) => [c.id, c.name, c.companyId]))
    ok(contacts.total === 2 && contacts.total === before.contacts.total && shape(contacts) === shape(before.contacts) && deal?.amountCents === 123456789 && deal.createdAt === before.deal.createdAt, `the rows keep their ids, links, money and dates (${JSON.stringify({ contacts: contacts.rows?.map((c) => c.name), deal })})`)
    const fresh = (await again('POST', '/contacts', { name: 'After the move' })).body
    ok(fresh.id > Math.max(...before.contacts.rows.map((c) => c.id)), `a new row's id continues after the highest one (${fresh.id})`)
  } finally {
    await stopServer()
  }
  const twice = mcli('db', '--to', 'postgres')
  ok(twice.status !== 0 && (twice.stderr + twice.stdout).includes('Postgres already'), 'moving twice is refused')
  const back = mcli('undo', '--code')
  ok(back.status === 0 && JSON.parse(readFileSync(join(mapp, 'crmrails.json'), 'utf8')).db !== 'postgres' && readFileSync(join(mapp, 'app', 'db', 'contacts.ts'), 'utf8').includes("from 'drizzle-orm/sqlite-core'"), `undo --code puts the SQLite code back (${back.stdout.trim().slice(0, 200)})`)
}

// ---- Russian UI: one t() dictionary, money and dates by locale, warnings for untranslated texts ----
async function i18nSection() {
  const scan = spawnSync('bun', [join(ROOT, 'scripts', 'i18n-scan.ts')], { encoding: 'utf8' })
  ok(scan.status === 0 && JSON.parse(scan.stdout).length === 0, `every text in template/ and packs/*/files/app/ui goes through t() (${scan.stdout.slice(0, 400)}${scan.stderr.slice(0, 200)})`)
  const bad = join(work, 'scan-bad')
  mkdirSync(bad, { recursive: true })
  writeFileSync(join(bad, 'Bad.tsx'), "import { t } from './i18n'\nexport const Bad = () => (\n  <div title=\"Raw title\">\n    <p>{t('Fine')}</p>\n    <button>Click me</button>\n  </div>\n)\n")
  const caught = spawnSync('bun', [join(ROOT, 'scripts', 'i18n-scan.ts'), bad], { encoding: 'utf8' })
  const caughtTexts = caught.status === 1 ? JSON.parse(caught.stdout).map((p) => p.text).sort().join('|') : ''
  ok(caughtTexts === 'Click me|Raw title', `the scan catches a JSX text and a title outside t() (${caughtTexts || caught.stdout + caught.stderr})`)

  const ru = join(work, 'ru')
  const rcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: ru, encoding: 'utf8' })
  ok(createSync(['ru', '--lang', 'ru', '--example', 'crm'], { cwd: work, encoding: 'utf8' }).status === 0 && JSON.parse(readFileSync(join(ru, 'crmrails.json'), 'utf8')).lang === 'ru', 'create --lang ru --example crm')
  const ruCheck = JSON.parse(rcli('check').stdout)
  ok(ruCheck.ok && ruCheck.tests.failed === 0 && !ruCheck.warnings.some((w) => w.check === 'i18n'), `the Russian CRM passes check with every text translated (${JSON.stringify({ errors: ruCheck.errors, warnings: ruCheck.warnings.slice(0, 5) })})`)
  const fmt = spawnSync('bun', ['-e', "const { money, dateTime } = await import('./app/ui/kit.tsx'); const { t, translateError } = await import('./app/i18n.ts'); console.log(JSON.stringify([money(12345).replace(/\\s/g, ' '), t('too many requests, try again in {retry} s', { retry: 5 }), translateError('contact not found'), dateTime(0)]))"], { cwd: ru, encoding: 'utf8' })
  const [rub, retry, notFound] = fmt.status === 0 ? JSON.parse(fmt.stdout.trim().split('\n').pop()) : []
  ok(rub === '123,45 ₽' && /[а-я]/.test(retry ?? '') && retry.includes('5') && notFound === 'Не найдено или не ваше: контакт', `money() in rubles, server messages in Russian (${fmt.stdout.trim()}${fmt.stderr.slice(0, 300)})`)

  // add entity: labels in Russian go straight into t(); an English one becomes a TODO and one warning.
  ok(rcli('add', 'entity', 'cars', 'make:text!=Марка', 'vin:text', '--title', 'Автомобили').status === 0, 'add entity with Russian labels')
  const carsPage = readFileSync(join(ru, 'app', 'ui', 'pages', 'Cars.tsx'), 'utf8')
  ok(carsPage.includes("t('Марка')") && carsPage.includes("t('Автомобили')"), 'the list page shows the labels through t()')
  const carsCheck = JSON.parse(rcli('check').stdout)
  const i18nWarnings = carsCheck.warnings.filter((w) => w.check === 'i18n')
  ok(carsCheck.ok && i18nWarnings.length === 1 && i18nWarnings[0].file === 'app/locales/ru.ts' && i18nWarnings[0].message.includes("'Vin'"), `vin without a label is the one warning, at app/locales/ru.ts (${JSON.stringify(i18nWarnings)})`)
  const homePath = join(ru, 'app', 'ui', 'pages', 'Home.tsx')
  const home = readFileSync(homePath, 'utf8')
  writeFileSync(homePath, home.replace("description={t('What needs you today, and your sections.')}", "description={t('What needs you today, and your sections.') + t('Brand new text')}"))
  const newText = JSON.parse(rcli('check').stdout).warnings.filter((w) => w.check === 'i18n' && w.message.includes('Brand new text'))
  ok(newText.length === 1 && newText[0].file === 'app/ui/pages/Home.tsx' && newText[0].line > 1 && newText[0].fix.includes('app/locales/ru.ts'), `a new t() text without a translation is a warning with file and line (${JSON.stringify(newText)})`)
  writeFileSync(homePath, home)

  const RPORT = await freePort()
  await startServer({}, { cwd: ru, port: RPORT })
  try {
    const boss = session(RPORT)
    await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    ok((await boss('POST', '/contacts', { name: 'Иван', email: 'ivan@example.com' })).status === 200, 'a contact with a Cyrillic name')
    ok((await boss('GET', '/contacts/99999')).body.error === 'contact not found', 'server messages stay English (the browser translates them)')
  } finally {
    await stopServer()
  }
}

// ---- the crm example: built by the generators, it passes the CRM checks that still apply ----
async function crmSection() {
  const capp = join(work, 'crm')
  const ccli = (...args) => spawnSync('node', [CLI, ...args], { cwd: capp, encoding: 'utf8' })
  const made = createSync(['crm', '--example', 'crm'], { cwd: work, encoding: 'utf8' })
  ok(made.status === 0 && made.stdout.trim().split('\n').length <= 4, `create --example crm (${(made.stderr || made.stdout).trim().slice(0, 300)})`)
  const hand = ['crm.ts', '_crm.ts', 'leads.ts'].filter((f) => existsSync(join(capp, 'app', 'db', f)) || existsSync(join(capp, 'app', 'api', f)))
  const agents = readFileSync(join(capp, 'AGENTS.md'), 'utf8')
  ok(hand.length === 0 && (agents.match(/bunx crmrails add (entity|form)/g) ?? []).length >= 3 + 4, `the example has no hand-written pack files, and AGENTS.md lists the commands that built it (${hand.join()})`)
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 800, `AGENTS.md of the CRM is ${Buffer.byteLength(agents)} bytes`)
  const check = JSON.parse(ccli('check').stdout)
  ok(check.ok && ['companies', 'contacts', 'deals'].every((t) => check.probe.seeded.includes(t)) && check.tests.failed === 0 && check.tests.passed >= 10, `the CRM passes check: probe seeded companies, contacts, deals; generated tests pass (${JSON.stringify({ errors: check.errors, probe: check.probe, tests: check.tests })})`)
  const crmTry = ccli('try')
  ok(
    crmTry.status === 0 && ['team', 'companies', 'contacts', 'deals', 'tasks', 'activity', 'form /#/contact-us', 'pages'].every((n) => crmTry.stdout.includes(`✓ ${n}: `)) && crmTry.stdout.trim().endsWith('all passed') && !existsSync(join(capp, 'data.db')),
    `try passes on the crm example: every entity, the contact form, the pages; data.db untouched (${(crmTry.stdout + crmTry.stderr).trim()})`,
  )
  ok(readFileSync(join(capp, 'app', 'ui', 'pages', 'Deals.tsx'), 'utf8').includes('className="cr-kanban"') && readFileSync(join(capp, 'app', 'ui', 'pages', 'ContactCard.tsx'), 'utf8').includes('<DealsOfContact contactId={r.id} />'), 'deals are a kanban; the contact page has a Deals tab')

  // Five lanes fit at 1280px: 1280 - the 232px sidebar - 2 x 24px page gutter - a 15px scrollbar = 985px for the board.
  {
    const css = readFileSync(join(capp, 'app', 'ui', 'crmrails.css'), 'utf8')
    const px = (sel, prop) => Number(css.match(new RegExp(`(?:^|\\n)${sel.replace('.', '\\.')} \\{[^}]*?${prop}: (\\d+)px`))?.[1] ?? NaN)
    const space = { 'var(--space-2)': 8, 'var(--space-3)': 12 }
    const gap = space[css.match(/\n\.cr-kanban \{[^}]*?gap: ([^;]+);/)?.[1]] ?? NaN
    const need = 5 * px('.cr-lane', 'min-width') + 4 * gap
    ok(need <= 985 && /\n\.cr-kanban \{[^}]*overflow-x: auto/.test(css), `five kanban lanes fit beside the sidebar at 1280px (${need}px of 985px) and the board scrolls inside itself below that`)
  }

  // Leak probe on the generated CRM, and the flow test catching a move it should refuse.
  const dealsApi = join(capp, 'app', 'api', 'deals.ts')
  const dealsOriginal = edit(dealsApi, '    visibleTo(user, deals.ownerId),\n', '')
  const leak = JSON.parse(ccli('check').stdout)
  ok(leak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.fix.includes('deals.ownerId')), `the deals list without visibleTo is flagged (${JSON.stringify(leak.errors.map((e) => e.message))})`)
  writeFileSync(dealsApi, dealsOriginal)
  // A join without visibleTo: manager B's own deal linked to manager A's contact (an admin handed B the deal) shows A's contact.
  edit(dealsApi, '.leftJoin(contacts, and(eq(contacts.id, deals.contactId), visibleTo(user, contacts.ownerId)))', '.leftJoin(contacts, eq(contacts.id, deals.contactId))')
  const joinLeak = JSON.parse(ccli('check').stdout)
  const joinErr = joinLeak.errors.find((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.message.startsWith('GET /deals ') && e.message.includes('contacts'))
  ok(joinLeak.ok === false && joinErr && joinErr.fix.includes('visibleTo(user, contacts.ownerId)') && joinErr.fix.includes('deals.contactId'), `a list that joins contacts without visibleTo is flagged through a planted link from B's deal to A's contact (${JSON.stringify(joinLeak.errors.map((e) => e.message))})`)
  writeFileSync(dealsApi, dealsOriginal)
  const dealsDb = join(capp, 'app', 'db', 'deals.ts')
  const dealsDbOriginal = edit(dealsDb, "lead: ['qualified', 'lost'],", "lead: ['qualified', 'lost', 'proposal'],")
  const flow = JSON.parse(ccli('check').stdout)
  ok(flow.errors.some((e) => e.check === 'tests' && e.file?.includes('deals.test.ts')), `allowing lead → proposal fails the generated flow test (${JSON.stringify(flow.errors.map((e) => e.message))})`)
  writeFileSync(dealsDb, dealsDbOriginal)

  // CRM depth: what the example got from add tasks, views, bulk and comments, and the recipe behind them.
  const helpCrm = spawnSync('node', [CLI, 'help', 'crm'], { encoding: 'utf8' })
  const pagesTs = readFileSync(join(capp, 'app', 'ui', 'pages.ts'), 'utf8')
  const dealsPage = readFileSync(join(capp, 'app', 'ui', 'pages', 'Deals.tsx'), 'utf8')
  const dealCard = readFileSync(join(capp, 'app', 'ui', 'pages', 'DealCard.tsx'), 'utf8')
  ok(
    helpCrm.status === 0 && ['add tasks --on deals,contacts', 'POST /api/<plural>/bulk', 'GET /api/views?page=<plural>', 'crmrails:comments:', 'import dealComments'].every((x) => helpCrm.stdout.includes(x)) && pointsTo(agents, 'crm') &&
      ["'/my-tasks'", "'/tasks-calendar'"].every((x) => pagesTs.includes(x)) && ['<SavedViews', 'page="deals"', '<BulkBar', 'onChange={() => tick(r.id)}'].every((x) => dealsPage.includes(x)) && readFileSync(join(capp, 'app', 'ui', 'pages', 'Tasks.tsx'), 'utf8').includes("key: 'pick'") &&
      dealCard.includes('<Timeline ') && dealCard.includes('<TasksOfDeal dealId={r.id} />') && existsSync(join(capp, 'app', 'jobs', 'tasksDue1h.ts')),
    `the example has My tasks, a tasks calendar, saved views, bulk edit, a timeline and a Tasks tab on deals, a reminder before tasks are due; crmrails help crm says how (${helpCrm.stderr.trim()})`,
  )
  // Broken on purpose, with the generated tests out of the way so that the probe alone must see it:
  // a bulk route that does not filter by owner, and a timeline that does not check the deal first.
  const parked = join(work, 'crm-parked-tests')
  mkdirSync(parked, { recursive: true })
  const park = (name) => {
    writeFileSync(join(parked, name), readFileSync(join(capp, 'app', 'test', name), 'utf8'))
    rmSync(join(capp, 'app', 'test', name))
  }
  const unpark = (name) => writeFileSync(join(capp, 'app', 'test', name), readFileSync(join(parked, name), 'utf8'))
  park('deals-bulk.test.ts')
  const dealsApiText = readFileSync(dealsApi, 'utf8')
  writeFileSync(
    dealsApi,
    dealsApiText
      .replace('and(inArray(deals.id, ids), visibleTo(user, deals.ownerId))', 'inArray(deals.id, ids)')
      .replace('tx.delete(deals).where(visibleRow(user, before.id))', 'tx.delete(deals).where(eq(deals.id, before.id))')
      .replace('tx.update(deals).set(set).where(visibleRow(user, before.id))', 'tx.update(deals).set(set).where(eq(deals.id, before.id))'),
  )
  const bulkLeak = JSON.parse(ccli('check').stdout)
  ok(
    bulkLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.message.includes('POST /deals/bulk') && e.message.includes("manager A's rows (table deals)") && e.fix.includes('visibleTo')),
    `a bulk route that skips the owner filter is caught by the probe alone, tests removed (${JSON.stringify(bulkLeak.errors.map((e) => e.message))})`,
  )
  writeFileSync(dealsApi, dealsApiText)
  unpark('deals-bulk.test.ts')
  park('deals-comments.test.ts')
  edit(dealsApi, "    if (!(await db.select({ id: deals.id }).from(deals).where(visibleRow(user, id))).length) notFound('deal')\n    const comments = await db", '    const comments = await db')
  const notesLeak = JSON.parse(ccli('check').stdout)
  ok(
    notesLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.message.includes('GET /deals/:id/timeline') && e.fix.includes('deals.ownerId')),
    `a timeline that does not check the deal first hands manager A's comments to manager B: the probe alone fails it (${JSON.stringify(notesLeak.errors.map((e) => e.message))})`,
  )
  writeFileSync(dealsApi, dealsApiText)
  unpark('deals-comments.test.ts')
  ok(check.probe.bulk?.length === 4 && check.probe.seeded.includes('deal_comments') && check.probe.seeded.includes('saved_views'), `check probed four bulk routes, comments on deals and saved views (${JSON.stringify(check.probe)})`)

  // Any entity with a date gets a calendar; the generators refuse what they cannot do.
  const meetings = ccli('add', 'entity', 'meetings', 'topic:text:required', 'startsAt:datetime:required', 'contact:ref:contacts', '--calendar', 'startsAt')
  const closeOn = [ccli('add', 'entity', 'offers', 'title:text:required', 'validTo:date'), ccli('add', 'calendar', 'offers.validTo')]
  ok(
    meetings.status === 0 && meetings.stdout.includes('/#/meetings-calendar') && closeOn.every((r) => r.status === 0) && closeOn[1].stdout.includes('/#/offers-calendar') &&
      readFileSync(join(capp, 'app', 'ui', 'pages', 'OffersCalendar.tsx'), 'utf8').includes("monthRange(month, 'date')") && readFileSync(join(capp, 'app', 'ui', 'pages', 'Meetings.tsx'), 'utf8').includes("link('/meetings-calendar')"),
    `add entity --calendar and add calendar write month pages (${(meetings.stderr + closeOn.map((r) => r.stderr).join(' ')).trim()})`,
  )
  const refusals = [
    ccli('add', 'calendar', 'offers.title'),
    ccli('add', 'calendar', 'offers.validTo'),
    ccli('add', 'bulk', 'nosuch'),
    ccli('add', 'tasks', '--on', 'deals'),
    ccli('add', 'comments', 'deals'),
    ccli('add', 'views'),
    ccli('add', 'entity', 'notes', 'body:text', '--assign', '--shared'),
    ccli('add', 'entity', 'visits', 'added:date'),
  ]
  ok(
    refusals.every((r) => r.status !== 0) && refusals[0].stderr.includes('date or datetime field') && refusals[1].stderr.includes('already') && refusals[2].stderr.includes('no entity') && refusals[3].stderr.includes('tasks already exist') && refusals[4].stderr.includes('already exists') && refusals[5].stderr.includes('usage') && refusals[6].stderr.includes('--assign') && refusals[7].stderr.includes('addedFrom'),
    `wrong fields, missing entities, second runs and --assign on a shared table are refused (${refusals.map((r) => r.stderr.trim().split('\n')[0]).join(' | ')})`,
  )
  const calendarCheck = JSON.parse(ccli('check').stdout)
  ok(calendarCheck.ok && calendarCheck.tests.failed === 0, `the calendars pass check and their tests (${JSON.stringify({ errors: calendarCheck.errors, tests: calendarCheck.tests })})`)

  const CPORT = await freePort()
  await startServer({}, { cwd: capp, port: CPORT })
  try {
    const admin = session(CPORT)
    const mgr = session(CPORT)
    const mgr2 = session(CPORT)
    const anon = session(CPORT)
    ok((await anon('GET', '/contacts')).status === 401, 'anonymous cannot read contacts')
    await admin('POST', '/auth/setup', { email: 'admin@example.com', password: 'secret123', name: 'Admin' })
    for (const [who, email] of [[mgr, 'mgr@example.com'], [mgr2, 'mgr2@example.com']]) {
      await addPerson(admin, { email, name: email, port: CPORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const adminCo = (await admin('POST', '/companies', { name: 'Admin Corp' })).body
    const mgrCo = (await mgr('POST', '/companies', { name: 'Mgr LLC' })).body
    const ivan = (await mgr('POST', '/contacts', { name: 'Ivan', email: 'ivan@example.com', companyId: mgrCo.id })).body
    ok(ivan.id > 0 && ivan.companyId === mgrCo.id, 'manager creates a contact linked to own company')
    ok((await mgr('POST', '/contacts', { name: 'Sneaky', companyId: adminCo.id })).status === 404, "manager cannot link to admin's company")
    ok((await mgr('POST', '/contacts', { name: 'Bad', email: 'not-an-email' })).body.error?.includes('email'), 'invalid email gets a readable error')
    const mgrCos = (await mgr('GET', '/companies')).body.rows
    ok(mgrCos.length === 1 && mgrCos[0].name === 'Mgr LLC', 'manager sees only own companies')
    ok((await admin('GET', '/companies')).body.total === 2, 'admin sees all companies')
    ok((await mgr('DELETE', `/companies/${adminCo.id}`)).status === 404, "manager cannot delete admin's company")
    ok((await mgr2('GET', `/contacts/${ivan.id}`)).status === 404, "another manager gets 404 on the contact card")

    const deal = (await mgr('POST', '/deals', { title: 'Big deal', amountCents: 150000, contactId: ivan.id })).body
    ok(deal.stage === 'lead', 'deal starts as lead')
    ok((await mgr('PATCH', `/deals/${deal.id}`, { stage: 'won' })).status === 409, 'a deal cannot jump from lead to won')
    for (const stage of ['qualified', 'proposal', 'won']) await mgr('PATCH', `/deals/${deal.id}`, { stage })
    ok((await mgr('GET', `/deals/${deal.id}`)).body.stage === 'won', 'the kanban moves lead → qualified → proposal → won')
    ok((await admin('PATCH', `/deals/${deal.id}`, { stage: 'lost' })).status === 200, "admin can move a manager's deal")
    ok((await mgr2('PATCH', `/deals/${deal.id}`, { stage: 'lead' })).status === 404, "another manager cannot move it")
    ok((await mgr('GET', '/deals')).body.rows[0].contactName === 'Ivan', 'deal list carries the contact name')
    ok((await mgr('POST', '/deals', { title: 'Sneaky deal', companyId: adminCo.id })).status === 404, "manager cannot link a deal to admin's company")
    ok((await mgr('GET', '/activity')).body.some((a) => a.entity === 'deal' && a.summary.includes('→ won')), 'activity log records the stage move')
    const history = (await mgr('GET', `/activity?entity=contact&entityId=${ivan.id}`)).body
    ok(history.length >= 1 && history.every((a) => a.entity === 'contact' && a.entityId === ivan.id), 'activity filters by entity and entityId')
    const mgrId = (await admin('GET', '/users')).body.find((u) => u.email === 'mgr@example.com').id
    ok((await admin('DELETE', `/users/${mgrId}`)).status === 409, 'cannot delete a user who still owns records')
    const mgr2Id = (await admin('GET', '/users')).body.find((u) => u.email === 'mgr2@example.com').id

    // Tasks: a task belongs to its assignee. Due an hour ago, so it is in My tasks whatever the time of day.
    const hoursFromNow = (h) => new Date(Date.now() + h * 3600_000).toISOString()
    const task = await admin('POST', '/tasks', { title: 'Call Ivan', due: hoursFromNow(-1), dealId: deal.id, ownerId: mgrId })
    ok(task.status === 200 && task.body.ownerId === mgrId && task.body.status === 'open', `an admin gives manager A a task on A's deal (${JSON.stringify(task.body)})`)
    const endOfDay = new Date()
    endOfDay.setHours(23, 59, 59, 999)
    const myTasks = (await mgr('GET', `/tasks?ownerId=${mgrId}&status=open&dueTo=${encodeURIComponent(endOfDay.toISOString())}`)).body.rows
    ok(myTasks.length === 1 && myTasks[0].id === task.body.id && myTasks[0].dealName === 'Big deal', `it is A's only task in My tasks, with the deal's name (${JSON.stringify(myTasks)})`)
    ok((await mgr('GET', `/tasks?dealId=${deal.id}`)).body.rows.some((t) => t.id === task.body.id), "and on the deal's Tasks tab")
    ok((await mgr2('GET', `/tasks/${task.body.id}`)).status === 404 && (await mgr2('GET', '/tasks')).body.total === 0 && (await mgr2('PATCH', `/tasks/${task.body.id}`, { status: 'done' })).status === 404, "manager B neither opens, lists nor closes A's task")
    ok((await mgr2('POST', '/tasks', { title: 'Sneaky', due: hoursFromNow(1), dealId: deal.id })).status === 404, "manager B cannot put a task on A's deal")
    const handed = await mgr('POST', '/tasks', { title: 'Send the contract', due: hoursFromNow(-1), ownerId: mgr2Id })
    ok(handed.status === 200 && (await mgr2('GET', `/tasks/${handed.body.id}`)).status === 200 && (await mgr('GET', `/tasks/${handed.body.id}`)).status === 404, "A hands a task to B: it is B's now, and A no longer sees it")
    ok((await mgr('POST', '/tasks', { title: 'Nobody', due: hoursFromNow(1), ownerId: 999999 })).status === 404, 'a task cannot go to someone outside the team')
    ok((await mgr('PATCH', `/tasks/${task.body.id}`, { status: 'done' })).status === 200 && (await mgr('GET', `/tasks?ownerId=${mgrId}&status=open`)).body.total === 0, 'A marks it done: My tasks is empty')
    // The tasks calendar asks the list for one month: A's task is in its month, not in the next, and B's is not in A's.
    const due = new Date(task.body.due)
    const monthOf = (m) => `dueFrom=${encodeURIComponent(new Date(due.getFullYear(), due.getMonth() + m, 1).toISOString())}&dueTo=${encodeURIComponent(new Date(new Date(due.getFullYear(), due.getMonth() + m + 1, 1).getTime() - 1).toISOString())}&limit=500`
    const calendar = (await mgr('GET', `/tasks?${monthOf(0)}`)).body.rows.map((t) => t.id)
    ok(calendar.includes(task.body.id) && !calendar.includes(handed.body.id) && !(await mgr('GET', `/tasks?${monthOf(1)}`)).body.rows.some((t) => t.id === task.body.id), `the tasks calendar: A's task in its month and not the next; B's task not in A's calendar (${JSON.stringify(calendar)})`)

    // Saved views: personal named filters.
    const view = await mgr('POST', '/views', { page: 'deals', name: 'Lost ones', filters: { stage: 'lost' } })
    ok(view.status === 200 && (await mgr('GET', '/views?page=deals')).body.map((v) => v.name).join() === 'Lost ones', 'A saves a view of the deals list')
    ok((await mgr2('GET', '/views?page=deals')).body.length === 0 && (await admin('GET', '/views?page=deals')).body.length === 0 && (await mgr2('DELETE', `/views/${view.body.id}`)).status === 404, "B and the admin do not see A's view, and B cannot delete it")
    const viewed = (await mgr('GET', `/deals?${new URLSearchParams(view.body.filters)}`)).body.rows
    ok(viewed.length === 1 && viewed[0].stage === 'lost', `A's view narrows the deals as saved (${JSON.stringify(viewed.map((d) => d.stage))})`)
    ok((await admin('GET', `/deals?ownerId=${mgrId}`)).body.rows.every((d) => d.ownerId === mgrId) && (await mgr2('GET', `/deals?ownerId=${mgrId}`)).body.rows.length === 0, "the admin narrows the deals to one manager; B asking for A's deals gets none")

    // Bulk edit: every row or none; another manager's rows never.
    const [one, two] = [(await mgr('POST', '/deals', { title: 'Bulk one' })).body, (await mgr('POST', '/deals', { title: 'Bulk two' })).body]
    const moved = await mgr('POST', '/deals/bulk', { ids: [one.id, two.id], set: { stage: 'qualified' } })
    ok(moved.status === 200 && moved.body.changed === 2 && (await mgr('GET', `/deals/${two.id}`)).body.stage === 'qualified', 'A moves two own deals to qualified at once')
    ok((await mgr('POST', '/deals/bulk', { ids: [one.id], set: { stage: 'won' } })).status === 409, 'a bulk move the flow does not allow answers 409')
    const bDeal = (await mgr2('POST', '/deals', { title: 'B deal' })).body
    const mixed = await mgr2('POST', '/deals/bulk', { ids: [one.id, bDeal.id], delete: true })
    const foreign = await mgr2('POST', '/deals/bulk', { ids: [one.id], set: { stage: 'lost' } })
    ok(mixed.status === 404 && foreign.status === 404 && (await mgr('GET', `/deals/${one.id}`)).body.stage === 'qualified' && (await mgr2('GET', `/deals/${bDeal.id}`)).status === 200, `B's bulk edit with A's deal is refused whole: A's deal unchanged, B's own not deleted either (${mixed.status} ${foreign.status})`)
    ok((await mgr('POST', '/deals/bulk', { ids: [two.id], set: { ownerId: mgr2Id } })).status === 403, 'a manager cannot hand deals to another manager')
    ok((await admin('POST', '/deals/bulk', { ids: [two.id], set: { ownerId: mgr2Id } })).status === 200 && (await mgr2('GET', `/deals/${two.id}`)).status === 200 && (await mgr('GET', `/deals/${two.id}`)).status === 404, "the admin hands A's deal to B")

    // Comments and history: whoever may see the deal; who changed what.
    const note = await mgr('POST', `/deals/${one.id}/comments`, { body: 'Budget approved' })
    const bossNote = await admin('POST', `/deals/${one.id}/comments`, { body: 'Good, push for Friday' })
    const items = (await mgr('GET', `/deals/${one.id}/timeline`)).body.items
    ok(note.status === 200 && items.filter((i) => i.kind === 'comment').length === 2 && items.some((i) => i.kind === 'updated' && i.text.includes('stage lead → qualified') && i.who === 'mgr@example.com'), `the deal's timeline has both comments and the bulk stage move, with who made it (${JSON.stringify(items.map((i) => [i.kind, i.who, i.text]))})`)
    ok((await mgr2('GET', `/deals/${one.id}/timeline`)).status === 404 && (await mgr2('POST', `/deals/${one.id}/comments`, { body: 'Sneaky' })).status === 404, "B neither reads nor writes comments on A's deal")
    ok((await mgr('DELETE', `/deals/${one.id}/comments/${bossNote.body.id}`)).status === 403 && (await mgr('DELETE', `/deals/${one.id}/comments/${note.body.id}`)).status === 200, "A deletes A's own comment, not the admin's")

    // The public form: a visitor becomes a contact and a lead deal owned by the first admin.
    ok((await anon('POST', '/forms/contact-us', { name: 'Visitor One', email: 'v1@example.com', notes: 'call me' })).body.ok === true, 'anonymous visitor submits the public form')
    const adminDeals = (await admin('GET', '/deals')).body.rows
    ok(adminDeals.some((d) => d.title === 'Contact us: Visitor One' && d.stage === 'lead' && d.contactName === 'Visitor One'), 'the form creates a lead deal for the admin')
    ok(!(await mgr('GET', '/deals')).body.rows.some((d) => d.title.startsWith('Contact us')), 'a manager does not see web-form leads')
    const visitor = (await admin('GET', '/contacts')).body.rows.find((c) => c.name === 'Visitor One')
    ok((await mgr('GET', `/contacts/${visitor.id}`)).status === 404, "manager gets 404 on the admin's contact card")
    ok((await anon('POST', '/forms/contact-us', { name: 'Bot', email: 'b@example.com', website: 'spam.example' })).body.ok === true, 'honeypot submission is accepted silently')
    ok(!(await admin('GET', '/contacts')).body.rows.some((c) => c.name === 'Bot'), 'honeypot submission stores nothing')
    ok((await anon('POST', '/forms/contact-us', { email: 'x@example.com' })).status === 400, 'a form without the required name is refused')
    await anon('POST', '/forms/contact-us', { name: 'Visitor 4', phone: '1' })
    await anon('POST', '/forms/contact-us', { name: 'Visitor 5', phone: '1' })
    const limited = await anon('POST', '/forms/contact-us', { name: 'Visitor 6', phone: '1' })
    ok(limited.status === 429, `sixth submission in 10 minutes is rate-limited (${limited.status})`)
  } finally {
    await stopServer()
  }
}

// ---- frozen packs: kept off the default path; their files still pass the check, and the portal rules still bite ----
async function frozenSection() {
  const fapp = join(work, 'frozen')
  const fcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: fapp, encoding: 'utf8' })
  ok(createSync(['frozen', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for the frozen packs')
  const refused = fcli('add', 'helpdesk')
  ok(refused.status !== 0 && refused.stderr.includes('--frozen'), `add <pack> without --frozen is refused (${refused.stderr.trim()})`)
  ok(fcli('add', 'helpdesk', '--frozen').status === 0 && fcli('add', 'shop', '--frozen').status === 0, 'add helpdesk --frozen, add shop --frozen (they bring the old crm and portal)')
  const fc = JSON.parse(fcli('check').stdout)
  ok(fc.ok && fc.probe.seeded.includes('tickets') && fc.probe.seeded.includes('orders') && !fc.probe.seeded.includes('products') && fc.tests.failed === 0 && fc.tests.passed >= 22 && !fc.warnings.some((w) => w.check === 'i18n'), `the frozen packs pass check in Russian (${JSON.stringify({ errors: fc.errors, probe: fc.probe, tests: fc.tests, warnings: fc.warnings.slice(0, 3) })})`)
  // GET /api/activity of the frozen crm renders each line for its reader, as the activity pack does: a manager reads a line
  // of their own whose e-mail part needs the team (admins) without the e-mail, and no stored marks.
  {
    const adb = join(fapp, 'activity-smoke.db')
    const script = `const { runMigrations, db } = await import('./app/db/client.ts'); await runMigrations()
const s = await import('./app/db/schema.ts'); const { hashToken } = await import('./app/api/_signin.ts'); const { onlyFor } = await import('./app/api/_events.ts'); const { api } = await import('./app/api/index.ts')
const [m] = await db.insert(s.users).values({ email: 'm@example.com', name: 'M', passwordHash: 'x', role: 'manager' }).returning({ id: s.users.id })
await db.insert(s.sessions).values({ id: hashToken('sid-smoke'), userId: m.id, expiresAt: new Date(Date.now() + 3600e3) })
await db.insert(s.activities).values({ userId: m.id, entity: 'contacts', entityId: 1, action: 'updated', summary: 'Wrote to ' + onlyFor('users', 'olga@example.com', 'a person') })
const r = await api.request('/api/activity', { headers: { cookie: 'sid=sid-smoke' } })
console.log(JSON.stringify(await r.json()))`
    const res = spawnSync('bun', ['-e', script], { cwd: fapp, encoding: 'utf8', env: { ...process.env, DATABASE_PATH: adb, NODE_ENV: 'test' } })
    rmSync(adb, { force: true }); rmSync(`${adb}-wal`, { force: true }); rmSync(`${adb}-shm`, { force: true })
    let rows = null
    try { rows = JSON.parse(res.stdout.trim().split('\n').pop()) } catch {}
    ok(Array.isArray(rows) && rows.length === 1 && rows[0].summary === 'Wrote to a person' && !('by' in rows[0]) && !('userId' in rows[0]), `the frozen crm's Activity shows a line as its reader may read it (${res.stdout.trim().slice(-300)} ${res.stderr.trim().slice(-300)})`)
    // crmrails upgrade does the same to the frozen crm's activity.ts as 0.9 wrote it
    const { ensureDates } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'upgrade.mjs')).href)
    const now = readFileSync(join(ROOT, 'frozen', 'crm', 'files', 'app', 'api', 'activity.ts'), 'utf8')
    const was = now.replace("import { forReader } from './_events'\n", '').replace('        by: activities.userId,\n', '').replace("    return c.json(rows.map(({ by, ...r }) => ({ ...r, summary: forReader(c.get('user'), r.summary, by) })))\n", '    return c.json(rows)\n')
    const d = mkdtempSync(join(tmpdir(), 'crmrails-act-'))
    mkdirSync(join(d, 'app', 'api'), { recursive: true })
    mkdirSync(join(d, 'app', 'ui'), { recursive: true })
    writeFileSync(join(d, 'app', 'ui', 'kit.tsx'), readFileSync(join(fapp, 'app', 'ui', 'kit.tsx'), 'utf8'))
    writeFileSync(join(d, 'app', 'api', '_events.ts'), readFileSync(join(fapp, 'app', 'api', '_events.ts'), 'utf8'))
    writeFileSync(join(d, 'app', 'api', 'activity.ts'), was)
    writeFileSync(join(d, 'crmrails.json'), readFileSync(join(fapp, 'crmrails.json'), 'utf8'))
    const up = ensureDates(d)
    const after = readFileSync(join(d, 'app', 'api', 'activity.ts'), 'utf8')
    rmSync(d, { recursive: true, force: true })
    ok(!was.includes('forReader') && after.includes("summary: forReader(c.get('user'), r.summary, by)") && after.includes('by: activities.userId') && after.includes("import { forReader } from './_events'") && !up.byHand.length, `crmrails upgrade renders the frozen crm's Activity per reader (${JSON.stringify(up)})`)
  }
  const addCars = fcli('add', 'entity', 'cars', 'make:text!', '--parent', 'contacts', '--title', 'Машины')
  ok(addCars.status === 0 && !existsSync(join(fapp, 'app', 'api', '_activity.ts')) && readFileSync(join(fapp, 'app', 'api', 'cars.ts'), 'utf8').includes("from './_crm'"), `add entity on the frozen crm logs through its _crm.ts (${addCars.stderr.trim()})`)
  const carsCheck = JSON.parse(fcli('check').stdout)
  ok(carsCheck.ok && readFileSync(join(fapp, 'app', 'ui', 'pages', 'ContactCard.tsx'), 'utf8').includes('<CarsOfContact contactId={contactId} />'), `check is green; the frozen contact page got a Cars tab (${JSON.stringify(carsCheck.errors)})`)

  const portalApi = join(fapp, 'app', 'api', 'portal-requests.ts')
  const portalOriginal = edit(portalApi, ".where(mine(c.get('account'), requests.contactId)).orderBy", '.orderBy')
  const portalLeak = JSON.parse(fcli('check').stdout)
  ok(portalLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/portal-requests.ts' && e.message.includes('another customer')), `a portal list without mine() is flagged (${JSON.stringify(portalLeak.errors.map((e) => e.check + ' ' + e.file))})`)
  writeFileSync(portalApi, portalOriginal.replace("import { mine, requirePortal, type PortalEnv } from './_portal'", "import { mine, type PortalEnv } from './_portal'").replace(".use('*', requirePortal)", ''))
  const portalOpen = JSON.parse(fcli('check').stdout)
  ok(portalOpen.errors.some((e) => e.check === 'auth' && e.file === 'app/api/portal-requests.ts' && e.message.includes('requirePortal')) && portalOpen.errors.some((e) => e.check === 'access' && e.file === 'app/api/portal-requests.ts'), 'a portal file without requirePortal is flagged')
  writeFileSync(portalApi, portalOriginal.replace(".use('*', requirePortal)", ".use('*', requireUser)").replace("import { rateLimit } from './_guard'", "import { rateLimit, requireUser } from './_guard'"))
  const portalStaff = JSON.parse(fcli('check').stdout)
  ok(portalStaff.errors.some((e) => e.check === 'access' && e.file === 'app/api/portal-requests.ts' && e.message.includes('staff session')), `a portal file guarded by requireUser answers staff and is flagged (${JSON.stringify(portalStaff.errors.map((e) => e.message))})`)
  writeFileSync(portalApi, portalOriginal)
  const portalTicketsApi = join(fapp, 'app', 'api', 'portal-tickets.ts')
  const portalTicketsOriginal = edit(portalTicketsApi, "db.select(fields).from(tickets).where(mine(c.get('account'), tickets.contactId)).orderBy", 'db.select(fields).from(tickets).orderBy')
  const hdPortalLeak = JSON.parse(fcli('check').stdout)
  ok(hdPortalLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/portal-tickets.ts' && e.fix.includes('mine(') && e.fix.includes('tickets.contactId')), `portal tickets without mine() are flagged (${JSON.stringify(hdPortalLeak.errors.map((e) => e.message))})`)
  writeFileSync(portalTicketsApi, portalTicketsOriginal)
  const shopApi = join(fapp, 'app', 'api', 'shop.ts')
  const shopOriginal = edit(shopApi, ".get('/products', async (c) => c.json(await activeProducts()))", ".get('/products', async (c) => c.json(await db.select().from(orders)))")
  const shopLeak = JSON.parse(fcli('check').stdout)
  ok(shopLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/shop.ts' && e.message.includes('public GET /shop/products') && e.message.includes('orders')), `a storefront endpoint that returns orders fails the check (${JSON.stringify(shopLeak.errors.map((e) => e.message))})`)
  writeFileSync(shopApi, shopOriginal)
}


/** A zip archive (deflated entries): enough to write a small .xlsx. */
function zip(files) {
  const locals = []
  const central = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content)
    const packed = deflateRawSync(data)
    const crc = crc32(data)
    const nameBuf = Buffer.from(name)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(packed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(8, 10)
    entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(packed.length, 20)
    entry.writeUInt32LE(data.length, 24)
    entry.writeUInt16LE(nameBuf.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(local, nameBuf, packed)
    central.push(entry, nameBuf)
    offset += 30 + nameBuf.length + packed.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length / 2, 8)
  end.writeUInt16LE(central.length / 2, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}

/** An .xlsx with an empty first sheet "Notes" and the data on "Clients" (shared, inline and rich-text strings, numbers). */
function clientsXlsx() {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  const s = (i, ref) => `<c r="${ref}" t="s"><v>${i}</v></c>`
  const inline = (text, ref) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
  const sheet2 = [
    `<row r="1">${s(0, 'A1')}${s(1, 'B1')}${s(2, 'C1')}${s(3, 'D1')}</row>`,
    `<row r="2"><c r="A2"><v>5001</v></c>${s(4, 'B2')}${inline(' Olga@Example.com ', 'C2')}${s(5, 'D2')}</row>`,
    `<row r="3"><c r="A3"><v>5002</v></c>${s(6, 'B3')}<c r="C3" s="1"/>${s(5, 'D3')}</row>`,
    `<row r="4"><c r="A4"><v>5003</v></c>${inline('Nobody &amp; Co', 'B4')}${inline('C9', 'D4')}</row>`,
  ].join('')
  return zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook ${ns}><sheets><sheet name="Notes" sheetId="1" r:id="rId1"/><sheet name="Clients" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>',
    'xl/sharedStrings.xml': `<?xml version="1.0" encoding="UTF-8"?><sst ${ns} count="7" uniqueCount="7"><si><t>Client ID</t></si><si><t>Full name</t></si><si><t>E-mail</t></si><si><t>Company</t></si><si><t>Olga Petrova</t></si><si><t>C1</t></si><si><r><t>Пёт</t></r><r><rPr><b/></rPr><t>р</t></r></si></sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData/></worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>${sheet2}</sheetData></worksheet>`,
  })
}

// ---- crmrails import: a fake SaaS (paged four ways, rate-limited, flaky), resume, undo, CSV/XLSX/JSON, owners, POST lists, OAuth2, opening rows, history, the config guard ----
async function importSection() {
  const base = join(work, 'imp')
  mkdirSync(base, { recursive: true })
  const iapp = join(base, 'app')
  const icli = (...args) => spawnSync('node', [CLI, ...args], { cwd: iapp, encoding: 'utf8' })
  const out = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  const brief = (r) => JSON.stringify({ ...r, rejects: r.rejects?.map((x) => x.reason) }).slice(0, 900)
  const db = (script) => sqlite(join(iapp, 'data.db'), script)
  const count = (table, where = '1 = 1') => db(`(db) => db.query("SELECT count(*) AS n FROM ${table} WHERE ${where}").get().n`)
  const snaps = () => (existsSync(join(iapp, '.crmrails', 'snapshots')) ? readdirSync(join(iapp, '.crmrails', 'snapshots')).length : 0)

  ok(createSync(['app', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create the crm example for imports')
  const FPORT = await freePort()
  const TOKEN = 'fake-' + Math.random().toString(36).slice(2)
  const HOOK = 'hook-' + Math.random().toString(36).slice(2)
  const fake = spawn('node', [join(ROOT, 'scripts', 'fake-saas.mjs'), String(FPORT)], { env: { ...process.env, FAKE_SAAS_TOKEN: TOKEN, FAKE_HOOK_TOKEN: HOOK }, stdio: 'ignore' })
  const control = (cmd) => fetch(`http://127.0.0.1:${FPORT}/_control`, { method: 'POST', body: JSON.stringify(cmd) })
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${FPORT}/_stats`)).ok) break
      } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    mkdirSync(join(iapp, 'imports'), { recursive: true })
    writeFileSync(join(iapp, '.env'), (existsSync(join(iapp, '.env')) ? readFileSync(join(iapp, '.env'), 'utf8') : '') + `FAKE_SAAS_TOKEN=${TOKEN}\n`)
    const config = {
      source: 'fake',
      baseUrl: `http://127.0.0.1:${FPORT}/v1`,
      auth: { type: 'bearer', env: 'FAKE_SAAS_TOKEN' },
      retry: { times: 4, baseMs: 20 },
      entities: {
        companies: {
          endpoint: '/organizations',
          pagination: { style: 'offset', param: 'offset', sizeParam: 'limit', size: 5 },
          rateLimit: { perSecond: 2 },
          items: 'data',
          id: 'id',
          fields: { name: 'attributes.name', website: 'attributes.web.url', notes: { path: 'tags', transform: 'join' } },
        },
        contacts: {
          endpoint: '/people',
          pagination: { style: 'page', param: 'page', sizeParam: 'per_page', size: 5 },
          items: 'results',
          id: 'id',
          fields: {
            name: { template: '{first_name} {last_name}' },
            email: { path: 'emails.0.value', transform: ['trim', 'lower'] },
            phone: { path: 'phones[0]', transform: 'digits' },
            companyId: { ref: 'companies', path: 'org.id' },
          },
        },
        deals: {
          endpoint: '/deals',
          pagination: { style: 'cursor', param: 'cursor', next: 'next_cursor' },
          query: { limit: 4 },
          items: 'items',
          id: 'id',
          fields: { title: 'title', amountCents: { path: 'value', transform: 'cents' }, stage: { path: 'status', map: { open: 'lead', won: 'won', lost: 'lost' } }, contactId: { ref: 'contacts', path: 'person_id' } },
        },
        projects: {
          endpoint: '/projects',
          pagination: { style: 'link', next: 'header' },
          id: 'id',
          fields: { name: 'name', budgetCents: { path: 'budget', transform: 'cents' }, startsOn: 'start', companyId: { ref: 'companies', path: 'company' } },
        },
      },
    }
    writeFileSync(join(iapp, 'imports', 'fake.json'), JSON.stringify(config, null, 2) + '\n')

    // (create took the first snapshot, the app as created)
    const snapsCreated = snaps()
    const noCols = out(icli('import', 'companies', 'imports/fake.json'))
    ok(noCols.ok === false && noCols.error?.includes('bunx crmrails add external companies') && noCols.snapshot === null && snaps() === snapsCreated, `a table without external columns is refused with the command that adds them, and no snapshot is left (${brief(noCols)})`)
    const ext = icli('add', 'external', 'companies', 'contacts', 'deals')
    ok(ext.status === 0 && ext.stdout.includes('migration: created') && readFileSync(join(iapp, 'app', 'db', 'contacts.ts'), 'utf8').includes("uniqueIndex('contacts_external').on(t.externalSource, t.externalId)"), `add external adds the columns, a unique index and a migration (${ext.stdout.trim()}${ext.stderr.trim()})`)
    const proj = icli('add', 'entity', 'projects', 'name:text!', 'budget:money', 'startsOn:date', '--parent', 'companies', '--external')
    ok(proj.status === 0 && readFileSync(join(iapp, 'app', 'db', 'projects.ts'), 'utf8').includes("externalId: text('external_id')"), `add entity --external writes the columns into the new table (${proj.stderr.trim()})`)
    const extCheck = JSON.parse(icli('check').stdout)
    ok(extCheck.ok, `check is green with external columns and an import config (${JSON.stringify(extCheck.errors)})`)

    const noUsers = out(icli('import', 'companies', 'imports/fake.json'))
    ok(noUsers.ok === false && noUsers.error?.includes('first account'), `without users the import says to create the first account (${brief(noUsers)})`)
    const IPORT = await freePort()
    await startServer({}, { cwd: iapp, port: IPORT })
    await session(IPORT)('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    await stopServer()

    const cos = out(icli('import', 'companies', 'imports/fake.json'))
    ok(cos.ok && cos.created === 12 && cos.pages === 3 && cos.retries >= 1 && cos.rateLimited === 0 && cos.snapshot, `offset pages: 12 companies; a dropped call is retried; perSecond keeps it under the limit (${brief(cos)})`)
    ok(db("(db) => db.query(\"SELECT website, notes FROM companies WHERE external_id = 'org_3'\").get()").website === 'https://org3.example', 'nested paths are read (attributes.web.url)')

    const dry = out(icli('import', 'contacts', 'imports/fake.json', '--dry-run'))
    const reasons = (dry.rejects ?? []).map((r) => r.reason).join(' | ')
    ok(dry.ok && dry.dryRun && dry.created === 21 && dry.rejected === 2 && count('contacts') === 0 && dry.snapshot === null, `dry run reports 21 to create and 2 rejected, writes nothing (${brief(dry)})`)
    ok(reasons.includes('external id org_999') && reasons.includes('name is required') && dry.rateLimited >= 1, `rejects say why (missing company, empty name); a 429 was waited out (${reasons}; rateLimited ${dry.rateLimited})`)

    await control({ down: { path: '/v1/people', fromPage: 3 } })
    const broken = icli('import', 'contacts', 'imports/fake.json')
    const stopped = out(broken)
    ok(broken.status === 1 && stopped.ok === false && stopped.stoppedAt === 'page 3' && stopped.next?.includes('continues from page 3') && count('contacts') === 9, `an API that keeps failing stops the import at page 3 with pages 1-2 saved (${brief(stopped)}; ${count('contacts')} contacts)`)
    await control({ down: null })
    const resumed = out(icli('import', 'contacts', 'imports/fake.json'))
    ok(resumed.ok && resumed.resumedFrom === 'page 3' && resumed.created === 21 && resumed.rejected === 2 && count('contacts') === 21 && count('contacts', "external_source = 'fake'") === 21, `the same command again continues from page 3, no duplicates (${brief(resumed)})`)
    const c1 = db("(db) => db.query(\"SELECT c.name, c.email, c.phone, co.external_id AS company FROM contacts c JOIN companies co ON co.id = c.company_id WHERE c.external_id = '1001'\").get()")
    ok(c1?.name === 'First1 Last1' && c1.email === 'person1@example.com' && c1.phone === '+15550000001' && c1.company === 'org_1', `template, trim+lower, digits and the company link by external id (${JSON.stringify(c1)})`)
    const snapsBefore = snaps()
    const again = out(icli('import', 'contacts', 'imports/fake.json'))
    ok(again.ok && again.created === 0 && again.updated === 0 && again.unchanged === 21 && again.snapshot === null && snaps() === snapsBefore, `a second import changes nothing and leaves no snapshot (${brief(again)})`)

    const deals = out(icli('import', 'deals', 'imports/fake.json'))
    const d1 = db("(db) => db.query(\"SELECT amount_cents AS cents, stage FROM deals WHERE external_id = 'd1'\").get()")
    ok(deals.ok && deals.created === 7 && deals.rejected === 2 && d1?.cents === 100050 && d1.stage === 'won', `cursor pages: 7 deals, "1 000,50" → 100050 cents, status mapped to stage; the deal of a rejected person and an unknown status are rejected (${brief(deals)} ${JSON.stringify(d1)})`)
    const projects = out(icli('import', 'projects', 'imports/fake.json'))
    const p2 = db("(db) => db.query(\"SELECT budget_cents AS cents, starts_on AS starts FROM projects WHERE external_id = 'p2'\").get()")
    ok(projects.ok && projects.created === 7 && projects.pages === 3 && p2?.cents === 200099 && p2.starts === Date.parse('2026-02-15') / 1000, `Link header pages: 7 projects into an entity made with --external (${brief(projects)} ${JSON.stringify(p2)})`)

    await control({ set: { path: '/v1/people', id: 1001, field: 'first_name', value: 'Ivan' } })
    const upd = out(icli('import', 'contacts', 'imports/fake.json'))
    const nameOf1001 = () => db("(db) => db.query(\"SELECT name FROM contacts WHERE external_id = '1001'\").get().name")
    ok(upd.ok && upd.updated === 1 && upd.unchanged === 20 && nameOf1001() === 'Ivan Last1', `a changed record is updated in place (${brief(upd)})`)
    // A row changed after the import (not by it): undo of the import would lose it, so it refuses and says what.
    const notesOf2 = () => db("(db) => db.query(\"SELECT notes FROM companies WHERE external_id = 'org_2'\").get().notes")
    const notes2 = notesOf2()
    db("(db) => db.run(\"UPDATE companies SET notes = 'called them after the import' WHERE external_id = 'org_2'\")")
    const afterImport = icli('undo')
    ok(afterImport.status !== 0 && afterImport.stdout.includes('Companies (1 changed)') && nameOf1001() === 'Ivan Last1' && notesOf2() === 'called them after the import', `undo of an import refuses when a row was changed after it, and says what would be lost (${afterImport.stdout.trim()}${afterImport.stderr.trim().slice(-200)})`)
    db(`(db) => db.run(${JSON.stringify(`UPDATE companies SET notes = ${notes2 === null ? 'NULL' : `'${String(notes2).replace(/'/g, "''")}'`} WHERE external_id = 'org_2'`)})`)
    const undo1 = icli('undo')
    ok(undo1.status === 0 && nameOf1001() === 'First1 Last1' && count('contacts') === 21, `undo reverts the last import (${undo1.stdout.trim().split('\n')[0]})`)
    const undo2 = icli('undo')
    ok(undo2.status === 0 && count('projects') === 0 && count('deals') === 7, `undo again reverts the import before it (${undo2.stdout.trim().split('\n')[0]})`)

    // Files: CSV without a config, XLSX through a config, JSON with --items.
    mkdirSync(join(iapp, 'data'), { recursive: true })
    writeFileSync(join(iapp, 'data', 'companies.csv'), '﻿Code;Name;Website;Notes\r\nC1;"Acme; Inc";acme.example;"says ""hi"""\r\nC2;Beta;;\r\nC3;Гамма;;\r\n')
    const csv = out(icli('import', 'companies', 'data/companies.csv', '--id', 'Code'))
    const acme = db("(db) => db.query(\"SELECT id, name, notes, external_source AS src FROM companies WHERE external_id = 'C1'\").get()")
    ok(csv.ok && csv.created === 3 && acme?.name === 'Acme; Inc' && acme.notes === 'says "hi"' && acme.src === 'companies', `CSV with ; quotes and a BOM, columns matched by name, source = file name (${brief(csv)} ${JSON.stringify(acme)})`)
    ok(out(icli('import', 'companies', 'data/companies.csv', '--id', 'Code')).unchanged === 3, 'the same CSV again: 3 unchanged')
    // The column chosen as the id is a field too: --id Email keeps the e-mail in contacts.email, any case of the name.
    writeFileSync(join(iapp, 'data', 'people.csv'), 'Name,Email\r\nIda Id,ida@example.com\r\nIvo Id,ivo@example.com\r\n')
    const byEmail = out(icli('import', 'contacts', 'data/people.csv', '--id', 'Email'))
    const ida = db("(db) => db.query(\"SELECT email, external_id AS ext FROM contacts WHERE external_source = 'people' AND name = 'Ida Id'\").get()")
    ok(byEmail.ok && byEmail.created === 2 && ida?.ext === 'ida@example.com' && ida.email === 'ida@example.com', `--id Email: the id column also fills the email field (${brief(byEmail)} ${JSON.stringify(ida)})`)
    writeFileSync(join(iapp, 'data', 'people2.csv'), 'Name,Email\r\nUna Id,una@example.com\r\n')
    const byLower = out(icli('import', 'contacts', 'data/people2.csv', '--id', 'email'))
    const una = db("(db) => db.query(\"SELECT email, external_id AS ext FROM contacts WHERE external_source = 'people2'\").get()")
    ok(byLower.ok && byLower.created === 1 && una?.ext === 'una@example.com' && una.email === 'una@example.com', `--id email matches the Email column and fills the field (${brief(byLower)} ${JSON.stringify(una)})`)
    const noId = out(icli('import', 'companies', 'data/companies.csv'))
    ok(noId.ok === false && noId.error?.includes('--id'), `a file without an id column asks for --id (${brief(noId)})`)
    writeFileSync(join(iapp, 'data', 'clients.xlsx'), clientsXlsx())
    writeFileSync(
      join(iapp, 'imports', 'oldcrm.json'),
      JSON.stringify({ source: 'oldcrm', file: 'data/clients.xlsx', sheet: 'Clients', entities: { contacts: { id: 'Client ID', fields: { name: 'Full name', email: { path: 'E-mail', transform: ['trim', 'lower'] }, companyId: { ref: 'companies', source: 'companies', path: 'Company' } } } } }, null, 2),
    )
    const xlsx = out(icli('import', 'contacts', 'imports/oldcrm.json'))
    const olga = db("(db) => db.query(\"SELECT name, email, company_id AS co FROM contacts WHERE external_source = 'oldcrm' AND external_id = '5001'\").get()")
    const petr = db("(db) => db.query(\"SELECT name FROM contacts WHERE external_source = 'oldcrm' AND external_id = '5002'\").get()")
    ok(xlsx.ok && xlsx.created === 2 && xlsx.rejected === 1 && olga?.email === 'olga@example.com' && olga.co === acme?.id && petr?.name === 'Пётр', `XLSX: the named sheet, shared/inline/rich strings, a link to companies from another source (${brief(xlsx)} ${JSON.stringify({ olga, petr })})`)
    writeFileSync(join(iapp, 'data', 'deals.json'), JSON.stringify({ records: [{ ref: 'J1', title: 'From JSON', amount: '12.5', stage: 'won' }, { ref: 'J2', title: 'Bad', stage: 'archived' }] }))
    const jsonImp = out(icli('import', 'deals', 'data/deals.json', '--id', 'ref', '--items', 'records'))
    const j1 = db("(db) => db.query(\"SELECT amount_cents AS cents FROM deals WHERE external_id = 'J1'\").get()")
    ok(jsonImp.ok && jsonImp.created === 1 && jsonImp.rejected === 1 && j1?.cents === 1250 && jsonImp.rejects[0].reason.includes('not one of'), `JSON with --items: "amount" fills amountCents, an unknown stage is rejected (${brief(jsonImp)})`)

    // A team moving out: owners per row, POST lists, a webhook token in the path, history, OAuth2, opening balances.
    await startServer({}, { cwd: iapp, port: IPORT })
    const boss = session(IPORT)
    await boss('POST', '/auth/login', { email: 'boss@example.com', password: 'secret123' })
    for (const email of ['anna@example.com', 'oleg@example.com']) await addPerson(boss, { email, name: email, port: IPORT })
    await stopServer()
    const userId = (email) => db(`(db) => db.query("SELECT id FROM users WHERE email = '${email}'").get().id`)
    const [bossId, annaId, olegId] = ['boss@example.com', 'anna@example.com', 'oleg@example.com'].map(userId)
    const dealOwner = (id) => db(`(db) => db.query("SELECT owner_id AS o FROM deals WHERE external_id = '${id}'").get().o`)

    config.entities.deals.fields.ownerId = { path: 'responsible_user_id', usersFrom: { endpoint: '/users', id: 'id', email: 'email' } }
    writeFileSync(join(iapp, 'imports', 'fake.json'), JSON.stringify(config, null, 2) + '\n')
    const owned = out(icli('import', 'deals', 'imports/fake.json'))
    const miss = Object.fromEntries((owned.owners?.unmapped ?? []).map((u) => [u.source, u]))
    ok(
      owned.ok && owned.updated === 4 && owned.owners?.mapped === 4 && owned.owners.fallback === 3 && owned.owners.fallbackTo === 'boss@example.com' && miss['503']?.email === 'gone@example.com' && miss['503'].reason.includes('no user with this e-mail') && miss['777']?.reason.includes('no e-mail') && dealOwner('d1') === olegId && dealOwner('d3') === annaId && dealOwner('d2') === bossId && dealOwner('d8') === bossId,
      `owner per row from the source's users by e-mail (any case); 503 and 777 are reported and stay with --owner (${brief(owned)})`,
    )
    config.entities.deals.fields.ownerId = { path: 'responsible_user_id', users: { 501: 'oleg@example.com' } }
    writeFileSync(join(iapp, 'imports', 'fake.json'), JSON.stringify(config, null, 2) + '\n')
    const remapped = out(icli('import', 'deals', 'imports/fake.json'))
    ok(remapped.ok && remapped.updated === 2 && dealOwner('d3') === olegId && dealOwner('d1') === olegId && remapped.owners?.unmapped.some((u) => u.source === '502' && u.reason === 'not in "users"'), `a "users" map moves a mapped row to its new owner; an unmapped one keeps the owner it has (${brief(remapped)})`)

    // History: comments of each imported deal, by the deal's external id, from a URL with the webhook token in its path.
    writeFileSync(join(iapp, '.env'), readFileSync(join(iapp, '.env'), 'utf8') + `FAKE_HOOK_TOKEN=${HOOK}\n`)
    ok(icli('add', 'entity', 'comments', 'body:text:required', 'author:text', '--parent', 'deals', '--external').status === 0, 'add entity comments --parent deals --external')
    writeFileSync(
      join(iapp, 'imports', 'fakehook.json'),
      JSON.stringify({ source: 'fake', baseUrl: `http://127.0.0.1:${FPORT}/hook/{FAKE_HOOK_TOKEN}`, entities: { comments: { endpoint: '/deals/{parent}/comments', forEach: 'deals', items: 'comments', id: 'id', fields: { body: 'text', author: 'author_email', dealId: { ref: 'deals', path: '$parent' }, createdAt: { path: 'created_at', transform: 'date' } } } } }, null, 2),
    )
    const hist = out(icli('import', 'comments', 'imports/fakehook.json'))
    const c = db("(db) => db.query(\"SELECT c.owner_id AS o, c.created_at AS at, c.author, d.external_id AS deal FROM comments c JOIN deals d ON d.id = c.deal_id WHERE c.external_id = 'd6-c2'\").get()")
    const reports = readdirSync(join(iapp, '.crmrails', 'imports')).map((f) => readFileSync(join(iapp, '.crmrails', 'imports', f), 'utf8')).join('')
    ok(hist.ok && hist.created === 10 && count('comments') === 10 && c?.deal === 'd6' && c.o === olegId && c.at === 1767232800 && c.author === 'anna@example.com' && hist.owners?.fromLink === 10 && !reports.includes(HOOK) && !JSON.stringify(hist).includes(HOOK), `comments of 7 deals (one empty list, one answer without it) linked by external id, owned like the deal, dated from the source; the path token stays out of reports (${brief(hist)} ${JSON.stringify(c)})`)
    ok(out(icli('import', 'comments', 'imports/fakehook.json')).unchanged === 10, 'comments again: 10 unchanged')
    const hookConfig = JSON.parse(readFileSync(join(iapp, 'imports', 'fakehook.json'), 'utf8'))
    hookConfig.entities.comments.items = 'notes'
    writeFileSync(join(iapp, 'imports', 'fakehook.json'), JSON.stringify(hookConfig, null, 2))
    const wrongItems = out(icli('import', 'comments', 'imports/fakehook.json', '--dry-run'))
    ok(wrongItems.ok === false && wrongItems.error?.includes('no answer had a list at "notes"') && wrongItems.error.includes('comments'), `a wrong "items" path in a per-parent list stops the import instead of reading every deal as empty (${brief(wrongItems)})`)

    // The example's tasks and deal comments (crmrails add tasks, add comments): a task keeps its responsible user, a comment
    // its author; importing them moves no deal to another owner.
    const dealsBefore = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(dealOwner)
    config.entities.tasks = {
      endpoint: '/tasks',
      pagination: { style: 'page', param: 'page', sizeParam: 'per_page', size: 4 },
      items: 'tasks',
      id: 'id',
      fields: { title: 'text', due: { path: 'complete_till', transform: 'date' }, status: { path: 'is_completed', map: { true: 'done', false: 'open' } }, dealId: { ref: 'deals', path: 'deal_id' }, ownerId: { path: 'responsible_user_id', usersFrom: { endpoint: '/users', id: 'id', email: 'email' } } },
    }
    writeFileSync(join(iapp, 'imports', 'fake.json'), JSON.stringify(config, null, 2) + '\n')
    const taskRun = out(icli('import', 'tasks', 'imports/fake.json'))
    const task = (id) => db(`(db) => db.query("SELECT t.owner_id AS o, t.status AS s, t.due AS due, d.external_id AS deal FROM tasks t LEFT JOIN deals d ON d.id = t.deal_id WHERE t.external_id = '${id}'").get()`)
    const [t1, t2, t3] = ['t1', 't2', 't3'].map(task)
    ok(
      taskRun.ok && taskRun.created === 6 && taskRun.owners?.mapped === 6 && t1?.o === annaId && t2?.o === olegId && t1.s === 'open' && t3?.s === 'done' && t1.deal === 'd1' && t1.due === 1767225600 + 86400 && JSON.stringify(['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(dealOwner)) === JSON.stringify(dealsBefore),
      `tasks come with their responsible user as the assignee, their deal, due moment and done state; the deals keep their owners (${brief(taskRun)} ${JSON.stringify([t1, t2, t3])})`,
    )
    writeFileSync(
      join(iapp, 'imports', 'fakenotes.json'),
      JSON.stringify({ source: 'fake', baseUrl: `http://127.0.0.1:${FPORT}/hook/{FAKE_HOOK_TOKEN}`, entities: { dealComments: { endpoint: '/deals/{parent}/comments', forEach: 'deals', items: 'comments', id: 'id', fields: { body: 'text', dealId: { ref: 'deals', path: '$parent' }, createdAt: { path: 'created_at', transform: 'date' }, createdBy: { path: 'author_email', users: 'email' } } } } }, null, 2),
    )
    const noteRun = out(icli('import', 'dealComments', 'imports/fakenotes.json'))
    const author = (id) => db(`(db) => db.query("SELECT created_by AS by, created_at AS at FROM deal_comments WHERE external_id = '${id}'").get()`)
    ok(
      noteRun.ok && noteRun.created === 10 && author('d6-c1')?.by === olegId && author('d6-c2')?.by === annaId && author('d6-c2').at === 1767232800 && JSON.stringify(['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map(dealOwner)) === JSON.stringify(dealsBefore),
      `deal comments keep their author (createdBy mapped by e-mail) and date (${brief(noteRun)})`,
    )
    await startServer({}, { cwd: iapp, port: IPORT })
    try {
      const owner = dealOwner('d6')
      const [ownerEmail, otherEmail] = owner === annaId ? ['anna@example.com', 'oleg@example.com'] : ['oleg@example.com', 'anna@example.com']
      const [own, other] = [session(IPORT), session(IPORT)]
      await own('POST', '/auth/login', { email: ownerEmail, password: 'secret123' })
      await other('POST', '/auth/login', { email: otherEmail, password: 'secret123' })
      const d6 = db("(db) => db.query(\"SELECT id FROM deals WHERE external_id = 'd6'\").get().id")
      const items = (await own('GET', `/deals/${d6}/timeline`)).body.items ?? []
      ok(
        owner !== bossId && items.filter((i) => i.kind === 'comment').map((i) => i.who).sort().join() === 'anna@example.com,oleg@example.com' && (await other('GET', `/deals/${d6}/timeline`)).status === 404,
        `the imported comments show on the deal's timeline to its owner with their authors' names, and to nobody else (${JSON.stringify(items.map((i) => [i.kind, i.who]))})`,
      )
    } finally {
      await stopServer()
    }

    // POST lists: the filter and the page in the request body.
    ok(icli('add', 'entity', 'items', 'name:text:required', 'sku:text:required', '--shared', '--external').status === 0 && icli('add', 'entity', 'moves', 'qty:int:required', '--parent', 'items', '--shared', '--ledger', '--kind', 'in,out', '--external').status === 0 && icli('add', 'total', 'items.stock', 'sum:moves.qty').status === 0, 'items, a moves ledger and items.stock for opening balances')
    config.entities.items = { method: 'POST', endpoint: '/items/search', body: { filter: { active: true } }, pagination: { style: 'page', param: 'page.number', sizeParam: 'page.size', size: 4 }, items: 'data', id: 'id', fields: { name: 'name', sku: 'sku' } }
    writeFileSync(join(iapp, 'imports', 'fake.json'), JSON.stringify(config, null, 2) + '\n')
    const items = out(icli('import', 'items', 'imports/fake.json'))
    ok(items.ok && items.created === 9 && items.pages === 3 && count('items', "external_id = 'it_10'") === 0, `POST list: filter and page in the body, 9 active items in 3 pages (${brief(items)})`)

    // OAuth2 with a refresh token that the service replaces on every use, the token sent under Zoho Inventory's scheme; an opening stock snapshot.
    const envBefore = readFileSync(join(iapp, '.env'), 'utf8') + 'FAKE_ACCESS_TOKEN=expired-token\nFAKE_CLIENT_ID=fake-client\nFAKE_CLIENT_SECRET=fake-client-secret\nFAKE_REFRESH_TOKEN=fake-refresh-0\n'
    writeFileSync(join(iapp, '.env'), envBefore)
    const stockConfig = {
      source: 'fake',
      baseUrl: `http://127.0.0.1:${FPORT}/v2`,
      auth: { type: 'oauth2', tokenUrl: `http://127.0.0.1:${FPORT}/oauth/token`, scheme: 'Zoho-oauthtoken', accessTokenEnv: 'FAKE_ACCESS_TOKEN', body: { grant_type: 'refresh_token' }, bodyEnv: { client_id: 'FAKE_CLIENT_ID', client_secret: 'FAKE_CLIENT_SECRET', refresh_token: 'FAKE_REFRESH_TOKEN' } },
      entities: {
        moves: {
          endpoint: '/stock',
          pagination: { style: 'page', sizeParam: 'per_page', size: 5 },
          items: 'rows',
          id: 'item_id',
          opening: true,
          fields: { itemId: { ref: 'items', path: 'item_id' }, qty: { path: 'qty', transform: ['int', 'abs'] }, kind: { path: 'qty', transform: 'sign', map: { '+': 'in', '-': 'out' } } },
        },
      },
    }
    writeFileSync(join(iapp, 'imports', 'fakestock.json'), JSON.stringify(stockConfig, null, 2))
    const asked = out(icli('import', 'moves', 'imports/fakestock.json'))
    ok(asked.ok === false && asked.error?.includes('--save-tokens') && asked.error.includes('FAKE_REFRESH_TOKEN') && readFileSync(join(iapp, '.env'), 'utf8') === envBefore && count('moves') === 0, `a 401 with a refresh token: import asks for --save-tokens first and changes nothing (${brief(asked)})`)
    const stockRun = out(icli('import', 'moves', 'imports/fakestock.json', '--save-tokens'))
    const envAfter = readFileSync(join(iapp, '.env'), 'utf8')
    const stockOf = (id) => db(`(db) => db.query("SELECT coalesce(sum(CASE m.kind WHEN 'in' THEN m.qty ELSE -m.qty END), 0) AS s FROM moves m JOIN items i ON i.id = m.item_id WHERE i.external_id = '${id}'").get().s`)
    ok(
      stockRun.ok && stockRun.opening && stockRun.created === 9 && stockRun.rejected === 1 && stockRun.rejects[0].reason.includes('second opening row') && stockRun.tokenRefreshes === 1 && /FAKE_ACCESS_TOKEN=access-1-/.test(envAfter) && /FAKE_REFRESH_TOKEN=refresh-1-/.test(envAfter) && envAfter.includes(`FAKE_HOOK_TOKEN=${HOOK}`) && stockRun.envUpdated?.length === 2 && count('moves', "external_id = 'opening:it_2'") === 1 && stockOf('it_2') === 20 && stockOf('it_3') === -2 && !JSON.stringify(stockRun).includes('access-1-'),
      `--save-tokens: the new access and refresh tokens go to .env only; one opening row per item (opening:<id>), below zero as "out", a second row for one item rejected (${brief(stockRun)})`,
    )
    const stockAgain = out(icli('import', 'moves', 'imports/fakestock.json'))
    ok(stockAgain.ok && stockAgain.unchanged === 9 && stockAgain.created === 0 && stockAgain.tokenRefreshes === 0, `the saved access token works on the next run; the opening rows are not added twice (${brief(stockAgain)})`)

    // Example configs: --init copies one; all of them pass the config check.
    const EXAMPLES = ['acuity', 'hubspot', 'pipedrive', 'zendesk', 'zoho-inventory']
    const inits = EXAMPLES.map((s) => icli('import', '--init', s))
    const initOut = out(inits[1])
    const zohoOut = out(inits[4])
    const exCheck = JSON.parse(icli('check').stdout)
    ok(inits.every((r) => r.status === 0) && initOut.created === 'imports/hubspot.json' && initOut.env.some((e) => e.startsWith('HUBSPOT_REFRESH_TOKEN=')) && zohoOut.env.some((e) => e.startsWith('ZOHO_ORG_ID=')) && zohoOut.env.some((e) => e.startsWith('ZOHO_DC=')) && exCheck.errors.filter((e) => e.check === 'imports').length === 0, `import --init copies the five example configs, lists their .env names (placeholders in endpoints too), and check finds nothing wrong in them (${JSON.stringify(exCheck.errors.filter((e) => e.check === 'imports')).slice(0, 600)})`)
    const twice = icli('import', '--init', 'hubspot')
    const unknown = icli('import', '--init', 'nosuch')
    ok(twice.status === 1 && twice.stderr.includes('already exists') && unknown.status === 1 && unknown.stderr.includes('pipedrive') && unknown.stderr.includes('zoho-inventory'), 'import --init never overwrites a config and lists the examples for an unknown service')
    for (const s of EXAMPLES) rmSync(join(iapp, 'imports', `${s}.json`))
    writeFileSync(join(iapp, 'imports', 'scheme.json'), JSON.stringify({ baseUrl: 'https://api.example.com', auth: { type: 'oauth2', tokenUrl: 'https://api.example.com/token', scheme: 'Zoho oauth', bodyEnv: { refresh_token: 'X_REFRESH' } }, entities: { notes: { endpoint: '/notes', id: 'id', fields: { body: 'text' } } } }, null, 2))
    const badScheme = JSON.parse(icli('check').stdout)
    rmSync(join(iapp, 'imports', 'scheme.json'))
    ok(badScheme.errors.some((e) => e.check === 'imports' && e.message.includes('auth.scheme')), `check: an auth.scheme that is not one word is an error (${JSON.stringify(badScheme.errors.filter((e) => e.check === 'imports')).slice(0, 300)})`)

    // Guard: credentials never in an import config.
    writeFileSync(join(iapp, 'imports', 'leaky.json'), JSON.stringify({ baseUrl: 'https://api.example.com', auth: { type: 'bearer', token: 'abc123def456' }, headers: { 'X-Api-Key': 'k-123' }, entities: { contacts: { endpoint: '/people', id: 'id', fields: { name: 'name' } } } }, null, 2))
    const leak = JSON.parse(icli('check').stdout)
    const leakErrors = leak.errors.filter((e) => e.check === 'imports' && e.file === 'imports/leaky.json')
    ok(!leak.ok && leakErrors.some((e) => e.message.includes('"token" holds a value') && e.line === 5) && leakErrors.some((e) => e.message.includes('X-Api-Key')) && leakErrors.some((e) => e.message.includes('"auth" of type bearer needs "env"')), `check flags a token and an API-key header written in imports/*.json (${JSON.stringify(leak.errors)})`)
    const refused = icli('import', 'contacts', 'imports/leaky.json')
    ok(refused.status === 1 && refused.stderr.includes('secrets never go in the config'), `import refuses a config with a credential (${refused.stderr.trim().slice(0, 200)})`)
    rmSync(join(iapp, 'imports', 'leaky.json'))
    // Guard: the new config parts (OAuth2 values, per-parent lists, owner mapping) are checked too.
    writeFileSync(
      join(iapp, 'imports', 'wrong.json'),
      JSON.stringify({ baseUrl: 'https://api.example.com', auth: { type: 'oauth2', tokenUrl: 'https://api.example.com/token', body: { client_secret: 'abc123def456' }, bodyEnv: { refresh_token: 'r-123-live' } }, entities: { notes: { endpoint: '/notes', forEach: 'deals', id: 'id', fields: { body: 'text', authorId: { path: 'author', users: 'email' } } } } }, null, 2),
    )
    const wrong = JSON.parse(icli('check').stdout).errors.filter((e) => e.file === 'imports/wrong.json').map((e) => e.message)
    ok(wrong.some((m) => m.includes('"client_secret" holds a value')) && wrong.some((m) => m.includes('auth.bodyEnv.refresh_token')) && wrong.some((m) => m.includes('{parent}')) && wrong.some((m) => m.includes('use them on "ownerId"')), `check flags a client secret in auth.body, a token value in bodyEnv, forEach without {parent} and a user mapping off the owner (${JSON.stringify(wrong)})`)
    rmSync(join(iapp, 'imports', 'wrong.json'))
  } finally {
    fake.kill()
  }
}

// ---- fewer agent turns: shell-safe field syntax through real shells, generator summaries, crmrails try ----
async function trySection() {
  const tapp = join(work, 'tryapp')
  const tcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: tapp, encoding: 'utf8' })
  /** A command line run by a real shell, unquoted, the way an agent types it. */
  const shell = (sh, line) => spawnSync(sh, ['-c', `node "${CLI}" ${line}`], { cwd: tapp, encoding: 'utf8' })
  ok(createSync(['tryapp', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for try')

  // The new form reads exactly like the older one.
  const { parseField } = await import(pathToFileURL(join(ROOT, 'src', 'commands', 'entity.mjs')).href)
  const pairs = [
    ['make:text:required:label=Марка', 'make:text!=Марка'],
    ['vin:text:required:unique', 'vin:text!,unique'],
    ['note:text:unique:label=A: b', 'note:text,unique=A: b'],
    ['stage:status:new,won,lost', 'stage:status(new|won|lost)'],
    ['kind:enum:a,b:required', 'kind:enum(a|b)!'],
    ['client:ref:clients:required', 'client:ref(clients)!'],
    ['company:ref:companies', 'company:ref(companies)'],
  ]
  const same = pairs.filter(([a, b]) => JSON.stringify(parseField(a)) !== JSON.stringify(parseField(b)))
  ok(same.length === 0, `the shell-safe form parses like the older one (${JSON.stringify(same)})`)
  let unknown = ''
  try {
    parseField('make:text:requird')
  } catch (e) {
    unknown = e.message
  }
  ok(unknown.includes('unknown "requird"'), `a misspelt modifier is named in the error (${unknown})`)
  ok(shell('sh', 'add entity bad a:ref(clients)!').status !== 0, 'the older form breaks unquoted in sh (parentheses), which is why the docs use the new one')

  const zsh = spawnSync('zsh', ['-c', 'true']).status === 0 ? 'zsh' : 'bash'
  const clients = shell('sh', 'add entity clients name:text:required:label=Имя phone:text email:email:unique')
  const cars = shell('bash', 'add entity cars make:text:required:label=Марка vin:text:unique year:int price:money client:ref:clients:required --title Машины')
  const deals = shell(zsh, 'add entity deals title:text:required stage:status:new,won,lost client:ref:clients --kanban --flow new:won,lost/won:lost')
  const moves = shell(zsh, 'add entity moves qty:int:required --parent cars --shared --ledger')
  const form = shell('sh', 'add form clients name phone email --path request --title Заявка --also deals')
  const runs = [clients, cars, deals, moves, form]
  ok(runs.every((r) => r.status === 0), `sh, bash and ${zsh} run the generators unquoted (${runs.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const ents = JSON.parse(readFileSync(join(tapp, 'crmrails.json'), 'utf8')).entities
  const field = (t, n) => ents[t]?.fields.find((f) => f.name === n) ?? {}
  ok(
    field('clients', 'name').label === 'Имя' &&
      field('clients', 'name').required &&
      field('clients', 'email').unique &&
      field('cars', 'make').label === 'Марка' &&
      field('cars', 'client').ref === 'clients' &&
      field('cars', 'client').required &&
      field('deals', 'stage').values?.join() === 'new,won,lost' &&
      readFileSync(join(tapp, 'app', 'db', 'deals.ts'), 'utf8').includes("new: ['won', 'lost'],"),
    `what the shells passed reached the generator intact (${JSON.stringify({ clients: ents.clients?.fields, cars: ents.cars?.fields })})`,
  )

  // The summary says what was made, so nobody has to open the files.
  const out = cars.stdout
  ok(
    ['GET POST /api/cars', 'GET PATCH DELETE /api/cars/:id', '?clientId=', 'make* text', 'priceCents int cents', 'clientId* id of clients', '/#/cars (list)', '/#/cars/:id (record)', 'tab on /#/clients/:id', 'app/test/cars.test.ts', 'business rules go in app/api/cars.ts', 'bunx crmrails try'].every((x) => out.includes(x)) && out.trim().split('\n').length <= 10,
    `add entity prints routes, JSON fields, pages, files and where rules go (${out.trim()})`,
  )
  ok(moves.stdout.includes('GET POST /api/moves · GET /api/moves/:id') && moves.stdout.includes('carId* id of cars') && deals.stdout.includes('stage new|won|lost, starts at new, PATCH only') && deals.stdout.includes('DEAL_STAGE_FLOW'), `ledger and status summaries (${moves.stdout.split('\n')[1]} | ${deals.stdout.split('\n')[2]})`)
  ok(form.stdout.includes('POST /api/forms/request') && form.stdout.includes('name*, phone, email') && form.stdout.includes('app/api/form-request.ts'), `add form prints the endpoint, fields and files (${form.stdout.trim()})`)

  const green = JSON.parse(tcli('check').stdout)
  ok(green.ok, `check is green on the app made through the shells (${JSON.stringify(green.errors)})`)
  const passed = tcli('try')
  const port = passed.stdout.match(/on port (\d+)/)?.[1]
  const still = await fetch(`http://127.0.0.1:${port}/api/health`).then(() => true, () => false)
  ok(
    passed.status === 0 && ['team', 'clients', 'cars', 'deals', 'moves', 'activity', 'form /#/request', 'pages'].every((n) => passed.stdout.includes(`✓ ${n}: `)) && passed.stdout.trim().endsWith('all passed') && !still && !existsSync(join(tapp, 'data.db')),
    `try passes, stops the server and leaves data.db alone (${passed.stdout.trim()})`,
  )
  ok(
    ents.cars.ownerFrom === 'clientId' && /✓ cars: .*lists \(a page, a search by make\).*empty PATCH 400.*a row the admin links to A's clients is A's/.test(passed.stdout),
    `try pages and searches the list, sends an empty PATCH, and checks that an admin's car on A's client is A's (${passed.stdout.split('\n').find((l) => l.includes('cars:'))})`,
  )

  // An admin's car on manager A's client that stays the admin's: A cannot see it, try says so.
  const carsApiPath = join(tapp, 'app', 'api', 'cars.ts')
  const carsOwned = edit(carsApiPath, '.values({ ...data, ownerId })', '.values({ ...data, ownerId: user.id })')
  const lost = tcli('try')
  ok(lost.status === 1 && lost.stdout.includes("a row the admin linked to manager A's clients row is not visible to A") && lost.stdout.includes('app/api/cars.ts: take ownerId from the clients row'), `try fails when a row the admin links to A's client is not A's (${lost.stdout.trim()})`)
  writeFileSync(carsApiPath, carsOwned)

  // A leak: the list forgets the owner filter.
  const carsApi = join(tapp, 'app', 'api', 'cars.ts')
  const carsOriginal = edit(carsApi, '    visibleTo(user, cars.ownerId),\n', '')
  const leak = tcli('try')
  ok(leak.status === 1 && leak.stdout.includes('✗ cars:') && leak.stdout.includes("GET /api/cars as manager B: lists manager A's row") && leak.stdout.includes('visibleTo(user, cars.ownerId)') && leak.stdout.trim().endsWith('1 failed'), `try fails on a list that shows another manager's rows, and says where (${leak.stdout.trim()})`)
  writeFileSync(carsApi, carsOriginal)

  // A crash: an update that throws.
  const clientsApi = join(tapp, 'app', 'api', 'clients.ts')
  const clientsOriginal = edit(clientsApi, '      db.update(clients)', "      (() => {\n        if (Object.keys(data).length) throw new Error('crashed on purpose')\n      })(),\n      db.update(clients)")
  const crash = tcli('try')
  ok(
    crash.status === 1 && /PATCH \/api\/clients\/\d+ as manager A: expected 200, got 500/.test(crash.stdout) && crash.stdout.includes('server log:') && crash.stdout.includes('crashed on purpose') && crash.stdout.includes('app/api/clients.ts:'),
    `try fails on a route that crashes and shows the server's error with the file (${crash.stdout.trim()})`,
  )
  writeFileSync(clientsApi, clientsOriginal)

  // A page that does not bundle.
  const home = join(tapp, 'app', 'ui', 'pages', 'Home.tsx')
  const homeOriginal = readFileSync(home, 'utf8')
  writeFileSync(home, homeOriginal + "\nimport { gone } from './does-not-exist'\nexport const broken = gone\n")
  const page = tcli('try')
  ok(page.status === 1 && page.stdout.includes('✗ pages:') && page.stdout.includes('does-not-exist'), `try fails when the pages do not bundle (${page.stdout.trim().split('\n').slice(-3).join(' | ')})`)
  writeFileSync(home, homeOriginal)

  // A schema change without a migration: the hint says what to run.
  const clientsDb = join(tapp, 'app', 'db', 'clients.ts')
  const clientsDbOriginal = edit(clientsDb, "    phone: text('phone'),\n", "    phone: text('phone'),\n    city: text('city'),\n")
  const drift = tcli('try')
  ok(drift.status === 1 && drift.stdout.includes('run bunx crmrails db'), `try names crmrails db when a column has no migration (${drift.stdout.trim().split('\n').slice(-3).join(' | ')})`)
  writeFileSync(clientsDb, clientsDbOriginal)
  ok(tcli('try').status === 0, 'try passes again once everything is put back')

  // An app made before Pager existed gets it in app/ui/kit.tsx with its next entity.
  const kit = join(tapp, 'app', 'ui', 'kit.tsx')
  writeFileSync(kit, readFileSync(kit, 'utf8').replace(/\n\/\*\* Page through a list[\s\S]*?\n}\n/, '\n'))
  const older = tcli('add', 'entity', 'memos', 'note:text:required')
  const pagerBack = JSON.parse(tcli('check').stdout)
  ok(older.stdout.includes('app/ui/kit.tsx: added Pager') && (readFileSync(kit, 'utf8').match(/export function Pager/g) ?? []).length === 1 && pagerBack.ok, `add entity puts Pager back into an older kit.tsx and the app stays green (${older.stdout.split('\n').find((l) => l.includes('Pager'))} ${JSON.stringify(pagerBack.errors)})`)
}

// ---- add total: stock that never goes negative, rent debt (charges minus payments), bounds on PATCH/DELETE, the rule broken on purpose ----
async function totalsSection() {
  const tapp = join(work, 'totals')
  const tcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: tapp, encoding: 'utf8' })
  const shell = (line) => spawnSync('sh', ['-c', `node "${CLI}" ${line}`], { cwd: tapp, encoding: 'utf8' })
  const file = (rel) => join(tapp, rel)
  ok(createSync(['totals', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for totals (Russian)')
  const help = spawnSync('node', [CLI, 'help', 'totals'], { encoding: 'utf8' })
  const agents = readFileSync(file('AGENTS.md'), 'utf8')
  ok(help.status === 0 && help.stdout.includes('add total items.stock sum:moves.qty --min 0') && pointsTo(agents, 'totals') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help totals prints the recipe; AGENTS.md points to it in ${Buffer.byteLength(agents)} bytes`)

  // Warehouse: a ledger with in/out kinds, stock = in - out, never below 0. Typed unquoted, as an agent does.
  const made = [
    shell('add entity items name:text:required sku:text:required:unique --shared'),
    shell('add entity moves qty:int:required note:text --parent items --shared --ledger --kind in,out'),
  ]
  const stock = shell('add total items.stock sum:moves.qty --min 0 --label Остаток')
  ok(made.every((r) => r.status === 0) && made[1].stdout.includes('kind* in|out (in adds, out subtracts)'), `add entity --ledger --kind in,out (${made.map((r) => r.stderr.trim()).join(' ')})`)
  ok(
    stock.status === 0 && ['carry "stock"', 'POST /api/moves', '409 "stock cannot go below 0"', 'app/db/totals.ts', 'app/test/items-stock.test.ts'].every((x) => stock.stdout.includes(x)) && stock.stdout.trim().split('\n').length <= 10,
    `add total items.stock prints the API field, the rule and the files (${(stock.stdout + stock.stderr).trim()})`,
  )
  const totalsTs = readFileSync(file('app/db/totals.ts'), 'utf8')
  ok(totalsTs.includes('new QueryBuilder()') && totalsTs.includes('.where(eq(moves.itemId, items.id))') && readFileSync(file('app/api/moves.ts'), 'utf8').includes('const row = await db.transaction(async (tx) => {'), 'the total is a QueryBuilder subquery; the moves POST runs in an immediate transaction')
  ok(readFileSync(file('app/ui/pages/Items.tsx'), 'utf8').includes("title: t('Остаток'), render: (r) => r.stock") && readFileSync(file('app/ui/pages/ItemCard.tsx'), 'utf8').includes("{ label: t('Остаток'), value: r.stock },") && readFileSync(file('app/locales/ru.ts'), 'utf8').includes("'stock cannot go below 0': 'Остаток не может быть меньше 0',"), 'the list and the record page show it; the 409 message has a Russian entry')

  // Rent: charges minus payments, in cents; the formula form with parentheses is read too (quoted, no shell).
  const rent = [
    tcli('add', 'entity', 'tenants', 'name:text:required'),
    tcli('add', 'entity', 'entries', 'amount:money:required', 'note:text', '--parent', 'tenants', '--ledger', '--kind', 'charge,payment'),
    tcli('add', 'total', 'tenants.debt = sum(entries.amount)'),
  ]
  ok(rent.every((r) => r.status === 0) && rent[2].stdout.includes('charge adds, payment subtracts') && !rent[2].stdout.includes('rule '), `rent debt: add total 'tenants.debt = sum(entries.amount)', no bound (${rent.map((r) => r.stderr.trim()).join(' ')})`)

  // A non-ledger child: the bound is checked on PATCH and DELETE too; a count with a filter and a cap.
  const more = [
    tcli('add', 'entity', 'invoices', 'title:text:required'),
    tcli('add', 'entity', 'lines', 'label:text:required', 'amount:money:required', '--parent', 'invoices'),
    tcli('add', 'total', 'invoices.total', 'sum:lines.amount', '--min', '0'),
    tcli('add', 'entity', 'clients', 'name:text:required'),
    tcli('add', 'entity', 'deals', 'title:text:required', 'stage:status:new,won,lost', 'client:ref:clients'),
    tcli('add', 'total', 'clients.open', 'count:deals', 'where', 'stage=new', '--max', '2'),
  ]
  ok(more.every((r) => r.status === 0) && more[2].stdout.includes('POST, PATCH, DELETE /api/lines'), `invoices.total on lines (PATCH, DELETE too), clients.open = count of new deals, at most 2 (${more.map((r) => r.stderr.trim()).join(' ')})`)
  const refusals = [
    [tcli('add', 'total', 'items.weight', 'sum:moves.weight'), 'moves has no field "weight"'],
    [tcli('add', 'total', 'tenants.moves', 'count:moves'), 'moves has no link to tenants'],
    [tcli('add', 'entity', 'points', 'qty:int:required', '--parent', 'clients', '--ledger'), null],
    [tcli('add', 'total', 'clients.points', 'sum:points.qty', '--min', '0'), 'this total only grows'],
    [tcli('add', 'total', 'items.stock', 'count:moves'), 'already has "stock"'],
  ]
  ok(refusals.every(([r, msg]) => (msg ? r.status === 1 && r.stderr.includes(msg) : r.status === 0)), `add total refuses an unknown field, a missing link, a floor on a ledger that only grows, a name taken (${refusals.map(([r]) => r.stderr.trim()).join(' | ')})`)

  const green = JSON.parse(tcli('check').stdout)
  ok(green.ok && green.tests.failed === 0 && green.tests.passed >= 20, `check is green; the generated total tests pass (${JSON.stringify({ errors: green.errors, tests: green.tests })})`)
  const tried = tcli('try')
  ok(tried.status === 0 && ['items', 'moves', 'tenants', 'entries', 'invoices', 'lines', 'clients', 'deals'].every((n) => tried.stdout.includes(`✓ ${n}: `)) && tried.stdout.trim().endsWith('all passed'), `try passes with the bounds in place (${tried.stdout.trim()})`)

  // Over HTTP.
  const TPORT = await freePort()
  await startServer({}, { cwd: tapp, port: TPORT })
  try {
    const boss = session(TPORT)
    const b = session(TPORT)
    await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    await addPerson(boss, { email: 'b@example.com', name: 'B', port: TPORT })
    await b('POST', '/auth/login', { email: 'b@example.com', password: 'secret123' })
    const bolt = (await boss('POST', '/items', { name: 'Bolt', sku: 'B-1' })).body
    const nut = (await boss('POST', '/items', { name: 'Nut', sku: 'N-1' })).body
    const statuses = [await boss('POST', '/moves', { itemId: bolt.id, kind: 'in', qty: 5 }), await boss('POST', '/moves', { itemId: bolt.id, kind: 'out', qty: 3 })].map((r) => r.status)
    const boltNow = async () => (await boss('GET', `/items/${bolt.id}`)).body.stock
    const list = (await b('GET', '/items')).body.rows
    ok(statuses.join() === '200,200' && (await boltNow()) === 2 && list.find((r) => r.id === bolt.id)?.stock === 2 && list.find((r) => r.id === nut.id)?.stock === 0, `stock = in - out, per item, in the record and in the list (${JSON.stringify({ statuses, list })})`)
    const tooMuch = await boss('POST', '/moves', { itemId: bolt.id, kind: 'out', qty: 3 })
    ok(tooMuch.status === 409 && tooMuch.body.error === 'stock cannot go below 0' && (await boltNow()) === 2 && (await boss('GET', `/moves?itemId=${bolt.id}`)).body.total === 2, `taking 3 of 2 answers 409 and saves nothing (${JSON.stringify(tooMuch.body)})`)
    const race = await Promise.all(Array.from({ length: 8 }, () => boss('POST', '/moves', { itemId: bolt.id, kind: 'out', qty: 1 })))
    const won = race.filter((r) => r.status === 200).length
    ok(won === 2 && race.every((r) => r.status === 200 || r.status === 409) && (await boltNow()) === 0, `8 issues of 1 sent at once: exactly 2 pass, stock ends at 0 (${race.map((r) => r.status).join(',')})`)

    const flat = (await boss('POST', '/tenants', { name: 'Flat 1' })).body
    const flat2 = (await boss('POST', '/tenants', { name: 'Flat 2' })).body
    for (const [kind, amountCents] of [['charge', 50000], ['charge', 50000], ['payment', 30000]]) await boss('POST', '/entries', { tenantId: flat.id, kind, amountCents })
    const tenants = (await boss('GET', '/tenants')).body.rows
    ok((await boss('GET', `/tenants/${flat.id}`)).body.debt === 70000 && tenants.find((r) => r.id === flat2.id)?.debt === 0, `rent debt = charges - payments, in cents (${JSON.stringify(tenants)})`)
    ok((await b('GET', `/tenants/${flat.id}`)).status === 404 && (await b('GET', '/tenants')).body.total === 0, "another manager still gets 404 on the boss's tenant")

    const inv = (await boss('POST', '/invoices', { title: 'March' })).body
    const big = (await boss('POST', '/lines', { invoiceId: inv.id, label: 'Work', amountCents: 500 })).body
    const disc = (await boss('POST', '/lines', { invoiceId: inv.id, label: 'Discount', amountCents: -200 })).body
    const invTotal = async () => (await boss('GET', `/invoices/${inv.id}`)).body.total
    const patched = await boss('PATCH', `/lines/${big.id}`, { amountCents: 100 })
    const deleted = await boss('DELETE', `/lines/${big.id}`)
    ok((await invTotal()) === 300 && patched.status === 409 && deleted.status === 409 && (await boss('GET', `/lines/${big.id}`)).body.amountCents === 500, `a line PATCH or DELETE that takes the invoice below 0 answers 409 and changes nothing (${patched.status} ${deleted.status})`)
    ok((await boss('DELETE', `/lines/${disc.id}`)).status === 200 && (await invTotal()) === 500 && (await boss('PATCH', `/lines/${big.id}`, { amountCents: 0 })).status === 200 && (await invTotal()) === 0, 'deleting the discount and setting the line to 0 pass')

    const client = (await boss('POST', '/clients', { name: 'Acme' })).body
    const deals = []
    for (const title of ['A', 'B', 'C']) deals.push(await boss('POST', '/deals', { title, clientId: client.id }))
    await boss('PATCH', `/deals/${deals[0].body.id}`, { stage: 'won' })
    const third = await boss('POST', '/deals', { title: 'C again', clientId: client.id })
    ok(deals.map((r) => r.status).join() === '200,200,409' && deals[2].body.error === 'open cannot go above 2' && third.status === 200 && (await boss('GET', `/clients/${client.id}`)).body.open === 2, `count of new deals: a third is refused, once one is won a new one fits (${deals.map((r) => r.status).join()} ${third.status})`)
  } finally {
    await stopServer()
  }

  // The rule broken on purpose: the generated test catches it.
  const movesApi = file('app/api/moves.ts')
  const movesOriginal = edit(movesApi, '      await checkTotals(tx, row)\n', '')
  const noRule = JSON.parse(tcli('check').stdout)
  ok(!noRule.ok && noRule.errors.some((e) => e.check === 'tests' && e.file?.includes('items-stock.test.ts') && e.message.includes('stock cannot go below 0')), `removing the check from the moves POST fails the generated test (${JSON.stringify(noRule.errors.map((e) => e.file + ' ' + e.message))})`)
  writeFileSync(movesApi, movesOriginal)

  // The SQL written the usual wrong way: check names the file and line, and the generated test sees the wrong numbers.
  const totalsPath = file('app/db/totals.ts')
  const generated = readFileSync(totalsPath, 'utf8').match(/export const itemStock = [\s\S]*?\}, 0\)`/)[0]
  const totalsOriginal = edit(totalsPath, generated, "export const itemStock = sql<number>`(select coalesce(sum(case when ${moves.kind} = 'in' then ${moves.qty} else -${moves.qty} end), 0) from ${moves} where ${moves.itemId} = ${items.id})`")
  const naive = JSON.parse(tcli('check').stdout)
  const sqlErr = naive.errors.find((e) => e.check === 'sql')
  ok(sqlErr?.file === 'app/db/totals.ts' && sqlErr.line > 1 && sqlErr.message.includes('items.id') && sqlErr.fix.includes('QueryBuilder') && naive.errors.some((e) => e.check === 'tests' && e.file?.includes('items-stock.test.ts')), `a sql\`\` subquery reading items.id is flagged, and the stock test fails on its numbers (${JSON.stringify(naive.errors.map((e) => e.check + ' ' + e.file + ' ' + e.message.slice(0, 80)))})`)
  writeFileSync(totalsPath, totalsOriginal)
  ok(JSON.parse(tcli('check').stdout).ok, 'putting both back makes check green')
}

// ---- add booking: hours, free slots, no double booking, APP_TZ; add form picks a link from a public-read table ----
async function bookingSection() {
  const bapp = join(work, 'bookapp')
  const bcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: bapp, encoding: 'utf8' })
  const json = (r) => JSON.parse(r.stdout)
  ok(createSync(['bookapp', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for bookings')
  const help = spawnSync('node', [CLI, 'help', 'booking'], { encoding: 'utf8' })
  const agents = readFileSync(join(bapp, 'AGENTS.md'), 'utf8')
  ok(help.status === 0 && help.stdout.includes('saveAppointment') && agents.includes('crmrails help booking') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help booking prints the recipe; AGENTS.md has one line pointing to it (${Buffer.byteLength(agents)} bytes)`)

  // What visitors book must be shared, named, and a service needs its length.
  const adds = [
    bcli('add', 'entity', 'clients', 'name:text:required'),
    bcli('add', 'entity', 'masters', 'name:text:required', 'phone:text', '--shared'),
    bcli('add', 'entity', 'services', 'name:text:required', 'price:money', '--shared'),
    bcli('add', 'entity', 'treatments', 'name:text:required', 'minutes:int:required', '--shared'),
    bcli('add', 'entity', 'tables', 'name:text:required', 'seats:int', '--shared'),
  ]
  ok(adds.every((r) => r.status === 0), `entities for bookings (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const owned = bcli('add', 'booking', 'visits', '--resource', 'clients')
  const noLength = bcli('add', 'booking', 'visits', '--resource', 'masters', '--service', 'services')
  const badHours = bcli('add', 'booking', 'visits', '--resource', 'masters', '--hours', '9-9')
  ok(owned.status !== 0 && owned.stderr.includes('must be --shared') && noLength.status !== 0 && noLength.stderr.includes('minutes:int:required') && badHours.status !== 0 && badHours.stderr.includes('the same'), `add booking refuses an owned resource, a service without a length and empty hours (${[owned, noLength, badHours].map((r) => r.stderr.trim()).join(' | ')})`)

  const booking = bcli('add', 'booking', 'appointments', '--resource', 'masters', '--service', 'treatments', '--slot', '30', '--hours', '10:00-20:00', '--days', 'mon-sat')
  ok(
    booking.status === 0 &&
      ['GET /api/book/slots?date=&masterId=&treatmentId=', 'POST /api/book (5 per', '/#/appointments (schedule', '/#/book (public', '/#/book/visit/<token>', 'app/api/_appointments.ts', 'marked // crmrails:team-edit: appointments in app/db/appointments.ts; tell the user', 'marked // crmrails:public-read in app/db/masters.ts, app/db/treatments.ts; tell the user'].every((x) => booking.stdout.includes(x)) &&
      !booking.stdout.includes('/api/book/book'),
    `add booking prints routes, pages, files and what visitors now see (${(booking.stdout + booking.stderr).trim()})`,
  )
  const night = bcli('add', 'booking', 'reservations', '--resource', 'tables', '--slot', '120', '--hours', '18:00-02:00', '--days', 'daily', '--path', 'reserve', '--title', 'Reserve a table')
  ok(night.status === 0 && night.stdout.includes('18:00-02:00 (next day)') && readFileSync(join(bapp, 'app', 'api', '_reservations.ts'), 'utf8').includes('opens: 1080, closes: 1560'), `add booking without --service, hours past midnight (${(night.stdout + night.stderr).trim().split('\n')[0]})`)
  const cfg = JSON.parse(readFileSync(join(bapp, 'crmrails.json'), 'utf8'))
  ok(
    cfg.bookings?.appointments?.service === 'treatments' &&
      cfg.bookings?.reservations?.path === 'reserve' &&
      readFileSync(join(bapp, 'app', 'db', 'masters.ts'), 'utf8').startsWith('// crmrails:public-read: masters') &&
      !readFileSync(join(bapp, 'app', 'db', 'services.ts'), 'utf8').includes('public-read') &&
      readFileSync(join(bapp, '.env.example'), 'utf8').includes('# APP_TZ=') &&
      readFileSync(join(bapp, 'app', 'locales', 'ru.ts'), 'utf8').includes("'this time is already taken': 'Это время уже занято',"),
    'bookings are recorded in crmrails.json; resource and service tables (only those) are marked public-read; .env.example names APP_TZ; Russian texts added',
  )

  const green = json(bcli('check'))
  ok(green.ok && green.tests.failed === 0 && green.tests.passed >= 10 && green.probe.shared.includes('appointments') && green.probe.shared.includes('reservations'), `check is green: the generated booking tests pass, booking tables are in the visitor test (${JSON.stringify({ errors: green.errors, tests: green.tests, shared: green.probe.shared })})`)

  // Break the no-double-booking rule: the generated tests catch it.
  const rules = join(bapp, 'app', 'api', '_appointments.ts')
  const rulesOriginal = edit(rules, "      return busy.length ? 'this time is already taken' : null", '      return null')
  const doubled = json(bcli('check'))
  ok(doubled.errors.length === 1 && doubled.errors[0].check === 'tests' && doubled.errors[0].file?.includes('appointments.test.ts') && doubled.errors[0].message.includes('two visitors race for one slot'), `without the overlap check the race test fails the check (${JSON.stringify(doubled.errors.map((e) => e.message))})`)
  writeFileSync(rules, rulesOriginal)

  // Leak client data from the public slots route: the probe asks it about the planted rows and fails the check.
  const pub = join(bapp, 'app', 'api', 'book.ts')
  const pubOriginal = edit(pub, '      return c.json({ date: q.date, slots: await freeSlots(q.masterId,', '      return c.json({ date: q.date, taken: await db.select().from(appointments).where(eq(appointments.masterId, q.masterId)), slots: await freeSlots(q.masterId,')
  const testFile = join(bapp, 'app', 'test', 'appointments.test.ts')
  const testOriginal = readFileSync(testFile, 'utf8')
  rmSync(testFile)
  const leaked = json(bcli('check'))
  ok(leaked.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/book.ts' && e.message.includes('GET /book/slots returned rows of appointments')), `a public slots route that returns bookings is caught by the probe alone, tests removed (${JSON.stringify(leaked.errors.map((e) => e.message))})`)
  writeFileSync(pub, pubOriginal)
  writeFileSync(testFile, testOriginal)

  // add form: a required link is fine when the visitor picks it from a public-read list.
  const linked = [bcli('add', 'entity', 'requests', 'name:text:required', 'phone:text', 'master:ref:masters:required'), bcli('add', 'entity', 'rooms', 'name:text:required', '--shared'), bcli('add', 'entity', 'stays', 'note:text', 'room:ref:rooms:required')]
  const pick = bcli('add', 'form', 'requests', 'name', 'phone', 'master', '--path', 'call-me', '--title', 'Call me')
  const hidden = bcli('add', 'form', 'stays')
  const ownedLink = bcli('add', 'entity', 'notes', 'text:text', 'client:ref:clients:required')
  const ownedForm = bcli('add', 'form', 'notes')
  ok(
    linked.every((r) => r.status === 0) && pick.status === 0 && pick.stdout.includes('GET /api/forms/call-me/options: id and name of masters') && hidden.status !== 0 && hidden.stderr.includes('// crmrails:public-read: rooms') && ownedLink.status === 0 && ownedForm.status !== 0 && ownedForm.stderr.includes('belong to managers'),
    `add form takes a required link to a public-read table, refuses one to a table visitors cannot see (${[pick, hidden, ownedForm].map((r) => (r.stderr || r.stdout).trim().split('\n')[0]).join(' | ')})`,
  )
  const formGreen = json(bcli('check'))
  ok(formGreen.ok, `check is green with the picking form (${JSON.stringify(formGreen.errors)})`)
  const tried = bcli('try')
  ok(
    tried.status === 0 && ['booking /#/book: ', 'booking /#/reserve: ', 'form /#/call-me: ', 'masters: '].every((x) => tried.stdout.includes(`✓ ${x}`)) && tried.stdout.trim().endsWith('all passed'),
    `try books, races two visitors and cancels on both bookings, and sends the picking form (${tried.stdout.trim()})`,
  )

  // Over HTTP in Tokyo time: a night shift past midnight, a race between two visitors, nothing about clients in the slots.
  await startServer({ APP_TZ: 'Asia/Tokyo' }, { cwd: bapp })
  const boss = session()
  const visitor = session()
  ok((await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })).status === 200, 'booking app: first account')
  const master = (await boss('POST', '/masters', { name: 'Olga' })).body
  const treatment = (await boss('POST', '/treatments', { name: 'Haircut', minutes: 60 })).body
  const nights = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '20:00', closes: '02:00' }))
  ok((await boss('PUT', `/appointments/hours/${master.id}`, { hours: nights })).status === 200, 'the admin sets a night shift 20:00-02:00 every day')
  const date = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10)
  const prev = new Date(Date.parse(date) - 86400_000).toISOString().slice(0, 10)
  const slotsOn = async (d) => (await visitor('GET', `/book/slots?date=${d}&masterId=${master.id}&treatmentId=${treatment.id}`)).body
  const day = await slotsOn(date)
  ok(
    day.slots?.map((x) => x.time).join() === '00:00,00:30,01:00,20:00,20:30,21:00,21:30,22:00,22:30,23:00,23:30' && day.slots[0].startsAt === `${prev}T15:00:00.000Z`,
    `a day in Tokyo lists the night that began the evening before, stored as UTC (${JSON.stringify(day.slots?.slice(0, 2))})`,
  )
  const options = (await visitor('GET', '/book/options')).body
  ok(options.masters?.[0]?.name === 'Olga' && Object.keys(options.masters[0]).sort().join() === 'id,name,treatmentIds', `the public options carry ids, names and the treatments each master does only (${JSON.stringify(options.masters)})`)
  const slot = day.slots[3]
  const race = await Promise.all(['Anna Secret', 'Boris Secret'].map((name, i) => visitor('POST', '/book', { masterId: master.id, treatmentId: treatment.id, startsAt: slot.startsAt, name, phone: `+7 900 000-00-0${i}` })))
  ok(race.map((r) => r.status).sort().join() === '200,409', `two visitors race for ${slot.time}: one 200, one 409 (${race.map((r) => `${r.status} ${JSON.stringify(r.body)}`).join(' | ')})`)
  const after = await slotsOn(date)
  ok(!JSON.stringify(after).includes('Secret') && !JSON.stringify(after).includes('900') && !after.slots.some((x) => x.startsAt === slot.startsAt) && after.slots.length === day.slots.length - 2, `the slots route then shows two fewer times and nothing about the client (${JSON.stringify(after).slice(0, 200)})`)
  const eve = (await slotsOn(prev)).slots.find((x) => x.time === '23:30')
  ok((await visitor('POST', '/book', { masterId: master.id, treatmentId: treatment.id, startsAt: eve.startsAt, name: 'Late', phone: '+7 900 111-11-11' })).status === 200 && (await slotsOn(date)).slots[0].time === '00:30', 'a visit at 23:30 the evening before takes the 00:00 slot of the next day')
  const grid = (await boss('GET', `/appointments?date=${date}`)).body
  ok(grid.tz === 'Asia/Tokyo' && grid.rows[0].time === '00:00' && typeof grid.rows[0].cells[0] === 'number' && grid.appointments.some((a) => a.clientName.endsWith('Secret')), `the staff day grid is in APP_TZ, with the late visit at 00:00 and the race winner (${JSON.stringify(grid.rows?.slice(0, 1))})`)
  ok((await visitor('GET', `/appointments?date=${date}`)).status === 401, 'the staff day needs sign-in')
  await stopServer()
  await deeperBookingSection()
}

// ---- add booking, deeper: masters as accounts, services per master, anyone free, the client's link, seats, whole days ----
async function deeperBookingSection() {
  const dapp = join(work, 'deepbook')
  const dcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: dapp, encoding: 'utf8' })
  const json = (r) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], tests: {} }
    }
  }
  const said = (r) => (r.stdout + r.stderr).trim()
  ok(createSync(['deepbook'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for deeper bookings')

  // Uncountable nouns are table names; what the booking errors suggest, add entity takes.
  const toUsers = dcli('add', 'booking', 'appointments', '--resource', 'users')
  const noTable = dcli('add', 'booking', 'appointments', '--resource', 'staff')
  const singular = dcli('add', 'booking', 'appointments', '--resource', 'master')
  ok(
    toUsers.status !== 0 && toUsers.stderr.includes('user:ref:users --shared') && noTable.stderr.includes('crmrails add entity staff name:text:required --shared') && singular.stderr.includes('crmrails add entity masters name:text:required --shared'),
    `add booking --resource users explains linking a table to accounts; a missing table suggests a name add entity takes (${[toUsers, noTable, singular].map((r) => r.stderr.trim().split('\n')[0]).join(' | ')})`,
  )
  const ents = [
    dcli('add', 'entity', 'staff', 'name:text:required', 'user:ref:users', '--shared'),
    dcli('add', 'entity', 'equipment', 'name:text:required', '--shared'),
    dcli('add', 'entity', 'services', 'name:text:required', 'minutes:int:required', '--shared'),
    dcli('add', 'entity', 'tours', 'name:text:required', '--shared'),
    dcli('add', 'entity', 'inventory', 'name:text:required', 'qty:int'),
  ]
  const dcfg = () => JSON.parse(readFileSync(join(dapp, 'crmrails.json'), 'utf8'))
  ok(
    ents.every((r) => r.status === 0) && dcfg().entities.staff.singular === 'staffMember' && dcfg().entities.equipment.singular === 'equipmentItem' && existsSync(join(dapp, 'app', 'ui', 'pages', 'StaffMemberCard.tsx')),
    `add entity takes uncountable nouns: staff (a staff member), equipment, inventory (${ents.map(said).filter((x) => x.startsWith('crmrails:')).join(' | ')})`,
  )
  const equipmentTest = readFileSync(join(dapp, 'app', 'test', 'equipment.test.ts'), 'utf8')
  ok(equipmentTest.includes('a manager adds an equipment item') && !/\ba [aeio]\w/.test(equipmentTest.replace(/a manager adds an/g, '')), 'generated text says "an equipment item", not "a equipment item"')

  const salon = dcli('add', 'booking', 'appointments', '--resource', 'staff', '--service', 'services', '--hours', '10:00-20:00', '--days', 'daily')
  const tour = dcli('add', 'booking', 'tourBookings', '--resource', 'tours', '--capacity', '20', '--slot', '120', '--hours', '10:00-18:00', '--days', 'daily', '--path', 'tour')
  const rental = dcli('add', 'booking', 'rentals', '--resource', 'equipment', '--multi-day', '--path', 'rent')
  const badDays = dcli('add', 'booking', 'stays', '--resource', 'equipment', '--multi-day', '--slot', '30', '--path', 'stay')
  const badCap = dcli('add', 'booking', 'stays', '--resource', 'tours', '--capacity', 'seats', '--path', 'stay')
  ok(
    salon.status === 0 &&
      tour.status === 0 &&
      rental.status === 0 &&
      salon.stdout.includes('marked // crmrails:team-edit: appointments in app/db/appointments.ts; tell the user') &&
      salon.stdout.includes('staff linked to an account (staff.userId)') &&
      salon.stdout.includes('GET PUT(admin) /api/appointments/services/:staffMemberId') &&
      tour.stdout.includes('20 seats at one time') &&
      rental.stdout.includes('by whole days') &&
      readFileSync(join(dapp, 'app', 'db', 'appointments.ts'), 'utf8').startsWith('// crmrails:team-edit: appointments\n') &&
      badDays.status !== 0 &&
      badDays.stderr.includes('leave out --slot') &&
      badCap.status !== 0 &&
      badCap.stderr.includes('seats:int:required'),
    `add booking: a salon of staff accounts with services, a tour for 20, a rental by days; it says what it marks; --multi-day refuses hours, --capacity a missing field (${[salon, tour, rental, badDays, badCap].map((r) => said(r).split('\n')[0]).join(' | ')})`,
  )
  const reminder = dcli('add', 'reminder', 'appointments.startsAt', '--before', '1d', '--to', 'clientEmail', '--when', 'status=booked')
  ok(reminder.status === 0 && !readFileSync(join(dapp, 'app', 'jobs', 'appointmentsStartsAt1d.ts'), 'utf8').includes('recordLink'), `add reminder takes a booking table: the client gets an e-mail before the visit, with no staff link (${said(reminder).split('\n')[0]})`)

  // Staff of a booking: a stylist sees the bookings of the staff row linked to their account (ROW_RULES), the desk every one;
  // bookings of a resource with no link to accounts are all or nothing.
  const stylist = dcli('add', 'role', 'stylist', '--can', 'appointments:write', '--can', 'staff:read:all', '--can', 'services:read:all')
  const desk = dcli('add', 'role', 'desk', '--can', 'appointments:write:all', '--can', 'staff:read:all', '--can', 'services:read:all')
  const guide = dcli('add', 'role', 'guide', '--can', 'tourBookings:read')
  const rightsText = readFileSync(join(dapp, 'app', 'rights.ts'), 'utf8')
  ok(
    stylist.status === 0 && desk.status === 0 && rightsText.includes("appointments: { rows: 'myAppointments', can: WORK }") && rightsText.includes("appointments: { rows: 'all', can: WORK }") && readFileSync(join(dapp, 'app', 'api', '_rights.ts'), 'utf8').includes('myAppointments: (user) => inArray(schema.appointments.staffMemberId,') && guide.status !== 0 && guide.stderr.includes('tours has no link to accounts'),
    `add role on bookings: rows of the staff row linked to the person (a rule), or every booking with :all; a resource without a link to accounts refuses own rows (${[stylist, desk, guide].map((r) => said(r).split('\n')[0]).join(' | ')})`,
  )
  const deep = json(dcli('check'))
  ok(deep.ok && deep.tests.failed === 0 && deep.tests.passed >= 30, `the output of add booking passes its own check: salon, tour, rental, reminder (${JSON.stringify({ errors: deep.errors?.map((e) => `${e.file}: ${e.message}`), tests: deep.tests })})`)

  // Break each rule on purpose; check says where.
  const dbFile = join(dapp, 'app', 'db', 'appointments.ts')
  const dbOriginal = edit(dbFile, '// crmrails:team-edit: appointments\n', '')
  const noMarker = json(dcli('check'))
  ok(noMarker.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/appointments.ts' && e.fix.includes('crmrails:team-edit: appointments')), `without the team-edit line the probe flags the front desk routes (${JSON.stringify(noMarker.errors.map((e) => e.message))})`)
  writeFileSync(dbFile, dbOriginal)

  const tourRules = join(dapp, 'app', 'api', '_tourBookings.ts')
  const tourOriginal = edit(tourRules, '.reduce((n, b) => n + b.seats, 0)\n', '.length\n')
  const perBooking = json(dcli('check'))
  ok(perBooking.errors.some((e) => e.check === 'tests' && e.file?.includes('tourBookings.test.ts') && e.message.includes('race for the last seat')), `seats counted per booking instead of per seat fail the race test (${JSON.stringify(perBooking.errors.map((e) => e.message))})`)
  writeFileSync(tourRules, tourOriginal)

  const salonRules = join(dapp, 'app', 'api', '_appointments.ts')
  const salonOriginal = edit(salonRules, '  if (mine.length) return mine.map((r) => r.id)\n', '')
  const seesAll = json(dcli('check'))
  ok(seesAll.errors.some((e) => e.check === 'tests' && e.message.includes('who signs in sees only their own schedule')), `a staff member who sees everyone's bookings fails the generated test (${JSON.stringify(seesAll.errors.map((e) => e.message))})`)
  writeFileSync(salonRules, salonOriginal)
  // As crmrails wrote it before 0.10: anyone no staff row links to (a stylist not linked yet) worked on every booking.
  // A small salon of its own: staff linked to accounts, a stylist role; check must see the stylist reach every booking.
  {
    const sapp = join(work, 'stylebook')
    const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8' })
    const made = [createSync(['stylebook'], { cwd: work, encoding: 'utf8' }), scli('add', 'entity', 'staff', 'name:text:required', 'user:ref:users', '--shared'), scli('add', 'entity', 'services', 'name:text:required', 'minutes:int:required', '--shared'), scli('add', 'booking', 'appointments', '--resource', 'staff', '--service', 'services'), scli('add', 'role', 'stylist', '--can', 'appointments:write', '--can', 'staff:read:all', '--can', 'services:read:all')]
    const sRules = join(sapp, 'app', 'api', '_appointments.ts')
    const green = made.every((r) => r.status === 0) ? json(scli('check')) : { ok: false, errors: made.map((r) => r.stderr) }
    edit(sRules, "  return rightOf(user.role, 'appointments')?.rows === 'all' ? null : []\n", '  return null\n')
    const unlinked = json(scli('check'))
    ok(green.ok && unlinked.errors.some((e) => e.check === 'rights' && e.file === 'app/api/appointments.ts' && e.message.includes('to the stylist role') && e.message.includes('rows by myAppointments')), `a stylist role on bookings is green; check fails when a stylist no staff row links to sees every booking (${JSON.stringify(green.errors).slice(0, 300)} ${JSON.stringify(unlinked.errors.map((e) => e.message)).slice(0, 600)})`)
  }
  // crmrails upgrade brings ownRows of each booking (linked, unlinked, by days) from the earlier text to a new app's.
  const helpers = ['app/api/_appointments.ts', 'app/api/_tourBookings.ts', 'app/api/_rentals.ts']
  const freshHelpers = Object.fromEntries(helpers.map((f) => [f, readFileSync(join(dapp, f), 'utf8')]))
  for (const f of helpers) writeFileSync(join(dapp, f), ownRowsBefore010(freshHelpers[f]))
  const upBook = dcli('upgrade')
  const sameHelpers = helpers.filter((f) => readFileSync(join(dapp, f), 'utf8') === freshHelpers[f])
  ok(upBook.status === 0 && sameHelpers.length === helpers.length && helpers.every((f) => ownRowsBefore010(freshHelpers[f]) !== freshHelpers[f]) && upBook.stdout.includes("works on every booking only with rows: 'all'"), `crmrails upgrade gives earlier bookings' ownRows the rows: 'all' rule, word for word (${sameHelpers.length}/${helpers.length}; ${upBook.stdout.split('\n').filter((l) => l.includes('booking')).join(' | ').slice(0, 500)}${upBook.stderr.slice(0, 200)})`)

  const rentRules = join(dapp, 'app', 'api', '_rentals.ts')
  const rentOriginal = edit(rentRules, '.where(eq(rentals.tokenHash, hashToken(token)))', '.where(token ? undefined : eq(rentals.tokenHash, hashToken(token)))')
  const anyToken = json(dcli('check'))
  ok(
    anyToken.errors.some((e) => e.check === 'tests' && e.file?.includes('rentals.test.ts') && e.message.includes('private link')) && anyToken.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/rent.ts'),
    `a client link that opens any booking fails the generated test and the probe (${JSON.stringify(anyToken.errors.map((e) => `${e.check}: ${e.message}`))})`,
  )
  writeFileSync(rentRules, rentOriginal)

  const tried = dcli('try')
  ok(tried.status === 0 && ['booking /#/book: ', 'booking /#/tour: ', 'booking /#/rent: '].every((x) => tried.stdout.includes(`✓ ${x}`)) && tried.stdout.trim().endsWith('all passed'), `try books the salon, races for the last seats of a tour and for the days of a rental (${tried.stdout.trim().split('\n').filter((l) => l.includes('booking') || l.startsWith('✗')).join(' | ')})`)

  // Over HTTP: the salon.
  await startServer({}, { cwd: dapp })
  const boss = session()
  const anonS = session()
  ok((await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })).status === 200, 'deeper bookings: first account')
  ok((await addPerson(boss, { email: 'olga@example.com', name: 'Olga' })).status === 200, 'the admin invites Olga, a master')
  const olgaUser = (await boss('GET', '/users')).body.find((u) => u.email === 'olga@example.com')
  const olga = (await boss('POST', '/staff', { name: 'Olga', userId: olgaUser.id })).body
  const ivan = (await boss('POST', '/staff', { name: 'Ivan' })).body
  const cut = (await boss('POST', '/services', { name: 'Haircut', minutes: 60 })).body
  const color = (await boss('POST', '/services', { name: 'Coloring', minutes: 120 })).body
  const daily = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '10:00', closes: '20:00' }))
  ok((await boss('PUT', `/appointments/services/${olga.id}`, { serviceIds: [cut.id] })).status === 200, 'the admin sets: Olga does haircuts only')
  const opts = (await anonS('GET', '/book/options')).body
  ok(opts.staff?.find((p) => p.id === olga.id)?.serviceIds?.join() === String(cut.id) && opts.staff?.find((p) => p.id === ivan.id)?.serviceIds === null, `the public options say who does what (${JSON.stringify(opts.staff)})`)
  const date = new Date(Date.now() + 3 * 86400_000).toISOString().slice(0, 10)
  const slotsFor = async (q) => (await anonS('GET', `/book/slots?${new URLSearchParams({ date, ...q })}`)).body
  ok((await slotsFor({ staffMemberId: olga.id, serviceId: color.id })).slots?.length === 0 && (await slotsFor({ staffMemberId: ivan.id, serviceId: color.id })).slots?.length > 0, 'Olga offers no coloring; Ivan does')
  const anyTime = (await slotsFor({ serviceId: cut.id })).slots?.[0]
  const anyOne = await Promise.all(['Any Ann', 'Any Bob'].map((name) => session()('POST', '/book', { serviceId: cut.id, startsAt: anyTime.startsAt, name, phone: '+1 555 0100' })))
  const third = await session()('POST', '/book', { serviceId: cut.id, startsAt: anyTime.startsAt, name: 'Any Cid', phone: '+1 555 0100' })
  const grid = (await boss('GET', `/appointments?date=${date}`)).body
  const anyRows = grid.appointments?.filter((a) => a.clientName.startsWith('Any ')) ?? []
  ok(
    anyOne.every((r) => r.status === 200) && third.status === 409 && anyRows.length === 2 && new Set(anyRows.map((a) => a.staffMemberId)).size === 2,
    `"anyone free": two visitors at ${anyTime?.time} land on Olga and Ivan, a third gets 409 (${JSON.stringify([...anyOne, third].map((r) => r.status))})`,
  )
  const olgaS = session()
  ok((await olgaS('POST', '/auth/login', { email: 'olga@example.com', password: 'secret123' })).status === 200, 'Olga signs in')
  const hers = (await olgaS('GET', `/appointments?date=${date}`)).body
  ok(
    hers.mine?.join() === String(olga.id) && hers.staff?.map((p) => p.id).join() === String(olga.id) && hers.appointments?.every((a) => a.staffMemberId === olga.id) && hers.appointments?.length === 1,
    `Olga sees only her own column and booking (${JSON.stringify({ mine: hers.mine, staff: hers.staff, n: hers.appointments?.length })})`,
  )
  const ivansBooking = anyRows.find((a) => a.staffMemberId === ivan.id)
  ok(
    (await olgaS('PUT', `/appointments/hours/${olga.id}`, { hours: daily })).status === 200 &&
      (await olgaS('PUT', `/appointments/days-off/${olga.id}`, { dates: [date] })).status === 200 &&
      (await olgaS('PUT', `/appointments/hours/${ivan.id}`, { hours: [] })).status === 403 &&
      (await olgaS('GET', `/appointments/${ivansBooking.id}`)).status === 404 &&
      (await olgaS('PUT', `/appointments/services/${olga.id}`, { serviceIds: [] })).status === 403,
    'Olga sets her own hours and a day off; Ivan\'s hours, his booking and her services list are not hers to change',
  )
  const next = new Date(Date.now() + 4 * 86400_000).toISOString().slice(0, 10)
  const first = (await anonS('GET', `/book/slots?date=${next}&staffMemberId=${ivan.id}&serviceId=${cut.id}`)).body.slots[0]
  const client = await session()('POST', '/book', { staffMemberId: ivan.id, serviceId: cut.id, startsAt: first.startsAt, name: 'Link Client', phone: '+1 555 0199', email: 'client@example.com' })
  const token = String(client.body?.link ?? '').split('/').pop()
  const outbox = sqlite(join(dapp, 'data.db'), "(db) => db.query(\"SELECT text FROM mail_outbox WHERE \\\"to\\\" = 'client@example.com'\").all().map((r) => r.text)")
  const later = (await anonS('GET', `/book/slots?date=${next}&staffMemberId=${ivan.id}&serviceId=${cut.id}`)).body.slots.at(-1)
  const moved = await session()('POST', `/book/visit/${token}/move`, { startsAt: later.startsAt })
  const seen = await session()('GET', `/book/visit/${token}`)
  const cancelled = await session()('POST', `/book/visit/${token}/cancel`)
  ok(
    client.status === 200 &&
      client.body.link.includes('/#/book/visit/') &&
      outbox.length === 1 &&
      outbox[0].includes(client.body.link) &&
      moved.status === 200 &&
      seen.body?.startsAt === later.startsAt &&
      cancelled.body?.status === 'cancelled' &&
      (await session()('GET', '/book/visit/not-the-token')).status === 404,
    `the client moves and cancels their visit by the private link from the e-mail (${JSON.stringify({ link: client.body?.link, outbox: outbox.length, moved: moved.status, cancelled: cancelled.body })})`,
  )

  // A tour for 20: 19 seats go to a group, two visitors race for the last one.
  const walk = (await boss('POST', '/tours', { name: 'Old town walk' })).body
  ok((await boss('PUT', `/tourBookings/hours/${walk.id}`, { hours: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '10:00', closes: '12:00' })) })).status === 200, 'the admin sets one tour a day, at 10:00')
  const tourSlot = (await anonS('GET', `/tour/slots?date=${date}&tourId=${walk.id}`)).body.slots?.[0]
  const group = await session()('POST', '/tour', { tourId: walk.id, startsAt: tourSlot.startsAt, seats: 19, name: 'School group', phone: '+1 555 0150' })
  const leftOne = (await anonS('GET', `/tour/slots?date=${date}&tourId=${walk.id}`)).body.slots?.[0]
  const lastSeat = await Promise.all(['Last One', 'Last Two'].map((name) => session()('POST', '/tour', { tourId: walk.id, startsAt: tourSlot.startsAt, name, phone: '+1 555 0151' })))
  const full = (await anonS('GET', `/tour/slots?date=${date}&tourId=${walk.id}`)).body.slots
  ok(
    tourSlot?.left === 20 && group.status === 200 && leftOne?.left === 1 && lastSeat.map((r) => r.status).sort().join() === '200,409' && !full.some((x) => x.startsAt === tourSlot.startsAt),
    `a tour for 20: a group takes 19, two visitors race for the last seat: 200 and 409, then the tour is full (${JSON.stringify({ left: [tourSlot?.left, leftOne?.left], race: lastSeat.map((r) => `${r.status} ${JSON.stringify(r.body)}`) })})`,
  )

  // A rental from date to date: the days are taken as a whole; anyone free; the client cancels by link.
  const bikes = [(await boss('POST', '/equipment', { name: 'Bike A' })).body, (await boss('POST', '/equipment', { name: 'Bike B' })).body]
  const d = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10)
  const rentA = await session()('POST', '/rent', { equipmentItemId: bikes[0].id, from: d(5), to: d(7), name: 'Renter One', phone: '+1 555 0160' })
  const clash = await session()('POST', '/rent', { equipmentItemId: bikes[0].id, from: d(7), to: d(8), name: 'Renter Two', phone: '+1 555 0161' })
  const after = await session()('POST', '/rent', { equipmentItemId: bikes[0].id, from: d(8), to: d(9), name: 'Renter Three', phone: '+1 555 0162' })
  const freeMid = (await anonS('GET', `/rent/free?from=${d(6)}&to=${d(6)}`)).body
  const anyBike = await session()('POST', '/rent', { from: d(6), to: d(6), name: 'Renter Any', phone: '+1 555 0163' })
  const noneLeft = await session()('POST', '/rent', { from: d(6), to: d(6), name: 'Renter None', phone: '+1 555 0164' })
  const rentToken = String(rentA.body?.link ?? '').split('/').pop()
  const rentCancel = await session()('POST', `/rent/visit/${rentToken}/cancel`)
  const freeAgain = (await anonS('GET', `/rent/free?from=${d(5)}&to=${d(7)}`)).body
  ok(
    rentA.status === 200 &&
      clash.status === 409 &&
      after.status === 200 &&
      freeMid.free?.join() === String(bikes[1].id) &&
      !JSON.stringify(freeMid).includes('Renter') &&
      anyBike.status === 200 &&
      noneLeft.status === 409 &&
      rentCancel.status === 200 &&
      freeAgain.free?.includes(bikes[0].id),
    `a rental from date to date: overlapping days get 409, the next day is free, "anyone free" takes the other bike, the client cancels by link (${JSON.stringify({ statuses: [rentA, clash, after, anyBike, noneLeft, rentCancel].map((r) => r.status), freeMid, freeAgain })})`,
  )
  await stopServer()
}

// ---- organizations: create --tenants, isolation over HTTP, the probe as another organization, forms by slug, import, add tenants, ship ----
async function tenantsSection() {
  const base = join(work, 'ten')
  mkdirSync(base, { recursive: true })
  const tapp = join(base, 'app')
  const tcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: tapp, encoding: 'utf8' })
  const checkOf = (r = tcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`))

  ok(createSync(['app', '--tenants'], { cwd: base, encoding: 'utf8' }).status === 0 && JSON.parse(readFileSync(join(tapp, 'crmrails.json'), 'utf8')).tenants === true, 'create --tenants')
  const agents = readFileSync(join(tapp, 'AGENTS.md'), 'utf8')
  createSync(['plain', '--no-install'], { cwd: base, encoding: 'utf8' })
  const fresh = readFileSync(join(base, 'plain', 'AGENTS.md'), 'utf8').replace(/<!-- crmrails:end -->[\s\S]*/, '')
  const extra = agents.replace(/<!-- crmrails:end -->[\s\S]*/, '').split('\n').filter((l) => !fresh.split('\n').includes(l))
  ok(extra.length === 1 && extra[0].includes('bunx crmrails help tenants') && !agents.includes('{{tenants}}') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 300, `AGENTS.md of a tenant app has one more line, pointing to crmrails help tenants (${Buffer.byteLength(agents)} bytes; ${JSON.stringify(extra)})`)
  const tskill = existsSync(join(tapp, SKILL_REL)) ? readFileSync(join(tapp, SKILL_REL), 'utf8') : ''
  ok(skillMeta(tskill)?.name === 'crmrails' && tskill.includes('This app has organizations') && !tskill.includes('{{tenants}}'), `the skill of a tenant app says which generators are refused there`)
  const helpTenants = tcli('help', 'tenants')
  ok(helpTenants.status === 0 && ['inOrg', 'orgId', '--org', 'newOrg()'].every((x) => helpTenants.stdout.includes(x)), 'crmrails help tenants prints the organization rules')
  const adds = [
    tcli('add', 'entity', 'contacts', 'name:text:required', 'email:email', 'notes:text', '--external'),
    tcli('add', 'entity', 'cars', 'make:text:required', '--parent', 'contacts'),
    tcli('add', 'entity', 'tools', 'title:text:required', 'sku:text:unique', '--shared'),
    tcli('add', 'form', 'contacts', 'name', 'email', '--path', 'contact-us', '--title', 'Contact us'),
  ]
  ok(adds.every((r) => r.status === 0) && readFileSync(join(tapp, 'app', 'db', 'tools.ts'), 'utf8').includes('orgId: integer(') && readFileSync(join(tapp, 'app', 'api', 'tools.ts'), 'utf8').includes('inOrg(user, tools.orgId)'), `add entity / add form in a tenant app write orgId and inOrg (${adds.map((r) => r.stderr.trim()).join(' ')})`)
  ok(adds[2].stdout.includes('inside one organization') && adds[2].stdout.includes('orgId comes from the session') && adds[3].stdout.includes('POST /api/forms/contact-us/<slug>'), `the summaries say where organizations come in (${adds[2].stdout.split('\n')[0]} | ${adds[3].stdout.split('\n')[0]})`)
  // The newer generators in a tenant app: a total with a bound, a global unique, a form that picks a public-read link; booking is refused.
  const newer = [
    tcli('add', 'entity', 'items', 'name:text:required', 'code:text:required:unique:global', '--shared'),
    tcli('add', 'entity', 'moves', 'qty:int:required', '--parent', 'items', '--shared', '--ledger', '--kind', 'in,out'),
    tcli('add', 'total', 'items.stock', 'sum:moves.qty', '--min', '0'),
    tcli('add', 'entity', 'masters', 'name:text:required', '--shared'),
  ]
  const mastersDb = join(tapp, 'app', 'db', 'masters.ts')
  writeFileSync(mastersDb, '// crmrails:public-read: masters\n' + readFileSync(mastersDb, 'utf8'))
  newer.push(tcli('add', 'entity', 'requests', 'name:text:required', 'master:ref:masters:required'), tcli('add', 'form', 'requests', 'name', 'master', '--path', 'ask', '--title', 'Ask'))
  const formApi = readFileSync(join(tapp, 'app', 'api', 'form-ask.ts'), 'utf8')
  ok(newer.every((r) => r.status === 0) && formApi.includes(".get('/:org/options'") && formApi.includes('eq(masters.orgId, org.id)') && readFileSync(join(tapp, 'app', 'db', 'items.ts'), 'utf8').includes('.on(t.orgId, t.code)'), `add total, :unique:global and a form with a picked link work in a tenant app; the picks stay in the form's organization (${newer.map((r) => r.stderr.trim()).join(' ')})`)
  const booking = tcli('add', 'booking', 'appointments', '--resource', 'masters')
  ok(booking.status === 1 && booking.stderr.includes('does not support apps with organizations') && !existsSync(join(tapp, 'app', 'api', 'appointments.ts')), `add booking refuses a tenant app clearly and writes nothing (${booking.stderr.trim()})`)
  const green = checkOf()
  ok(green.ok && ['contacts', 'cars', 'tools', 'activities', 'items', 'moves', 'masters', 'requests'].every((t) => green.probe.orgSeeded?.includes(t)) && green.tests.failed === 0, `a tenant app passes check; the probe seeded organization A in every table (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)
  ok(['forgot', 'reset', 'invite', 'password', 'two-factor', 'verify'].every((x) => green.probe.signin?.includes(x)) && green.probe.orgSeeded?.includes('invites'), `the sign-in probe runs in a tenant app, sign-up verification included; invites belong to an organization (${JSON.stringify(green.probe)})`)
  const signinHelpers = join(tapp, 'app', 'api', '_signin.ts')
  const signinOriginal = edit(signinHelpers, ', isNull(authTokens.usedAt), gt(authTokens.expiresAt, now))', ', isNull(authTokens.usedAt))')
  const noExpiry = checkOf()
  writeFileSync(signinHelpers, signinOriginal)
  ok(['an e-mail confirmation link still worked 31 days later', 'a reset link still worked 25 hours later'].every((m) => noExpiry.errors.some((e) => e.check === 'signin' && e.message.includes(m))), `a link that never expires is caught for sign-up verification and reset alike (${brief(noExpiry)})`)
  const teamApi = join(tapp, 'app', 'api', 'users.ts')
  const teamOriginal = edit(teamApi, '.where(and(inOrg(c.get(\'user\'), invites.orgId), isNull(invites.usedAt), gt(invites.expiresAt, new Date())))', '.where(and(isNull(invites.usedAt), gt(invites.expiresAt, new Date())))')
  const listLeak = checkOf()
  edit(teamApi, ".where(and(eq(invites.id, Number(c.req.param('id'))), inOrg(c.get('user'), invites.orgId)))", ".where(eq(invites.id, Number(c.req.param('id'))))")
  const inviteDeleteLeak = checkOf()
  writeFileSync(teamApi, teamOriginal)
  ok(listLeak.errors.some((e) => e.check === 'tenants' && e.message.includes('GET /users/invites showed an invite of another organization')) && inviteDeleteLeak.errors.some((e) => e.check === 'tenants' && e.message.includes('DELETE /users/invites/:id changed a row of another organization')), `invites without inOrg are caught: the list and the cancel (${brief(listLeak)} ${brief(inviteDeleteLeak)})`)
  ok(tcli('add', 'crm', '--frozen').status !== 0, 'frozen packs are refused in a tenant app')

  // crmrails try with two organizations.
  const tried = tcli('try')
  ok(
    tried.status === 0 && tried.stdout.includes("another organization's admin") && ['team', 'contacts', 'cars', 'tools', 'items', 'moves', 'requests', 'activity', 'form /#/contact-us/<slug>', 'form /#/ask/<slug>', 'pages'].every((n) => tried.stdout.includes(`✓ ${n}: `)) && tried.stdout.trim().endsWith('all passed') && !existsSync(join(tapp, 'data.db')),
    `try passes in a tenant app with two organizations (${tried.stdout.trim()})`,
  )
  const toolsApiTry = join(tapp, 'app', 'api', 'tools.ts')
  const toolsBeforeTry = edit(toolsApiTry, '    inOrg(user, tools.orgId),\n', '')
  const triedLeak = tcli('try')
  ok(triedLeak.status === 1 && triedLeak.stdout.includes('✗ tools:') && triedLeak.stdout.includes("GET /api/tools as another organization's admin: lists a row of another organization") && triedLeak.stdout.includes('inOrg(user, tools.orgId)'), `try fails on a shared list without inOrg, and says where (${triedLeak.stdout.trim()})`)
  writeFileSync(toolsApiTry, toolsBeforeTry)

  // The visitor probe in a tenant app: a public GET by organization slug that hands out a shared table.
  const dumpFile = join(tapp, 'app', 'api', 'tooldump.ts')
  writeFileSync(
    dumpFile,
    "// crmrails:public\nimport { Hono } from 'hono'\nimport { eq } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { organizations, tools } from '../db/schema'\nimport { rateLimit } from './_guard'\nexport const toolDumpRoutes = new Hono().get('/:org', rateLimit({ max: 30, windowSec: 60 }), async (c) =>\n  c.json(await db.select({ title: tools.title }).from(tools).innerJoin(organizations, eq(organizations.id, tools.orgId)).where(eq(organizations.slug, c.req.param('org')))),\n)\n",
  )
  const indexFile = join(tapp, 'app', 'api', 'index.ts')
  const indexOriginal = readFileSync(indexFile, 'utf8')
  writeFileSync(indexFile, indexOriginal.replace('// crmrails:imports', "import { toolDumpRoutes } from './tooldump'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/tooldump', toolDumpRoutes)\n  // crmrails:routes"))
  const sharedLeak = checkOf()
  ok(sharedLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/tooldump.ts' && e.message.includes('tools') && e.fix.includes('crmrails:public-read: tools')), `a public GET by organization slug returning a shared table is flagged (${brief(sharedLeak)})`)
  const toolsDb = join(tapp, 'app', 'db', 'tools.ts')
  const toolsDbOriginal = readFileSync(toolsDb, 'utf8')
  writeFileSync(toolsDb, '// crmrails:public-read: tools\n' + toolsDbOriginal)
  const marked = checkOf()
  ok(!marked.errors.some((e) => e.file === 'app/api/tooldump.ts') && marked.probe.orgSeeded?.includes('tools'), `marking it public-read clears it; tools are still watched across organizations (${brief(marked)})`)
  writeFileSync(toolsDb, toolsDbOriginal)
  writeFileSync(indexFile, indexOriginal)
  rmSync(dumpFile)

  // The Changes router of an app with organizations answers only the app's first admin: check calls it as the admin of an
  // organization that signed itself up (on this computer), and fails a copy that lets any admin in.
  const changesApi = join(tapp, 'app', 'api', 'changes.ts')
  const changesOriginal = readFileSync(changesApi, 'utf8')
  writeFileSync(changesApi, changesOriginal.replace("  .use('*', operatorOnly)\n", ''))
  const anyAdmin = checkOf()
  writeFileSync(changesApi, changesOriginal)
  ok(!anyAdmin.ok && anyAdmin.errors.some((e) => e.file === 'app/api/changes.ts' && e.message.includes('organization that signed itself up')), `check fails a Changes router that lets the admin of any organization in ${brief(anyAdmin)}`)

  // Two organizations over HTTP.
  const TPORT = await freePort()
  await startServer({}, { cwd: tapp, port: TPORT })
  let slugA, slugB
  try {
    const a = session(TPORT)
    const b = session(TPORT)
    const am = session(TPORT)
    const anonT = session(TPORT)
    ok((await a('POST', '/auth/signup', { organization: 'Acme', name: 'Ann', email: 'ann@acme.test', password: 'secret123' })).status === 200, 'sign-up creates organization Acme and signs its admin in')
    ok((await b('POST', '/auth/signup', { organization: 'Acme', name: 'Bob', email: 'bob@other.test', password: 'secret123' })).status === 200, 'a second sign-up with the same organization name creates another organization')
    const meA = (await a('GET', '/auth/me')).body
    const meB = (await b('GET', '/auth/me')).body
    slugA = meA.organization?.slug
    slugB = meB.organization?.slug
    ok(meA.user.role === 'admin' && meB.user.role === 'admin' && meA.user.orgId !== meB.user.orgId && slugA === 'acme' && slugB === 'acme-2', `each sign-up made a new organization with its own admin (${JSON.stringify({ a: meA.organization, b: meB.organization })})`)
    const verifyMail = sqlite(join(tapp, 'data.db'), `(db) => db.query("select text from mail_outbox where \\"to\\" = 'ann@acme.test' order by id desc").get()?.text ?? ''`)
    const verifyToken = verifyMail.match(/#\/verify\/([\w-]+)/)?.[1] ?? ''
    ok(meA.emailVerified === false && verifyToken !== '', `sign-up e-mails a link that confirms the address (${verifyMail.slice(0, 120)})`)
    ok((await anonT('POST', '/auth/verify', { token: verifyToken })).status === 200 && (await a('GET', '/auth/me')).body.emailVerified === true && (await anonT('POST', '/auth/verify', { token: verifyToken })).status === 400, 'the link confirms the e-mail once')
    ok((await b('POST', '/auth/signup', { organization: 'X', name: 'Ann again', email: 'ann@acme.test', password: 'secret123' })).status === 409, 'an e-mail already used cannot sign up again')
    // The Changes page and its Undo are the app's own, not an organization's: Bob signed himself up as an admin, on this
    // very computer, and still neither reads the change log nor undoes; Ann, the first admin, reads it.
    const here = { origin: `http://localhost:${TPORT}` }
    const bobLog = await b('GET', '/changes')
    const bobUndo = await b('POST', '/changes/undo', { snapshot: '2001-01-01T00-00-00-000Z' }, here)
    const annLog = await a('GET', '/changes')
    ok(bobLog.status === 403 && bobUndo.status === 403 && annLog.status === 200, `the admin of an organization that signed itself up neither reads the changes nor undoes; the first admin reads them (${bobLog.status} ${bobUndo.status}; ${annLog.status})`)

    const invited = await addPerson(a, { email: 'max@acme.test', name: 'Max', orgId: meB.user.orgId, port: TPORT })
    ok(invited.status === 200, `an admin invites a person, who joins from the link (${JSON.stringify(invited.body)})`)
    await am('POST', '/auth/login', { email: 'max@acme.test', password: 'secret123' })
    const maxMe = (await am('GET', '/auth/me')).body
    const teamB = (await b('GET', '/users')).body
    ok(maxMe.user?.orgId === meA.user.orgId && !teamB.some((u) => u.email === 'max@acme.test'), `an admin cannot invite into another organization: orgId in the body is ignored (${JSON.stringify({ max: maxMe.user, teamB })})`)
    ok((await b('DELETE', `/users/${maxMe.user.id}`)).status === 404 && (await am('GET', '/auth/me')).body.user?.id === maxMe.user.id, "an admin cannot remove a person of another organization")
    // Two admins of Acme demoting each other at once leave one; with Ann no longer an admin, the Changes page goes to the
    // admin of the first organization (Max), never to Bob, whose organization came second.
    const promotedMax = await a('PATCH', `/users/${maxMe.user.id}`, { role: 'admin' })
    const raceT = await Promise.all([a('PATCH', `/users/${maxMe.user.id}`, { role: 'manager' }), am('PATCH', `/users/${meA.user.id}`, { role: 'manager' })])
    const acmeTeam = async () => ((await a('GET', '/users')).status === 200 ? (await a('GET', '/users')).body : (await am('GET', '/users')).body) ?? []
    const acmeAdmins = (await acmeTeam()).filter?.((u) => u.role === 'admin').map((u) => u.email) ?? []
    if (acmeAdmins.includes('ann@acme.test')) {
      await a('PATCH', `/users/${maxMe.user.id}`, { role: 'admin' })
      await am('PATCH', `/users/${meA.user.id}`, { role: 'manager' })
    }
    const bobAfter = await b('GET', '/changes')
    const maxLog = await am('GET', '/changes')
    await am('PATCH', `/users/${meA.user.id}`, { role: 'admin' })
    await a('PATCH', `/users/${maxMe.user.id}`, { role: 'manager' })
    const acmeBack = (await acmeTeam()).map?.((u) => `${u.email}:${u.role}`).sort().join(',')
    ok(
      promotedMax.status === 200 && acmeAdmins.length === 1 && raceT.filter((r) => r.status === 200).length === 1 && raceT.filter((r) => r.status === 403).length === 1 && bobAfter.status === 403 && maxLog.status === 200 && acmeBack === 'ann@acme.test:admin,max@acme.test:manager',
      `two admins of one organization demoting each other at once leave one; with the first admin demoted, the Changes page answers an admin of the first organization, not the admin who signed up second (${raceT.map((r) => r.status).join(' ')}; ${acmeAdmins.join(',')}; bob ${bobAfter.status}, max ${maxLog.status}; ${acmeBack})`,
    )
    ok((await b('GET', '/users/names')).body.every((u) => u.name === 'Bob'), "the team names of one organization only")

    const contact = (await a('POST', '/contacts', { name: 'Olga' })).body
    const tool = (await a('POST', '/tools', { title: 'Drill', sku: 'D-1', orgId: meB.user.orgId })).body
    ok(contact.orgId === meA.user.orgId && tool.orgId === meA.user.orgId, `rows get the organization of the session, not of the body (${JSON.stringify({ contact, tool })})`)
    ok((await b('GET', '/contacts')).body.total === 0 && (await b('GET', `/contacts/${contact.id}`)).status === 404, "the admin of another organization does not see the contact")
    ok((await b('PATCH', `/contacts/${contact.id}`, { name: 'Taken' })).status === 404 && (await b('DELETE', `/contacts/${contact.id}`)).status === 404, 'nor edits or deletes it')
    ok((await b('GET', '/tools')).body.total === 0 && (await b('PATCH', `/tools/${tool.id}`, { title: 'Mine' })).status === 404, 'shared rows stay inside their organization too')
    ok((await b('POST', '/tools', { title: 'Drill', sku: 'D-1' })).status === 200, 'a unique value on a shared table is unique per organization')
    ok((await b('POST', '/cars', { make: 'Lada', contactId: contact.id })).status === 404, "nobody links a row to another organization's contact")
    ok((await am('GET', '/tools')).body.rows.some((t) => t.id === tool.id), 'a manager of the same organization sees the shared row')
    ok(!(await b('GET', '/activity')).body.some((x) => x.entity === 'contact'), "the activity log shows one organization's changes")

    ok((await anonT('POST', `/forms/contact-us/${slugA}`, { name: 'Visitor' })).body.ok === true, 'a public form names its organization in the path')
    ok((await a('GET', '/contacts')).body.rows.some((c) => c.name === 'Visitor') && !(await b('GET', '/contacts')).body.rows.some((c) => c.name === 'Visitor'), 'the visitor became a contact of that organization only')
    ok((await anonT('POST', '/forms/contact-us/no-such-org', { name: 'Lost' })).status === 404, 'a form with an unknown organization answers 404')
    // Ann, the app's first user, ends up in Bob's organization (moved there in the database): the app's first user is no
    // longer in its first organization. The Changes page still answers the admins of the first organization (Acme: Max),
    // never Bob.
    const maxAdmin = await a('PATCH', `/users/${maxMe.user.id}`, { role: 'admin' })
    sqlite(join(tapp, 'data.db'), `(db) => db.run('UPDATE users SET org_id = ${Number(meB.user.orgId)} WHERE id = ${Number(meA.user.id)}')`)
    const bobNow = await b('GET', '/changes')
    const maxNow = await am('GET', '/changes')
    ok(maxAdmin.status === 200 && bobNow.status === 403 && maxNow.status === 200, `with the app's first user in another organization, the Changes page answers an admin of the first organization, not the admin of the organization that signed up next (max ${maxAdmin.status}; bob ${bobNow.status}, max ${maxNow.status})`)
  } finally {
    await stopServer()
  }

  // The probe as another organization: a removed organization filter fails the check.
  const toolsApi = join(tapp, 'app', 'api', 'tools.ts')
  const toolsOriginal = edit(toolsApi, '    inOrg(user, tools.orgId),\n', '')
  const noOrgList = checkOf()
  ok(noOrgList.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/tools.ts' && e.message.includes('GET /tools returned a row of another organization') && e.fix.includes('inOrg(c.get("user"), tools.orgId)')), `a shared list without inOrg is flagged (${brief(noOrgList)})`)
  writeFileSync(toolsApi, toolsOriginal)
  const ownedPath = join(tapp, 'app', 'api', '_owned.ts')
  const ownedOriginal = edit(ownedPath, 'return and(inOrg(user, orgColumnOf(ownerColumn)), rowsOf(user, ownerColumn))', 'return and(rowsOf(user, ownerColumn))')
  const noOrgOwned = checkOf()
  ok(noOrgOwned.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/contacts.ts' && e.message.includes('to an admin of that organization')) && noOrgOwned.errors.some((e) => e.check === 'tenants' && /PATCH|DELETE/.test(e.message)), `visibleTo without the organization: the other organization's admin sees and changes rows (${brief(noOrgOwned)})`)
  writeFileSync(ownedPath, ownedOriginal)
  const usersApi = join(tapp, 'app', 'api', 'users.ts')
  const usersOriginal = edit(usersApi, ".from(users).where(inOrg(c.get('user'), users.orgId)).orderBy(users.name)", '.from(users).orderBy(users.name)')
  const namesLeak = checkOf()
  ok(namesLeak.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/users.ts' && e.message.includes('/users/names')), `team names of another organization are flagged (${brief(namesLeak)})`)
  writeFileSync(usersApi, usersOriginal)
  const deletePath = edit(usersApi, ".delete(users).where(and(eq(users.id, id), inOrg(me, users.orgId)))", '.delete(users).where(eq(users.id, id))')
  const deleteLeak = checkOf()
  ok(deleteLeak.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/users.ts' && e.message.startsWith('DELETE /users/:id changed a row of another organization')), `removing a person of another organization is flagged (${brief(deleteLeak)})`)
  writeFileSync(usersApi, deletePath)
  writeFileSync(join(tapp, 'app', 'db', 'notes.ts'), "import { sqliteTable, text, integer } from 'drizzle-orm/sqlite-core'\n\nexport const notes = sqliteTable('notes', {\n  id: integer('id').primaryKey({ autoIncrement: true }),\n  body: text('body').notNull(),\n})\n")
  const noOrgTable = checkOf()
  ok(noOrgTable.errors.some((e) => e.check === 'tenants' && e.file === 'app/db/notes.ts' && e.line === 3 && e.message.includes('no orgId')), `a table without orgId fails the check (${brief(noOrgTable)})`)
  rmSync(join(tapp, 'app', 'db', 'notes.ts'))
  const back = checkOf()
  ok(back.ok, `putting the filters back makes check green (${brief(back)})`)

  // Import: rows go to the organization named by --org; the same source ids in two organizations are two rows.
  mkdirSync(join(tapp, 'data'), { recursive: true })
  writeFileSync(join(tapp, 'data', 'people.csv'), 'id,name,email\n1,Olga Import,olga@example.com\n2,Ivan Import,ivan@example.com\n')
  const noOrg = lastJson(tcli('import', 'contacts', 'data/people.csv').stdout)
  ok(noOrg.ok === false && noOrg.error.includes('--org'), `import in a tenant app asks for --org (${noOrg.error})`)
  const intoA = lastJson(tcli('import', 'contacts', 'data/people.csv', '--org', slugA).stdout)
  const intoB = lastJson(tcli('import', 'contacts', 'data/people.csv', '--org', slugB).stdout)
  const againA = lastJson(tcli('import', 'contacts', 'data/people.csv', '--org', slugA).stdout)
  const rows = sqlite(join(tapp, 'data.db'), "(db) => db.query(\"SELECT c.org_id AS org, u.org_id AS ownerOrg FROM contacts c JOIN users u ON u.id = c.owner_id WHERE c.external_id IS NOT NULL\").all()")
  ok(intoA.created === 2 && intoB.created === 2 && againA.unchanged === 2 && rows.length === 4 && rows.every((r) => r.org === r.ownerOrg), `import --org writes into that organization, owned by its admin; ids are per organization (${JSON.stringify({ intoA: intoA.created, intoB: intoB.created, againA: againA.unchanged, rows })})`)

  // Ship a tenant app to a local folder: the deploy, the health check and sign-up on the live app.
  const srv = join(base, 'srv')
  const SPORT = await freePort()
  if (PG) writeFileSync(join(tapp, '.env.production'), `DATABASE_URL=${pgUrl(join(srv, 'shared'))}\n`)
  try {
    ok(tcli('ship', 'init', `local:${srv}`, '--port', String(SPORT)).status === 0, 'ship init for the tenant app')
    const shipped = lastJson(tcli('ship').stdout)
    const live = session(SPORT)
    ok(shipped.ok && (await live('POST', '/auth/signup', { organization: 'Live', name: 'L', email: 'l@live.test', password: 'secret123' })).status === 200, `ship deploys the tenant app; sign-up works on it (${JSON.stringify(shipped).slice(0, 300)})`)
  } finally {
    spawnSync(join(srv, 'bin', 'svc'), ['stop'])
  }

  // add tenants on an existing app: the user who exists goes to one organization; with entities it is refused.
  const old = join(base, 'old')
  const ocli = (...args) => spawnSync('node', [CLI, ...args], { cwd: old, encoding: 'utf8' })
  ok(createSync(['old'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app without organizations')
  const OPORT = await freePort()
  await startServer({}, { cwd: old, port: OPORT })
  await session(OPORT)('POST', '/auth/setup', { email: 'first@old.test', password: 'secret123', name: 'First' })
  await stopServer()
  const added = ocli('add', 'tenants')
  ok(added.status === 0 && added.stdout.includes('migration: created') && JSON.parse(readFileSync(join(old, 'crmrails.json'), 'utf8')).tenants && readFileSync(join(old, 'AGENTS.md'), 'utf8').includes('bunx crmrails help tenants'), `add tenants on an existing app (${(added.stderr || added.stdout).trim().slice(0, 300)})`)
  const oldCheck = JSON.parse(ocli('check').stdout)
  ok(oldCheck.ok, `the app passes check after add tenants; the migration replays on data (${JSON.stringify(oldCheck.errors)})`)
  await startServer({}, { cwd: old, port: OPORT })
  try {
    const first = session(OPORT)
    await first('POST', '/auth/login', { email: 'first@old.test', password: 'secret123' })
    const me = (await first('GET', '/auth/me')).body
    ok(me.user?.role === 'admin' && me.organization?.slug === 'main', `the existing admin is the admin of "My organization" (${JSON.stringify(me)})`)
    ok((await session(OPORT)('POST', '/auth/signup', { organization: 'New Co', name: 'N', email: 'n@new.test', password: 'secret123' })).status === 200, 'sign-up works after add tenants')
  } finally {
    await stopServer()
  }
  ok(ocli('add', 'entity', 'notes', 'body:text:required').status === 0 && JSON.parse(ocli('check').stdout).ok, 'add entity after add tenants is green')
  const late = join(base, 'late')
  createSync(['late'], { cwd: base, encoding: 'utf8' })
  spawnSync('node', [CLI, 'add', 'entity', 'contacts', 'name:text:required'], { cwd: late, encoding: 'utf8' })
  const refused = spawnSync('node', [CLI, 'add', 'tenants'], { cwd: late, encoding: 'utf8' })
  ok(refused.status !== 0 && refused.stderr.includes('without entities') && !JSON.parse(readFileSync(join(late, 'crmrails.json'), 'utf8')).tenants, `add tenants is refused once entities exist (${refused.stderr.trim()})`)

  // The crm example built in a tenant app, in Russian: every generator in tenant mode, translated.
  const made = createSync(['crm', '--tenants', '--example', 'crm', '--lang', 'ru'], { cwd: base, encoding: 'utf8' })
  const crmCheck = made.status === 0 ? JSON.parse(spawnSync('node', [CLI, 'check'], { cwd: join(base, 'crm'), encoding: 'utf8' }).stdout) : { ok: false, errors: [made.stderr], warnings: [] }
  ok(crmCheck.ok && crmCheck.tests.failed === 0 && ['companies', 'contacts', 'deals'].every((t) => crmCheck.probe.orgSeeded?.includes(t)) && !crmCheck.warnings.some((w) => w.check === 'i18n'), `create --tenants --example crm --lang ru passes check (${JSON.stringify({ errors: crmCheck.errors, warnings: crmCheck.warnings?.slice(0, 3) })})`)
  const crmTry = spawnSync('node', [CLI, 'try'], { cwd: join(base, 'crm'), encoding: 'utf8' })
  ok(crmTry.status === 0 && crmTry.stdout.trim().endsWith('all passed'), `try passes on the tenant crm example (${crmTry.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}

// ---- staff roles (add role) and accounts for people outside the company (add accounts) ----
async function accountsSection() {
  const base = join(work, 'acc')
  mkdirSync(base, { recursive: true })
  const aapp = join(base, 'app')
  const acli = (...args) => spawnSync('node', [CLI, ...args], { cwd: aapp, encoding: 'utf8' })
  const checkOf = (r = acli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`))
  /** Break a file on purpose, run check, put the file back; returns the check. */
  const broken = (rel, from, to) => {
    const path = join(aapp, rel)
    const original = edit(path, from, to)
    try {
      return checkOf()
    } finally {
      writeFileSync(path, original)
    }
  }

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for roles and accounts')
  const agents = readFileSync(join(aapp, 'AGENTS.md'), 'utf8')
  const helpRoles = acli('help', 'roles')
  const helpAccounts = acli('help', 'accounts')
  ok(
    helpRoles.status === 0 && helpRoles.stdout.includes('--sees requests --by assignee') && helpAccounts.status === 0 && helpAccounts.stdout.includes('add accounts dealer --record dealers') && pointsTo(agents, 'roles') && pointsTo(agents, 'accounts') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES,
    `crmrails help roles|accounts print the recipes; AGENTS.md points to them in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  const adds = [
    acli('add', 'entity', 'flats', 'number:text:required'),
    acli('add', 'entity', 'requests', 'title:text:required', 'flat:ref:flats:required', 'assignee:ref:users', 'status:status:new,done'),
    acli('add', 'entity', 'dealers', 'name:text:required'),
    acli('add', 'entity', 'items', 'name:text:required', 'qty:int', '--shared'),
    acli('add', 'entity', 'orders', 'qty:int:required', 'dealer:ref:dealers:required', 'item:ref:items:required'),
  ]
  const requestsApi = readFileSync(join(aapp, 'app', 'api', 'requests.ts'), 'utf8')
  ok(adds.every((r) => r.status === 0) && requestsApi.includes('assigneeName: users.name') && requestsApi.includes("assertVisible(user, users, data.assigneeId, 'user')") && readFileSync(join(aapp, 'app', 'ui', 'pages', 'Requests.tsx'), 'utf8').includes('client.api.users.names.$get()'), `entities, with a link to a person on the team (assignee:ref:users) picked from /api/users/names (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)

  // What the generators refuse, before writing anything.
  const refusals = [
    [acli('add', 'role', 'admin', '--can', 'flats:read'), 'built-in role'],
    [acli('add', 'role', 'auditor', '--sees', 'items', '--by', 'name'), 'items is shared'],
    [acli('add', 'role', 'auditor', '--can', 'nope:read'), 'no entity nope'],
    [acli('add', 'accounts', 'resident', '--record', 'flats', '--reads', 'requests'), 'owned by managers'],
    [acli('add', 'accounts', 'resident', '--record', 'flats', '--sees', 'items'), 'has no link to flats'],
    [acli('add', 'accounts', 'customer', '--record', 'orders', '--sees', 'requests', '--signup'), 'has no link to orders'],
    [acli('add', 'accounts', 'dealer', '--record', 'requests', '--reads', 'items', '--signup'), '--signup makes a request from the sign-up form'],
  ]
  ok(refusals.every(([r, text]) => r.status !== 0 && r.stderr.includes(text)) && !existsSync(join(aapp, 'app', 'db', 'roles.ts')) && !existsSync(join(aapp, 'app', 'api', 'resident.ts')), `add role / add accounts refuse what cannot work, and say why (${refusals.map(([r]) => r.stderr.trim()).join(' | ')})`)

  const role = acli('add', 'role', 'technician', '--sees', 'requests', '--by', 'assignee', '--can', 'requests:write', '--can', 'flats:read:all')
  const resident = acli('add', 'accounts', 'resident', '--record', 'flats', '--sees', 'requests', '--create', 'requests')
  const dealer = acli('add', 'accounts', 'dealer', '--record', 'dealers', '--sees', 'orders', '--create', 'orders', '--reads', 'items')
  ok(role.status === 0 && role.stdout.includes('403 on dealers, items, orders') && readFileSync(join(aapp, 'app', 'db', 'auth.ts'), 'utf8').includes("'admin', 'manager', 'technician'") && readFileSync(join(aapp, 'app', 'api', 'flats.ts'), 'utf8').includes("allow('flats')"), `add role technician: ROLES, RIGHTS, allow() in every router (${(role.stderr || role.stdout).trim().split('\n')[0]})`)
  ok(resident.status === 0 && dealer.status === 0 && dealer.stdout.includes('every items row, read-only') && readFileSync(join(aapp, 'app', 'ui', 'pages', 'FlatCard.tsx'), 'utf8').includes('<ResidentAccess flatId={r.id} />'), `add accounts resident / dealer: their own sign-in, routes and cabinet; staff invite from the record page (${(resident.stderr + dealer.stderr).trim()})`)
  const after = acli('add', 'entity', 'notes', 'body:text:required')
  ok(after.status === 0 && readFileSync(join(aapp, 'app', 'api', 'notes.ts'), 'utf8').includes("requireUser, allow('notes')") && after.stdout.includes('technician: 403 on /api/notes'), `an entity added after the role has allow() and says the role gets 403 (${after.stdout.split('\n').find((l) => l.includes('roles')) ?? after.stderr})`)

  const green = checkOf()
  ok(green.ok && green.probe.roles?.includes('technician') && ['resident', 'dealer'].every((k) => green.probe.accounts?.includes(k)) && green.tests.failed === 0, `check is green; the probe called every route as the technician and as two accounts of each kind (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)
  // Sign-in basics next to roles and accounts: the base's sign-in probe still runs (and not on the residents' own /login),
  // every password hash in the app goes through hashPassword (cheap under NODE_ENV=test), accounts can reset their password.
  const apiDir = join(aapp, 'app', 'api')
  const rawHash = readdirSync(apiDir).filter((f) => f !== '_password.ts' && /Bun\.password\.hash/.test(readFileSync(join(apiDir, f), 'utf8')))
  const residentAuth = readFileSync(join(apiDir, 'resident-auth.ts'), 'utf8')
  ok(
    ['forgot', 'reset', 'invite', 'password', 'two-factor'].every((x) => green.probe.signin?.includes(x)) && !rawHash.length && residentAuth.includes('await hashPassword(password)') && residentAuth.includes(".post('/forgot'") && /a forgotten password/.test(readFileSync(join(aapp, 'app', 'test', 'resident-accounts.test.ts'), 'utf8')),
    `with roles and accounts the sign-in probe runs on the base routes; passwords are hashed only through hashPassword (raw: ${JSON.stringify(rawHash)}); accounts get /forgot and its test (${JSON.stringify(green.probe.signin)})`,
  )
  const tried = acli('try')
  ok(
    tried.status === 0 && ['role technician', 'resident accounts', 'dealer accounts', 'accounts apart'].every((n) => tried.stdout.includes(`✓ ${n}: `)) && tried.stdout.trim().endsWith('all passed'),
    `try signs in as the technician and two accounts of each kind (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓') || /role|accounts/.test(l)).join(' | ')})`,
  )

  // Over HTTP: a resident files a request and sees only theirs; a technician sees only assigned ones; a dealer sees the shared stock and only its orders.
  const APORT = await freePort()
  await startServer({}, { cwd: aapp, port: APORT })
  try {
    const admin = session(APORT)
    const m = session(APORT)
    const tech = session(APORT)
    const r1 = session(APORT)
    const r2 = session(APORT)
    const d1 = session(APORT)
    await admin('POST', '/auth/setup', { email: 'boss@acc.test', password: 'secret123', name: 'Boss' })
    for (const [who, email, roleName] of [
      [m, 'max@acc.test', 'manager'],
      [tech, 'tom@acc.test', 'technician'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], role: roleName, port: APORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const techId = (await tech('GET', '/auth/me')).body.user.id
    const flat1 = (await m('POST', '/flats', { number: '12' })).body
    const flat2 = (await m('POST', '/flats', { number: '14' })).body
    const assigned = (await m('POST', '/requests', { title: 'Boiler', flatId: flat1.id, assigneeId: techId })).body
    const other = (await m('POST', '/requests', { title: 'Door', flatId: flat2.id })).body
    const join = async (who, flatId, email) => {
      const sent = await m('POST', '/resident-access', { flatId, email, name: email.split('@')[0] })
      return who('POST', '/resident-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })
    }
    ok((await join(r1, flat1.id, 'ann@flat.test')).status === 200 && (await join(r2, flat2.id, 'bob@flat.test')).status === 200, 'staff invite two residents to two flats; each joins by the link')
    // A resident who forgot the password: the same answer for an unknown e-mail, a 30-minute link by e-mail, used once; old sessions end.
    const r1b = session(APORT)
    await r1b('POST', '/resident-auth/login', { email: 'ann@flat.test', password: 'secret123' })
    const forgotKnown = await session(APORT)('POST', '/resident-auth/forgot', { email: 'ann@flat.test' })
    const forgotUnknown = await session(APORT)('POST', '/resident-auth/forgot', { email: 'nobody@flat.test' })
    const resetMail = sqlite(`${aapp}/data.db`, `(db) => db.query("select text from mail_outbox where \\"to\\" = 'ann@flat.test' order by id desc").get()?.text ?? ''`)
    const resetToken = resetMail.match(/#\/resident\/join\/([\w-]+)/)?.[1] ?? ''
    const reset = await r1('POST', '/resident-auth/join', { token: resetToken, password: 'secret456' })
    ok(
      forgotKnown.status === 200 && JSON.stringify(forgotKnown.body) === JSON.stringify(forgotUnknown.body) && reset.status === 200 && (await r1b('GET', '/resident/requests')).status === 401 && (await session(APORT)('POST', '/resident-auth/login', { email: 'ann@flat.test', password: 'secret456' })).status === 200 && (await session(APORT)('POST', '/resident-auth/join', { token: resetToken, password: 'secret789' })).status === 410,
      `a resident resets a forgotten password from an e-mailed link: same answer for an unknown e-mail, the link works once, other sessions end (${resetMail.slice(0, 100)})`,
    )
    const filed = await r1('POST', '/resident/requests', { title: 'Leak in the kitchen', flatId: flat2.id })
    const staffView = (await m('GET', `/requests/${filed.body.id}`)).body
    ok(filed.status === 200 && staffView.flatId === flat1.id && staffView.ownerId !== undefined, `a resident files a request; it is of their flat even with another flat in the body, and the flat's manager sees it (${JSON.stringify(staffView)})`)
    const mine = (await r1('GET', '/resident/requests')).body.rows.map((r) => r.id).sort()
    const theirs = (await r2('GET', '/resident/requests')).body.rows.map((r) => r.id)
    ok(JSON.stringify(mine) === JSON.stringify([assigned.id, filed.body.id].sort()) && JSON.stringify(theirs) === JSON.stringify([other.id]) && (await r2('GET', `/resident/requests/${filed.body.id}`)).status === 404, `each resident sees only the requests of their own flat (${JSON.stringify({ mine, theirs })})`)
    ok((await r1('GET', '/requests')).status === 401 && (await m('GET', '/resident/requests')).status === 401 && (await r1('GET', '/users/names')).status === 401, 'a resident never opens staff routes, and staff never open resident ones')
    const techList = (await tech('GET', '/requests')).body.rows.map((r) => r.id)
    ok(JSON.stringify(techList) === JSON.stringify([assigned.id]) && (await tech('GET', `/requests/${other.id}`)).status === 404, `the technician sees only the request assigned to them (${JSON.stringify(techList)})`)
    ok((await tech('PATCH', `/requests/${assigned.id}`, { status: 'done' })).body.status === 'done' && (await tech('GET', '/flats')).body.total === 2 && (await tech('POST', '/flats', { number: '99' })).status === 403 && (await tech('GET', '/dealers')).status === 403, 'the technician updates their request, reads every flat, cannot add one, and gets 403 on dealers')

    const dealerA = (await m('POST', '/dealers', { name: 'North' })).body
    const dealerB = (await m('POST', '/dealers', { name: 'South' })).body
    const pump = (await m('POST', '/items', { name: 'Pump', qty: 5 })).body
    const theirOrder = (await m('POST', '/orders', { qty: 1, dealerId: dealerB.id, itemId: pump.id })).body
    const sent = await m('POST', '/dealer-access', { dealerId: dealerA.id, email: 'dina@north.test', name: 'Dina' })
    ok((await d1('POST', '/dealer-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })).status === 200, 'a dealer joins by the invite link')
    const stock = (await d1('GET', '/dealer/items')).body.rows
    const ordered = await d1('POST', '/dealer/orders', { qty: 2, itemId: pump.id, dealerId: dealerB.id })
    const orders = (await d1('GET', '/dealer/orders')).body.rows
    ok(stock.some((i) => i.name === 'Pump' && !('createdBy' in i)) && [403, 404].includes((await d1('POST', '/dealer/items', { name: 'Mine', qty: 1 })).status), 'the dealer sees the shared stock, read-only (a write is refused by ACCOUNT_RIGHTS)')
    ok(ordered.status === 200 && ordered.body.itemName === 'Pump' && orders.length === 1 && orders[0].id === ordered.body.id && (await m('GET', `/orders/${ordered.body.id}`)).body.dealerId === dealerA.id && (await d1('GET', `/dealer/orders/${theirOrder.id}`)).status === 404, `the dealer orders from the stock and sees only its own orders (${JSON.stringify(orders)})`)
    ok((await d1('GET', '/resident/requests')).status === 401 && (await r1('GET', '/dealer/orders')).status === 401, 'a dealer never opens resident routes, nor a resident dealer ones')
  } finally {
    await stopServer()
  }

  // Each leak broken on purpose and caught by check.
  const residentLeak = broken('app/api/resident.ts', "const where = mine(c.get('account'), requests.flatId)", 'const where = undefined')
  ok(residentLeak.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/resident.ts' && e.message.includes('GET /resident/requests returned a row of another resident') && e.fix.includes('mine(c.get(\'account\'), requests.flatId)')), `a resident list without mine() is flagged (${brief(residentLeak)})`)
  const forged = broken('app/api/resident.ts', 'values({ ...data, flatId: account.flatId,', 'values({ ...data, flatId: data.flatId ?? account.flatId,')
  ok(forged.errors.some((e) => e.check === 'types'), 'a create that reads the link from the body does not even type-check while the input leaves it out')
  const residentApi = join(aapp, 'app', 'api', 'resident.ts')
  const residentOriginal = readFileSync(residentApi, 'utf8')
  writeFileSync(residentApi, residentOriginal.replace('  title: z.string().trim().min(1),\n', '  title: z.string().trim().min(1),\n  flatId: z.number().int().optional(),\n').replace('values({ ...data, flatId: account.flatId,', 'values({ ...data, flatId: data.flatId ?? account.flatId,'))
  const forgedLink = checkOf()
  writeFileSync(residentApi, residentOriginal)
  ok(forgedLink.errors.some((e) => e.check === 'accounts' && e.message.includes('POST /resident/requests let resident B add a row of another resident') && e.fix.includes("c.get('account').flatId")), `a create that takes flatId from the body is flagged (${brief(forgedLink)})`)
  const dealerLeak = broken('app/api/dealer.ts', "and(eq(orders.id, Number(c.req.param('id'))), mine(c.get('account'), orders.dealerId))", "eq(orders.id, Number(c.req.param('id')))")
  ok(dealerLeak.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/dealer.ts' && e.message.includes('GET /dealer/orders/:id returned a row of another dealer')), `a dealer's order page without mine() is flagged (${brief(dealerLeak)})`)
  const staffOpen = (() => {
    const original = edit(residentApi, ".use('*', requireAccount)", ".use('*', requireUser)")
    writeFileSync(residentApi, readFileSync(residentApi, 'utf8').replace('import { allowAccount, mine, requireAccount,', "import { requireUser } from './_guard'\nimport { allowAccount, mine,"))
    try {
      return checkOf()
    } finally {
      writeFileSync(residentApi, original)
    }
  })()
  ok(staffOpen.errors.some((e) => e.check === 'auth' && e.file === 'app/api/resident.ts' && e.message.includes('requireAccount')) && staffOpen.errors.some((e) => e.check === 'access' && e.file === 'app/api/resident.ts' && e.message.includes('to a staff session')), `resident routes guarded by requireUser are flagged (${brief(staffOpen)})`)
  // The guard of another kind, and no allowAccount (which reads ACCOUNT_RIGHTS of the kind it belongs to) in front of it.
  const crossKind = (() => {
    const path = join(aapp, 'app/api/dealer.ts')
    const original = readFileSync(path, 'utf8')
    writeFileSync(path, original.replace("from './_dealer'", "from './_resident'").replace(/\n {2}\.use\('[^']*', allowAccount\('\w+'\)\)/g, '').replace('import { allowAccount, mine,', 'import { mine,'))
    try {
      return checkOf()
    } finally {
      writeFileSync(path, original)
    }
  })()
  ok(crossKind.errors.some((e) => e.check === 'access' && e.file === 'app/api/dealer.ts' && e.message.includes('to a resident account')), `dealer routes that let a resident in are flagged (${brief(crossKind)})`)
  const lookupFile = join(aapp, 'app', 'api', 'lookup.ts')
  writeFileSync(lookupFile, "import { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { flats } from '../db/schema'\nimport { requireAccount, type AccountEnv } from './_resident'\n\nexport const lookupRoutes = new Hono<AccountEnv>().use('*', requireAccount).get('/', async (c) => c.json(await db.select().from(flats)))\n")
  const indexFile = join(aapp, 'app', 'api', 'index.ts')
  const indexOriginal = readFileSync(indexFile, 'utf8')
  writeFileSync(indexFile, indexOriginal.replace('// crmrails:imports', "import { lookupRoutes } from './lookup'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/lookup', lookupRoutes)\n  // crmrails:routes"))
  const staffToAccount = checkOf()
  writeFileSync(indexFile, indexOriginal)
  rmSync(lookupFile)
  ok(staffToAccount.errors.some((e) => e.check === 'access' && e.file === 'app/api/lookup.ts' && e.message.includes('to a resident account')), `a staff file that a resident's cookie opens is flagged (${brief(staffToAccount)})`)
  const invite = broken('app/api/resident-access.ts', "    await assertVisible(c.get('user'), flats, flatId, 'flat')\n    const token", '    const token')
  ok(invite.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/resident-access.ts' && e.message.includes("invite a resident to manager A's flats row")), `inviting to another manager's flat is flagged (${brief(invite)})`)
  const assignedLeak = broken('app/api/_rights.ts', '  if (column) return eq(column, user.id)', '  if (column) return undefined')
  ok(assignedLeak.errors.some((e) => e.check === 'rights' && e.file === 'app/api/requests.ts' && e.message.includes('GET /requests showed requests.') && e.message.includes('to the technician role') && e.message.includes('rows by assigneeId')), `the technician seeing requests not assigned to them is flagged (${brief(assignedLeak)})`)
  const writeLeak = broken('app/api/flats.ts', "requireUser, allow('flats'))", 'requireUser)')
  ok(writeLeak.errors.some((e) => e.check === 'rights' && e.file === 'app/api/flats.ts' && e.message.startsWith('POST /flats answers') && e.message.includes('may not create flats') && e.fix.includes("allow('flats')")), `a router without allow() answers the technician's writes, and is flagged (${brief(writeLeak)})`)
  const closedLeak = broken('app/api/dealers.ts', "requireUser, allow('dealers'))", 'requireUser)')
  ok(closedLeak.errors.some((e) => e.check === 'rights' && e.file === 'app/api/dealers.ts' && e.message.includes('nothing on dealers')), `a table the technician has no right to, opened to them, is flagged (${brief(closedLeak)})`)
  const triedLeak = (() => {
    const original = edit(residentApi, "const where = mine(c.get('account'), requests.flatId)", 'const where = undefined')
    try {
      return acli('try')
    } finally {
      writeFileSync(residentApi, original)
    }
  })()
  ok(triedLeak.status === 1 && triedLeak.stdout.includes('✗ resident accounts:') && triedLeak.stdout.includes('lists a row of another resident'), `try fails on a resident list without mine(), and says where (${triedLeak.stdout.split('\n').filter((l) => l.startsWith('✗') || l.startsWith('    ')).join(' | ')})`)
  // Accounts made before 0.10 stored their sessions as the cookie: upgrade hashes them (guard, sign-out, test) as add accounts writes them now.
  const rawResident = [
    ['app/api/_resident.ts', 'eq(residentSessions.id, hashToken(sid))', 'eq(residentSessions.id, sid)'],
    ['app/api/_resident.ts', 'values({ id: hashToken(id), accountId,', 'values({ id, accountId,'],
    ['app/api/resident-auth.ts', 'eq(residentSessions.id, hashToken(sid))', 'eq(residentSessions.id, sid)'],
    ['app/test/resident-accounts.test.ts', 'values({ id: hashToken(sid), accountId', 'values({ id: sid, accountId'],
    ['app/test/resident-accounts.test.ts', "import { COOKIE, hashToken } from '../api/_resident'", "import { COOKIE } from '../api/_resident'"],
  ]
  const residentAsWritten = new Map()
  for (const [rel, from, to] of rawResident) {
    const before = edit(join(aapp, rel), from, to)
    if (!residentAsWritten.has(rel)) residentAsWritten.set(rel, before)
  }
  const accUp = acli('upgrade')
  const accDiffer = [...residentAsWritten].filter(([rel, text]) => readFileSync(join(aapp, rel), 'utf8') !== text).map(([rel]) => rel)
  ok(accUp.status === 0 && accUp.stdout.includes('resident sessions') && accDiffer.length === 0, `upgrade stores the sessions of an older app's resident accounts hashed, as add accounts writes them now (${accUp.stdout.split('\n').find((l) => l.includes('sessions')) ?? accUp.stdout.slice(-300)}; differ: ${accDiffer.join(', ')})`)
  const back = checkOf()
  ok(back.ok, `putting everything back makes check green (${brief(back)})`)

  // Organizations: roles work there; accounts are refused clearly.
  ok(createSync(['org', '--tenants'], { cwd: base, encoding: 'utf8' }).status === 0, 'create a tenant app for roles')
  const ocli = (...args) => spawnSync('node', [CLI, ...args], { cwd: join(base, 'org'), encoding: 'utf8' })
  const orgAdds = [ocli('add', 'entity', 'clients', 'name:text:required'), ocli('add', 'entity', 'jobs', 'title:text:required', 'client:ref:clients:required', 'worker:ref:users'), ocli('add', 'role', 'worker', '--sees', 'jobs', '--by', 'worker', '--can', 'jobs:write')]
  const orgAccounts = ocli('add', 'accounts', 'customer', '--record', 'clients', '--sees', 'jobs')
  const orgCheck = checkOf(ocli('check'))
  ok(orgAdds.every((r) => r.status === 0) && orgCheck.ok && orgCheck.probe.roles?.includes('worker') && orgCheck.probe.orgSeeded?.includes('jobs'), `a role in an app with organizations passes check (${brief(orgCheck)})`)
  ok(orgAccounts.status !== 0 && orgAccounts.stderr.includes('does not support apps with organizations') && !existsSync(join(base, 'org', 'app', 'api', 'customer.ts')), `add accounts refuses an app with organizations clearly and writes nothing (${orgAccounts.stderr.trim()})`)
}

// ---- file fields: upload and download with the row's access, the probe as manager B and as a visitor, leaks broken on purpose ----
async function filesSection() {
  const fapp = join(work, 'files')
  const fcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: fapp, encoding: 'utf8' })
  const shell = (line) => spawnSync('sh', ['-c', `node "${CLI}" ${line}`], { cwd: fapp, encoding: 'utf8' })
  const file = (rel) => join(fapp, rel)
  const check = () => JSON.parse(fcli('check').stdout)
  ok(createSync(['files'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for files')
  const help = spawnSync('node', [CLI, 'help', 'files'], { encoding: 'utf8' })
  const agents = readFileSync(file('AGENTS.md'), 'utf8')
  ok(help.status === 0 && help.stdout.includes('contract:file:types=pdf') && help.stdout.includes('crmrails:files:') && pointsTo(agents, 'files|jobs') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help files prints the recipe; AGENTS.md has one line for files and jobs (${Buffer.byteLength(agents)} bytes)`)

  // Typed unquoted, as an agent does.
  const made = [
    shell('add entity clients name:text:required email:email'),
    shell('add entity matters title:text:required client:ref:clients:required contract:file:types=pdf photos:file:many:types=images:max=1mb'),
    shell('add entity docs title:text:required scan:file --shared'),
  ]
  ok(made.every((r) => r.status === 0), `add entity with file fields (${made.map((r) => r.stderr.trim()).join(' ')})`)
  const out = made[1].stdout
  ok(
    out.includes('contract: GET POST DELETE /api/matters/:id/contract [pdf ≤ 10 MB]') && out.includes('photos (many, up to 20): GET DELETE /api/matters/:id/photos/:n') && out.includes('[jpg png webp gif ≤ 1 MB]') && !/json .*contract/.test(out) && out.trim().split('\n').length <= 11,
    `add entity prints the file routes, types and sizes; files are not in the JSON body (${out.trim()})`,
  )
  const refused = [
    shell('add entity leases note:text deed:file:required'),
    shell('add entity leases note:text deed:file:types=exe'),
    shell('add entity leases note:text deed:file:max=1gb'),
    shell('add entity leases note:text deed:file --ledger'),
  ]
  ok(refused.every((r) => r.status !== 0) && refused[0].stderr.includes('cannot be required') && refused[1].stderr.includes('images') && refused[2].stderr.includes('100mb') && refused[3].stderr.includes('ledger') && !existsSync(file('app/db/leases.ts')), `a required file, an unknown type, a size over 100mb and a file on a ledger are refused (${refused.map((r) => r.stderr.trim()).join(' | ')})`)
  const mattersDb = readFileSync(file('app/db/matters.ts'), 'utf8')
  ok(mattersDb.includes('// crmrails:files: matters.contract, matters.photos[]') && mattersDb.includes(".$type<Stored[]>()") && readFileSync(file('app/ui/pages/MatterCard.tsx'), 'utf8').includes('<FileField') && readFileSync(file('app/ui/pages/Matters.tsx'), 'utf8').includes('<FileLink'), 'the table marks its file columns for the probe; the list and record pages show the files')

  const green = check()
  ok(green.ok && ['matters.contract', 'matters.photos', 'docs.scan'].every((x) => green.probe.uploads?.includes(x)) && green.tests.failed === 0, `check is green and plants a file in every file column (${JSON.stringify({ errors: green.errors, uploads: green.probe.uploads })})`)

  // Broken on purpose: a download route without the owner filter, then a list of files without it.
  const api = file('app/api/matters.ts')
  const original = edit(api, 'const [row] = await db.select({ files: matters.contract }).from(matters).where(visibleRow(user, id))', 'const [row] = await db.select({ files: matters.contract }).from(matters).where(eq(matters.id, id))')
  const leak = check()
  ok(leak.errors.some((e) => e.check === 'files' && e.file === 'app/api/matters.ts' && e.message === "GET /matters/:id/contract sent a file of manager A's row (matters.contract) to another manager" && e.fix.includes('matters.ownerId')) && leak.errors.some((e) => e.check === 'tests' && e.file === 'app/test/matters.test.ts'), `a download of manager A's file by manager B fails the probe and the generated test (${JSON.stringify(leak.errors.map((e) => e.check + ' ' + e.message))})`)
  writeFileSync(api, original)
  edit(api, 'const [row] = await db.select({ files: matters.photos }).from(matters).where(visibleRow(user, id))', 'const [row] = await db.select({ files: matters.photos }).from(matters).where(eq(matters.id, id))')
  const manyLeak = check()
  ok(manyLeak.errors.some((e) => e.check === 'files' && e.message.includes('GET /matters/:id/photos/:n') && e.message.includes('matters.photos')), `a leaky route of a many-file field (/:id/photos/:n) is probed with file 0 (${JSON.stringify(manyLeak.errors.map((e) => e.message))})`)
  writeFileSync(api, original)

  // Broken on purpose: a public route that hands a staff-only file to visitors.
  const indexPath = file('app/api/index.ts')
  const indexOriginal = readFileSync(indexPath, 'utf8')
  writeFileSync(
    file('app/api/scan-link.ts'),
    "// crmrails:public\nimport { Hono } from 'hono'\nimport { eq } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { docs } from '../db/schema'\nimport { rateLimit } from './_guard'\nimport { sendStored } from './_files'\nimport { notFound } from './_owned'\n\nexport const scanLinkRoutes = new Hono().get('/:id', rateLimit({ max: 30, windowSec: 60 }), async (c) => {\n  const [row] = await db.select({ scan: docs.scan }).from(docs).where(eq(docs.id, Number(c.req.param('id'))))\n  if (!row?.scan) notFound('file')\n  return sendStored(c, row.scan.path, { name: row.scan.name, mime: row.scan.mime })\n})\n",
  )
  writeFileSync(indexPath, indexOriginal.replace('// crmrails:imports', "import { scanLinkRoutes } from './scan-link'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/scan-link', scanLinkRoutes)\n  // crmrails:routes"))
  const visitor = check()
  ok(visitor.errors.length === 1 && visitor.errors[0].check === 'files' && visitor.errors[0].file === 'app/api/scan-link.ts' && visitor.errors[0].line === 10 && visitor.errors[0].message.includes('to a visitor') && visitor.errors[0].fix.includes('public-read: docs'), `a public route that sends a staff-only file is the one error (${JSON.stringify(visitor.errors)})`)
  rmSync(file('app/api/scan-link.ts'))
  writeFileSync(indexPath, indexOriginal)
  ok(check().ok, 'putting the filters back makes check green')

  // Over HTTP: manager A uploads, B and a visitor are refused, the type comes from the bytes, the file goes with the row.
  const uploads = file('uploads-smoke')
  const FPORT = await freePort()
  await startServer({ UPLOADS_DIR: uploads }, { cwd: fapp, port: FPORT })
  try {
    const boss = session(FPORT)
    const a = session(FPORT)
    const b = session(FPORT)
    const visitor = session(FPORT)
    await boss('POST', '/auth/setup', { email: 'boss@files.test', password: 'secret123', name: 'Boss' })
    for (const [who, n] of [[a, 'a'], [b, 'b']]) {
      await addPerson(boss, { email: `${n}@files.test`, name: n, port: FPORT })
      await who('POST', '/auth/login', { email: `${n}@files.test`, password: 'secret123' })
    }
    const form = (parts, name) => {
      const f = new FormData()
      f.append('file', new Blob(parts), name)
      return f
    }
    const client = (await a('POST', '/clients', { name: 'Olga' })).body
    const matter = (await a('POST', '/matters', { title: 'Lease dispute', clientId: client.id })).body
    const pdf = await a('POST', `/matters/${matter.id}/contract`, form(['%PDF-1.4 the signed lease'], 'lease.pdf'))
    const got = await a('GET', `/matters/${matter.id}/contract`)
    ok(pdf.status === 200 && pdf.body.mime === 'application/pdf' && got.status === 200 && got.body.includes('the signed lease') && got.headers.get('content-disposition').startsWith('attachment') && got.headers.get('x-content-type-options') === 'nosniff', `manager A uploads a PDF and downloads it as an attachment (${JSON.stringify(pdf.body)})`)
    ok((await b('GET', `/matters/${matter.id}/contract`)).status === 404 && (await b('POST', `/matters/${matter.id}/contract`, form(['%PDF-1.4 x'], 'x.pdf'))).status === 404 && (await visitor('GET', `/matters/${matter.id}/contract`)).status === 401, 'manager B gets 404 on the file and on an upload; a visitor 401')
    const fake = await a('POST', `/matters/${matter.id}/contract`, form(['MZ this is a program'], 'lease.pdf'))
    const big = await a('POST', `/matters/${matter.id}/photos`, form([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), new Uint8Array(1024 * 1024)], 'big.png'))
    const none = await a('POST', `/matters/${matter.id}/contract`, { file: 'not a file' })
    ok(fake.status === 415 && big.status === 413 && none.status === 400, `a program named .pdf gets 415, a photo over 1 MB 413, JSON instead of a file 400 (${fake.status} ${big.status} ${none.status})`)
    const png = await a('POST', `/matters/${matter.id}/photos`, form([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'pixels'], 'room.png'))
    const shown = await a('GET', `/matters/${matter.id}/photos/0`)
    const listed = (await a('GET', '/matters')).body.rows[0]
    ok(png.status === 200 && shown.headers.get('content-type') === 'image/png' && shown.headers.get('content-disposition').startsWith('inline') && listed.photos.length === 1 && listed.contract.name === 'lease.pdf', `an image is sent inline; the list carries the file names (${JSON.stringify(listed)})`)
    const replaced = await a('POST', `/matters/${matter.id}/contract`, form(['%PDF-1.4 the amended lease'], 'lease-2.pdf'))
    ok(replaced.status === 200 && !existsSync(join(uploads, pdf.body.path)) && existsSync(join(uploads, replaced.body.path)), 'a new contract replaces the old one, and the old file leaves the disk')
    ok((await a('DELETE', `/matters/${matter.id}`)).status === 200 && !existsSync(join(uploads, replaced.body.path)) && !existsSync(join(uploads, png.body.path)), 'deleting the matter deletes its files')
    const doc = (await a('POST', '/docs', { title: 'Price list' })).body
    await a('POST', `/docs/${doc.id}/scan`, form(['%PDF-1.4 prices'], 'prices.pdf'))
    ok((await b('GET', `/docs/${doc.id}/scan`)).status === 200 && (await b('DELETE', `/docs/${doc.id}/scan`)).status === 403 && (await visitor('GET', `/docs/${doc.id}/scan`)).status === 401, 'a shared row: manager B downloads its file but cannot remove it; a visitor gets 401')
  } finally {
    await stopServer()
  }
  const tried = fcli('try')
  ok(tried.status === 0 && /^✓ matters: .*files \(contract, photos\): A uploads and downloads, B gets 404/m.test(tried.stdout) && tried.stdout.trim().endsWith('all passed'), `try uploads and downloads files as A, B and a visitor (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}

// ---- reminders and jobs: once per row and date across runs and a restart, a job on schedule with a clock of its own, the wiring guard ----
async function jobsSection() {
  const japp = join(work, 'jobs')
  const jcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: japp, encoding: 'utf8' })
  const shell = (line) => spawnSync('sh', ['-c', `node "${CLI}" ${line}`], { cwd: japp, encoding: 'utf8' })
  const file = (rel) => join(japp, rel)
  const check = () => JSON.parse(jcli('check').stdout)
  ok(createSync(['jobs'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for reminders and jobs')
  const help = spawnSync('node', [CLI, 'help', 'jobs'], { encoding: 'utf8' })
  ok(help.status === 0 && help.stdout.includes('add reminder matters.deadline --before 2d') && help.stdout.includes('systemd'), 'crmrails help jobs prints the recipe and where the scheduler runs on a server')
  const made = [
    shell('add entity clients name:text:required email:email'),
    shell('add entity matters title:text:required client:ref:clients:required hearingAt:datetime deadline:date stage:status:open,closed'),
  ]
  ok(made.every((r) => r.status === 0), `entities for reminders (${made.map((r) => r.stderr.trim()).join(' ')})`)
  const first = shell('add reminder matters.hearingAt --before 1d --to owner')
  ok(first.status === 0 && first.stdout.includes('once per row and hearingAt, also across restarts') && first.stdout.includes('app/jobs/_scheduler.ts') && first.stdout.includes('migration: created') && readFileSync(file('server.ts'), 'utf8').includes('\nstartScheduler()\n') && readFileSync(file('.env.example'), 'utf8').includes('SCHEDULER=off'), `the first reminder brings the scheduler, its tables and the start line in server.ts (${(first.stdout + first.stderr).trim()})`)
  const more = [
    shell('add reminder matters.deadline --before 2d --to client --when stage=open'),
    shell('add job monthlyRent --every 1mo --day 1 --at 09:00'),
    shell('add job sweep --every 15m'),
  ]
  ok(more.every((r) => r.status === 0) && more[0].stdout.includes("to its client's email, only when stage=open") && more[1].stdout.includes('every month on day 1 at 09:00'), `a reminder to a linked client while open, a monthly and a 15-minute job (${more.map((r) => (r.stderr || r.stdout).trim().split('\n')[0]).join(' | ')})`)
  const refused = [
    shell('add reminder matters.title --before 1d --to owner'),
    shell('add reminder matters.deadline --before 1d --to title'),
    shell('add reminder matters.deadline --before 1d --to owner --when stage=gone'),
    shell('add reminder matters.hearingAt --before 1d --to owner --at 08:00 --name other'),
    shell('add job twice --every 2d'),
    shell('add job late --every 1mo --day 31'),
    shell('add job monthlyRent --every 1h'),
  ]
  ok(refused.every((r) => r.status !== 0) && refused[0].stderr.includes('date or datetime') && refused[1].stderr.includes('holds no address') && refused[2].stderr.includes('open, closed') && refused[3].stderr.includes('--at is for a date field') && refused[4].stderr.includes('only as 1') && refused[5].stderr.includes('1 … 28') && refused[6].stderr.includes('already exist'), `wrong fields, recipients, values and schedules are refused (${refused.map((r) => r.stderr.trim().split('\n')[0]).join(' | ')})`)

  const green = check()
  ok(green.ok && green.tests.failed === 0 && green.tests.passed >= 10, `check is green with the reminder and job tests (${JSON.stringify({ errors: green.errors, tests: green.tests })})`)

  // Broken on purpose: the claim is skipped (a second run sends again), and a job runs before it was added.
  const scheduler = file('app/jobs/_scheduler.ts')
  const schedulerOriginal = edit(scheduler, '        if (!claimed) return\n', '        if (!claimed) {\n          await notify(mail.to, { kind: "reminder", ...mail })\n          return\n        }\n')
  const twice = check()
  ok(twice.errors.some((e) => e.check === 'tests' && e.file === 'app/test/mattersHearingAt1d.test.ts' && e.message.includes('goes out once')), `a reminder sent on every run fails its generated test (${JSON.stringify(twice.errors.map((e) => e.file + ' ' + e.message.slice(0, 80)))})`)
  writeFileSync(scheduler, schedulerOriginal)
  edit(scheduler, '    if (slot < job.startsAt) continue\n', '')
  const early = check()
  ok(early.errors.some((e) => e.check === 'tests' && e.file === 'app/test/monthlyRent.test.ts'), `a job that runs before it was added fails its generated test (${JSON.stringify(early.errors.map((e) => e.file + ' ' + e.message.slice(0, 80)))})`)
  writeFileSync(scheduler, schedulerOriginal)

  // Broken on purpose: a job file nobody lists, and a server that never starts the scheduler.
  writeFileSync(file('app/jobs/stray.ts'), "import type { Job } from './_scheduler'\n\nexport const stray: Job = { name: 'stray', every: '1h', startsAt: new Date(0), run() {} }\n")
  const stray = check()
  ok(stray.errors.length === 1 && stray.errors[0].check === 'jobs' && stray.errors[0].file === 'app/jobs/stray.ts' && stray.errors[0].fix.includes('app/jobs/index.ts'), `a job file that is not listed in app/jobs/index.ts fails the check (${JSON.stringify(stray.errors)})`)
  rmSync(file('app/jobs/stray.ts'))
  const serverOriginal = edit(file('server.ts'), '\nstartScheduler()\n', '\n')
  const silent = check()
  ok(silent.errors.some((e) => e.check === 'jobs' && e.file === 'server.ts'), `a server.ts that does not start the scheduler fails the check (${JSON.stringify(silent.errors)})`)
  writeFileSync(file('server.ts'), serverOriginal)
  ok(check().ok, 'putting them back makes check green')

  // The real server: a hearing in two hours. Nothing is due at the first start (no row yet); the second start sends the
  // reminder; a third start (a restart) sends nothing more.
  const JPORT = await freePort()
  const reminders = () => sqlite(file('data.db'), "(db) => db.query(\"SELECT count(*) AS n FROM mail_outbox WHERE subject LIKE 'Reminder: Lease dispute%'\").get().n")
  const env = { APP_TZ: 'Europe/Moscow', MAIL_PROVIDER: '' }
  await startServer(env, { cwd: japp, port: JPORT })
  try {
    const boss = session(JPORT)
    await boss('POST', '/auth/setup', { email: 'boss@jobs.test', password: 'secret123', name: 'Boss' })
    const client = (await boss('POST', '/clients', { name: 'Olga', email: 'olga@jobs.test' })).body
    const matter = await boss('POST', '/matters', { title: 'Lease dispute', clientId: client.id, hearingAt: new Date(Date.now() + 2 * 3600_000).toISOString() })
    ok(matter.status === 200, 'a matter with a hearing in two hours')
  } finally {
    await stopServer()
  }
  const sentAfter = async () => {
    await startServer(env, { cwd: japp, port: JPORT })
    try {
      for (let i = 0; i < 30 && reminders() === 0; i++) await new Promise((r) => setTimeout(r, 100))
      await new Promise((r) => setTimeout(r, 500))
    } finally {
      await stopServer()
    }
    return reminders()
  }
  const once = await sentAfter()
  const again = await sentAfter()
  const claims = sqlite(file('data.db'), "(db) => db.query('SELECT count(*) AS n FROM reminders_sent').get().n")
  ok(once === 1 && again === 1 && claims === 1, `the scheduler in the app sends the reminder once, and not again after a restart (${JSON.stringify({ once, again, claims })})`)

  const tried = jcli('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed'), `try passes with the scheduler off under NODE_ENV=test (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}

// ---- files, roles, accounts and reminders together: a file goes exactly where its row goes; a reminder to "owner" reaches
// the owner of a row on a table a role sees by assignee, also when an account added the row ----
async function combinedSection() {
  const base = join(work, 'combined')
  mkdirSync(base, { recursive: true })
  const capp = join(base, 'app')
  const ccli = (...args) => spawnSync('node', [CLI, ...args], { cwd: capp, encoding: 'utf8' })
  const checkOf = (r = ccli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`))
  const broken = (rel, from, to, run = checkOf) => {
    const path = join(capp, rel)
    const original = edit(path, from, to)
    try {
      return run()
    } finally {
      writeFileSync(path, original)
    }
  }

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for files, roles, accounts and reminders together')
  const agents = readFileSync(join(capp, 'AGENTS.md'), 'utf8')
  const helpFiles = ccli('help', 'files')
  ok(helpFiles.stdout.includes('add role') && helpFiles.stdout.includes('add accounts') && ['totals', 'roles', 'accounts', 'files|jobs'].every((s) => pointsTo(agents, s)) && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help files says how files follow roles and accounts; AGENTS.md points to totals, roles, accounts, files and jobs in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`)
  const made = [
    ccli('add', 'entity', 'flats', 'number:text:required'),
    ccli('add', 'entity', 'requests', 'title:text:required', 'flat:ref:flats:required', 'assignee:ref:users', 'dueOn:date', 'contract:file:types=pdf', 'photos:file:many:types=images', 'status:status:new,done'),
    ccli('add', 'role', 'technician', '--sees', 'requests', '--by', 'assignee', '--can', 'requests:write', '--can', 'flats:read:all'),
    ccli('add', 'accounts', 'resident', '--record', 'flats', '--sees', 'requests', '--create', 'requests'),
    ccli('add', 'reminder', 'requests.dueOn', '--before', '1d', '--to', 'owner'),
    ccli('add', 'reminder', 'requests.dueOn', '--before', '2d', '--to', 'assignee', '--name', 'assigneeReminder'),
  ]
  ok(made.every((r) => r.status === 0), `a table with file fields, seen by a role through assignee and by resident accounts, with reminders to its owner and assignee (${made.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const residentApi = readFileSync(join(capp, 'app', 'api', 'resident.ts'), 'utf8')
  const cabinet = readFileSync(join(capp, 'app', 'ui', 'pages', 'ResidentRequests.tsx'), 'utf8')
  ok(
    residentApi.includes(".get('/requests/:id/contract'") && residentApi.includes(".get('/requests/:id/photos/:n'") && residentApi.includes("mine(c.get('account'), requests.flatId)") && !/\.post\('\/requests\/:id\//.test(residentApi) && !/contract: z\./.test(residentApi) && cabinet.includes('<FileField') && cabinet.includes('/api/resident/requests/') && readFileSync(join(capp, 'app', 'api', 'requests.ts'), 'utf8').includes("requireUser, allow('requests')"),
    'residents download the files of their own requests through their own routes (no upload); the staff file routes sit behind allow()',
  )

  const green = checkOf()
  ok(green.ok && ['requests.contract', 'requests.photos'].every((x) => green.probe.uploads?.includes(x)) && green.probe.roles?.includes('technician') && green.probe.accounts?.includes('resident') && green.tests.failed === 0, `check is green: files planted, routes called as the technician and as two residents; the generated tests pass (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)
  const tried = ccli('try')
  ok(
    tried.status === 0 && /^✓ role technician: .*downloads files of requests only where it sees the row/m.test(tried.stdout) && /^✓ resident accounts: .*downloads files of its own rows only \(requests\.contract, requests\.photos\)/m.test(tried.stdout) && tried.stdout.trim().endsWith('all passed'),
    `try downloads files as the technician and as two residents (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓') || /role|accounts/.test(l)).join(' | ')})`,
  )

  // Over HTTP: the technician and the residents get a file exactly when they get its row; reminders reach owner and assignee.
  const CPORT = await freePort()
  const env = { MAIL_PROVIDER: '' }
  const today = new Date().toISOString().slice(0, 10)
  const ids = {}
  await startServer(env, { cwd: capp, port: CPORT })
  try {
    const admin = session(CPORT)
    const m = session(CPORT)
    const tech = session(CPORT)
    const r1 = session(CPORT)
    const r2 = session(CPORT)
    await admin('POST', '/auth/setup', { email: 'boss@mix.test', password: 'secret123', name: 'Boss' })
    for (const [who, email, roleName] of [
      [m, 'max@mix.test', 'manager'],
      [tech, 'tom@mix.test', 'technician'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], role: roleName, port: CPORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const techId = (await tech('GET', '/auth/me')).body.user.id
    const flat1 = (await m('POST', '/flats', { number: '12' })).body
    const flat2 = (await m('POST', '/flats', { number: '14' })).body
    const assigned = (await m('POST', '/requests', { title: 'Boiler', flatId: flat1.id, assigneeId: techId, dueOn: today })).body
    const other = (await m('POST', '/requests', { title: 'Door', flatId: flat2.id })).body
    const form = (text, name) => {
      const f = new FormData()
      f.append('file', new Blob([text]), name)
      return f
    }
    const up1 = await m('POST', `/requests/${assigned.id}/contract`, form('%PDF-1.4 boiler contract', 'boiler.pdf'))
    const up2 = await m('POST', `/requests/${other.id}/contract`, form('%PDF-1.4 door contract', 'door.pdf'))
    ok(up1.status === 200 && up2.status === 200, 'the manager uploads a contract to two requests')
    const techOwn = await tech('GET', `/requests/${assigned.id}/contract`)
    ok(techOwn.status === 200 && techOwn.body.includes('boiler contract') && (await tech('GET', `/requests/${other.id}/contract`)).status === 404 && (await tech('GET', `/requests/${other.id}`)).status === 404, 'the technician downloads the contract of the request assigned to them, and gets 404 on the other one, as on the request itself')
    const join = async (who, flatId, email) => {
      const sent = await m('POST', '/resident-access', { flatId, email, name: email.split('@')[0] })
      return who('POST', '/resident-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })
    }
    await join(r1, flat1.id, 'ann@flat.test')
    await join(r2, flat2.id, 'bob@flat.test')
    const own = await r1('GET', `/resident/requests/${assigned.id}/contract`)
    ok(own.status === 200 && own.body.includes('boiler contract') && (await r1('GET', `/resident/requests/${other.id}/contract`)).status === 404 && (await r2('GET', `/resident/requests/${assigned.id}/contract`)).status === 404 && (await r2('GET', `/resident/requests/${other.id}/contract`)).status === 200, 'each resident downloads the contract of a request of their own flat and gets 404 on the other flat')
    ok((await r1('GET', `/requests/${assigned.id}/contract`)).status === 401 && [403, 404].includes((await r1('POST', `/resident/requests/${assigned.id}/contract`, form('%PDF-1.4 x', 'x.pdf'))).status), 'a resident never opens the staff file route and cannot upload')
    const filed = await r1('POST', '/resident/requests', { title: 'Leak', dueOn: today })
    ok(filed.status === 200, `a resident files a request due today (${JSON.stringify(filed.body)})`)
    ids.filed = filed.body.id
  } finally {
    await stopServer()
  }
  // The scheduler runs at start: "owner" is the manager who owns flat 12 (also for the request the resident filed), the assignee is the technician.
  const mails = () => sqlite(join(capp, 'data.db'), "(db) => db.query(\"SELECT \\\"to\\\" AS t, subject AS s FROM mail_outbox WHERE subject LIKE 'Reminder:%'\").all()")
  await startServer(env, { cwd: capp, port: CPORT })
  try {
    for (let i = 0; i < 50 && mails().length < 3; i++) await new Promise((r) => setTimeout(r, 100))
  } finally {
    await stopServer()
  }
  const sent = mails()
  ok(sent.filter((x) => x.t === 'max@mix.test').length === 2 && sent.some((x) => x.t === 'max@mix.test' && x.s.includes('Leak')) && sent.filter((x) => x.t === 'tom@mix.test').length === 1, `reminders to "owner" reach the manager for both requests of flat 12 (one filed by a resident), the one to the assignee reaches the technician (${JSON.stringify(sent)})`)

  // Broken on purpose: a file route that forgets whose row it is, for an account and for a role.
  const accountLeak = broken('app/api/resident.ts', "const [row] = await db.select({ files: requests.contract }).from(requests).where(and(eq(requests.id, Number(c.req.param('id'))), mine(c.get('account'), requests.flatId)))", "const [row] = await db.select({ files: requests.contract }).from(requests).where(eq(requests.id, Number(c.req.param('id'))))")
  ok(accountLeak.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/resident.ts' && e.message.includes('GET /resident/requests/:id/contract sent a file of a row of another resident')) && accountLeak.errors.some((e) => e.check === 'tests' && e.file === 'app/test/resident-accounts.test.ts'), `a resident file route without mine() fails the probe and the generated test (${brief(accountLeak)})`)
  const accountLeakTry = broken('app/api/resident.ts', "const [row] = await db.select({ files: requests.photos }).from(requests).where(and(eq(requests.id, Number(c.req.param('id'))), mine(c.get('account'), requests.flatId)))", "const [row] = await db.select({ files: requests.photos }).from(requests).where(eq(requests.id, Number(c.req.param('id'))))", () => ccli('try'))
  ok(accountLeakTry.status === 1 && accountLeakTry.stdout.includes('✗ resident accounts:') && accountLeakTry.stdout.includes("sent the file of another resident's row"), `try fails on a resident photo route without mine() (${accountLeakTry.stdout.split('\n').filter((l) => l.startsWith('✗') || l.startsWith('    ')).join(' | ')})`)
  const roleLeak = broken('app/api/requests.ts', 'const [row] = await db.select({ files: requests.contract }).from(requests).where(visibleRow(user, id))', 'const [row] = await db.select({ files: requests.contract }).from(requests).where(eq(requests.id, id))')
  ok(roleLeak.errors.some((e) => (e.check === 'rights' && e.message.includes('to the technician role')) || e.check === 'files') && roleLeak.errors.some((e) => e.file === 'app/api/requests.ts' && e.message.includes('GET /requests/:id/contract')), `a staff file route without visibleTo is flagged (once per route: manager B and the technician alike) (${brief(roleLeak)})`)
  ok(checkOf().ok, 'putting the routes back makes check green')
}

/** The files of a zip whose entries are stored (as _export.ts writes .xlsx), each checked against its CRC-32. */
function unzipStored(buf) {
  const files = {}
  let at = 0
  while (buf.readUInt32LE(at) === 0x04034b50) {
    const method = buf.readUInt16LE(at + 8)
    const crc = buf.readUInt32LE(at + 14)
    const size = buf.readUInt32LE(at + 18)
    const nameLen = buf.readUInt16LE(at + 26)
    const extra = buf.readUInt16LE(at + 28)
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString('utf8')
    const data = buf.subarray(at + 30 + nameLen + extra, at + 30 + nameLen + extra + size)
    if (method !== 0 || crc32(data) !== crc) throw new Error(`zip entry ${name}: method ${method}, crc ${crc32(data) === crc ? 'ok' : 'wrong'}`)
    files[name] = data.toString('utf8')
    at += 30 + nameLen + extra + size
  }
  return files
}

// ---- add report, list export, add print: numbers per owner, a leaking report caught, files that follow filters and access ----
async function reportsSection() {
  const rapp = join(work, 'reports')
  const rcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: rapp, encoding: 'utf8' })
  const file = (rel) => join(rapp, rel)
  const checkOf = (r = rcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`))
  ok(createSync(['reports'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for reports')
  const help = rcli('help', 'reports')
  const agents = readFileSync(file('AGENTS.md'), 'utf8')
  ok(help.status === 0 && ['add report sales', '// crmrails:report', 'format=csv|xlsx', 'add print invoices', 'Save as PDF'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'reports') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help reports prints the recipe; AGENTS.md has one line pointing to it (${Buffer.byteLength(agents)} bytes)`)

  const made = [
    rcli('add', 'entity', 'clients', 'name:text:required'),
    rcli('add', 'entity', 'deals', 'title:text:required', 'amount:money', 'stage:status:new,won,lost', 'closedOn:date', 'client:ref:clients:required'),
    rcli('add', 'entity', 'lines', 'label:text:required', 'qty:int', 'amount:money:required', '--parent', 'deals'),
  ]
  const sales = rcli('add', 'report', 'sales', '--from', 'deals', '--group', 'closedOn:month', '--sum', 'amount', '--where', 'stage=won')
  const more = [rcli('add', 'report', 'pipeline', '--from', 'deals', '--group', 'stage', '--count'), rcli('add', 'report', 'byClient', '--from', 'deals', '--group', 'client', '--sum', 'amount', '--chart', 'bar')]
  const print = rcli('add', 'print', 'deals', '--template', 'invoice', '--lines', 'lines')
  ok(made.every((r) => r.status === 0) && more.every((r) => r.status === 0), `entities and two more reports (${[...made, ...more].map((r) => r.stderr.trim()).join(' ')})`)
  ok(
    sales.status === 0 && ['GET /api/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD', 'owner filter', '/#/reports/sales', 'app/test/sales-report.test.ts'].every((x) => sales.stdout.includes(x)) && sales.stdout.trim().split('\n').length <= 8,
    `add report prints the route, the access rule, the page and the test (${(sales.stdout + sales.stderr).trim()})`,
  )
  ok(print.status === 0 && ['GET /api/print/deals/invoice/:id', 'ISSUER', 'app/ui/pages/DealCard.tsx'].every((x) => print.stdout.includes(x)) && readFileSync(file('app/ui/pages/DealCard.tsx'), 'utf8').includes('/api/print/deals/invoice/'), `add print writes the route and a Print button on the record page (${(print.stdout + print.stderr).trim()})`)
  const salesApi = readFileSync(file('app/api/salesReport.ts'), 'utf8')
  ok(salesApi.startsWith('// crmrails:report\n') && salesApi.includes('visibleTo(user, deals.ownerId)') && salesApi.includes("periodOf(deals.closedOn, 'month')") && readFileSync(file('app/ui/pages/SalesReport.tsx'), 'utf8').includes('<Chart'), 'the report file is marked for the check, keeps the owner filter, groups by month; its page draws a Chart')
  const refusals = [
    [rcli('add', 'report', 'x', '--from', 'nope', '--group', 'stage', '--count'), 'was not made by crmrails add entity'],
    [rcli('add', 'report', 'x', '--from', 'deals', '--group', 'amount', '--count'), 'money amounts are summed'],
    [rcli('add', 'report', 'x', '--from', 'deals', '--group', 'stage', '--sum', 'title'), 'only int and money fields add up'],
    [rcli('add', 'report', 'x', '--from', 'deals', '--group', 'stage:month', '--count'), 'not a date'],
    [rcli('add', 'report', 'x', '--from', 'deals', '--group', 'stage', '--count', '--sum', 'amount'), 'pick one'],
    [rcli('add', 'report', 'sales', '--from', 'deals', '--group', 'stage', '--count'), 'already exists'],
    [rcli('add', 'print', 'deals', '--template', 'invoice'), 'already exists'],
  ]
  ok(refusals.every(([r, msg]) => r.status === 1 && r.stderr.includes(msg)), `add report and add print refuse what they cannot make (${refusals.map(([r]) => r.stderr.trim()).join(' | ')})`)

  const green = checkOf()
  ok(green.ok && green.tests.failed === 0 && ['/reports/sales', '/reports/pipeline', '/reports/byClient'].every((r) => green.probe.reports?.includes(r)), `check is green; the probe compares the three reports for manager B (${JSON.stringify({ errors: green.errors, tests: green.tests, reports: green.probe.reports })})`)
  const tried = rcli('try')
  ok(tried.status === 0 && ['✓ exports: ', '✓ report sales: ', '✓ report pipeline: ', '✓ print deals.invoice: '].every((x) => tried.stdout.includes(x)) && tried.stdout.trim().endsWith('all passed'), `try calls the exports, the reports and the print form (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓ ') || /export|report|print/.test(l)).join(' | ')})`)

  // Over HTTP: two managers and the admin.
  const RPORT = await freePort()
  await startServer({}, { cwd: rapp, port: RPORT })
  try {
    const boss = session(RPORT)
    const m1 = session(RPORT)
    const m2 = session(RPORT)
    await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    for (const n of ['m1', 'm2']) await addPerson(boss, { email: `${n}@example.com`, name: n, port: RPORT })
    await m1('POST', '/auth/login', { email: 'm1@example.com', password: 'secret123' })
    await m2('POST', '/auth/login', { email: 'm2@example.com', password: 'secret123' })
    const acme = (await m1('POST', '/clients', { name: 'Acme' })).body
    const zeta = (await m2('POST', '/clients', { name: 'Zeta' })).body
    const deal = async (who, client, title, amountCents, closedOn, stage) => {
      const d = (await who('POST', '/deals', { title, amountCents, closedOn, clientId: client.id })).body
      if (stage !== 'new') await who('PATCH', `/deals/${d.id}`, { stage })
      return d
    }
    const first = await deal(m1, acme, 'Roof repair', 100000, '2026-03-05', 'won')
    await deal(m1, acme, 'Gutter, small', 50000, '2026-03-20', 'won')
    await deal(m1, acme, 'Paint', 30000, '2026-04-02', 'won')
    await deal(m1, acme, 'Lost bid', 999900, '2026-03-07', 'lost')
    await deal(m2, zeta, 'Zeta secret deal', 200000, '2026-03-10', 'won')
    const year = '?from=2026-01-01&to=2026-12-31'
    const s1 = (await m1('GET', `/reports/sales${year}`)).body
    const s2 = (await m2('GET', `/reports/sales${year}`)).body
    const sb = (await boss('GET', `/reports/sales${year}`)).body
    const month = (b, key) => b.rows?.find((r) => r.key === key)?.value
    ok(s1.total === 180000 && month(s1, '2026-03') === 150000 && month(s1, '2026-04') === 30000 && month(s1, '2026-07') === 0 && s1.rows.length === 12 && s2.total === 200000 && sb.total === 380000, `sales by month: each manager's own won deals, every month of the year, the admin's all (${JSON.stringify({ m1: s1, m2: s2.total, boss: sb.total })})`)
    ok((await m1('GET', '/reports/sales?from=2026-03-01&to=2026-03-31')).body.total === 150000 && (await m1('GET', '/reports/sales?from=2026-13-01')).status === 400 && (await session(RPORT)('GET', '/reports/sales')).status === 401, 'the period narrows the sum; a bad day is 400; signed-out 401')
    const pipe = (await m1('GET', '/reports/pipeline')).body
    const byClient = (await boss('GET', '/reports/byClient')).body
    ok(pipe.rows?.map((r) => `${r.key}:${r.value}`).join() === 'new:0,won:3,lost:1' && pipe.total === 4 && byClient.rows?.map((r) => r.label).join() === 'Acme,Zeta', `pipeline counts by stage in the stages' order; by client shows the clients' names (${JSON.stringify({ pipe, byClient })})`)

    // Export: the list's filters and its owner filter, as CSV and as .xlsx.
    const csvIds = async (who, query) => {
      const text = (await who('GET', `/deals/export?format=csv${query}`)).body
      return String(text).replace(/^﻿/, '').trim().split('\r\n')
    }
    const all = await csvIds(m1, '')
    const won = await csvIds(m1, '&stage=won')
    const found = await csvIds(m1, '&q=Gutter')
    ok(all[0] === 'ID,Title,Amount,Stage,Closed on,Client,Added' && all.length === 5 && !all.join().includes('Zeta') && won.length === 4 && found.length === 2 && found[1].includes('"Gutter, small",500.00,won,2026-03-20,Acme'), `the CSV holds the manager's own rows, follows the stage and search filters, quotes commas (${JSON.stringify({ all, won: won.length, found })})`)
    const xres = await fetch(`http://localhost:${RPORT}/api/deals/export?format=xlsx&stage=won`, { headers: { cookie: '' } })
    ok(xres.status === 401, 'the export answers 401 without a session')
    const login = await fetch(`http://localhost:${RPORT}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'm1@example.com', password: 'secret123' }) })
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const xlsx = await fetch(`http://localhost:${RPORT}/api/deals/export?format=xlsx&stage=won`, { headers: { cookie } })
    let sheet = ''
    let parts = []
    try {
      const zipped = unzipStored(Buffer.from(await xlsx.arrayBuffer()))
      parts = Object.keys(zipped)
      sheet = zipped['xl/worksheets/sheet1.xml'] ?? ''
    } catch (e) {
      sheet = String(e.message)
    }
    ok(
      xlsx.headers.get('content-type')?.includes('spreadsheetml') && parts.includes('xl/workbook.xml') && parts.includes('[Content_Types].xml') && (sheet.match(/<row /g) ?? []).length === 4 && sheet.includes('Roof repair') && !sheet.includes('Lost bid') && !sheet.includes('Zeta'),
      `the .xlsx is a valid stored zip with one sheet: the title row and the manager's 3 won deals (${parts.join(' ')} ${sheet.slice(0, 200)})`,
    )

    // Print form: the record, its lines and their total, for the owner and the admin only.
    await m1('POST', '/lines', { dealId: first.id, label: 'Shingles <premium>', qty: 3, amountCents: 45000 })
    await m1('POST', '/lines', { dealId: first.id, label: 'Labour', qty: 1, amountCents: 12000 })
    const page = await m1('GET', `/print/deals/invoice/${first.id}`)
    const html = String(page.body)
    ok(page.status === 200 && html.startsWith('<!doctype html>') && ['@media print', '@page { size: A4', 'Invoice No. ' + first.id, 'Roof repair', 'Acme', 'Shingles &lt;premium&gt;', '$570.00', 'Issued by', 'window.print()'].every((x) => html.includes(x)), `the invoice page shows the deal, its client, the escaped lines and their total, with print CSS (${html.slice(0, 200)})`)
    ok((await m2('GET', `/print/deals/invoice/${first.id}`)).status === 404 && (await boss('GET', `/print/deals/invoice/${first.id}`)).status === 200, "another manager gets 404 on the invoice; the admin prints it")
  } finally {
    await stopServer()
  }

  // A report that forgets the owner filter, broken on purpose: the probe catches it, and so does the generated test.
  const salesPath = file('app/api/salesReport.ts')
  const salesOriginal = edit(salesPath, '          visibleTo(user, deals.ownerId),\n', '')
  const leak = checkOf()
  ok(
    !leak.ok && leak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/salesReport.ts' && e.line > 1 && e.message.includes('report GET /reports/sales changed for manager B') && e.fix.includes('visibleTo')) && leak.errors.some((e) => e.check === 'tests' && e.file?.includes('sales-report.test.ts')),
    `a report without visibleTo is flagged by the probe and by its test (${brief(leak)})`,
  )
  writeFileSync(salesPath, salesOriginal)

  // A report written by hand, marked // crmrails:report: counted over every deal, it is caught; with visibleTo it passes.
  const indexPath = file('app/api/index.ts')
  const indexOriginal = readFileSync(indexPath, 'utf8')
  writeFileSync(indexPath, indexOriginal.replace('// crmrails:imports', "import { numbersRoutes } from './numbers'\n// crmrails:imports").replace('  // crmrails:routes', "  .route('/numbers', numbersRoutes)\n  // crmrails:routes"))
  const numbers = (filter) =>
    `// crmrails:report\nimport { Hono } from 'hono'\nimport { count } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { deals } from '../db/schema'\nimport { requireUser, type Env } from './_guard'\nimport { visibleTo } from './_owned'\n\nexport const numbersRoutes = new Hono<Env>()\n  .use('*', requireUser)\n  .get('/', async (c) => c.json({ deals: (await db.select({ n: count() }).from(deals).where(${filter}))[0]?.n ?? 0 }))\n`
  writeFileSync(file('app/api/numbers.ts'), numbers('undefined'))
  const handLeak = checkOf()
  writeFileSync(file('app/api/numbers.ts'), numbers("visibleTo(c.get('user'), deals.ownerId)"))
  const handFixed = checkOf()
  ok(
    handLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/numbers.ts' && e.message.includes('report GET /numbers changed for manager B when manager A added rows to deals')) && handFixed.ok,
    `a hand-written report marked // crmrails:report is compared too: a count of every deal is caught, the filtered one passes (${brief(handLeak)} ${brief(handFixed)})`,
  )
  rmSync(file('app/api/numbers.ts'))
  writeFileSync(indexPath, indexOriginal)

  // The export with the owner filter taken out: the probe finds another manager's row in the file.
  const dealsPath = file('app/api/deals.ts')
  const dealsOriginal = edit(dealsPath, '.where(listWhere(user, f)).orderBy(desc(deals.id)).limit(EXPORT_MAX)', '.where(undefined).orderBy(desc(deals.id)).limit(EXPORT_MAX)')
  const exportLeak = checkOf()
  ok(exportLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.message.includes('GET /deals/export returned a row owned by another manager')), `an export that skips listWhere is flagged (${brief(exportLeak)})`)
  writeFileSync(dealsPath, dealsOriginal)
  ok(checkOf().ok, 'putting everything back makes check green')

  // Organizations, in Russian: reports and print forms of a tenant app keep organizations apart and are translated.
  const tbase = join(work, 'rep-ten')
  mkdirSync(tbase, { recursive: true })
  const tapp = join(tbase, 'app')
  const tcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: tapp, encoding: 'utf8' })
  const steps = [
    createSync(['app', '--tenants', '--lang', 'ru'], { cwd: tbase, encoding: 'utf8' }),
    tcli('add', 'entity', 'tools', 'name:text:required:label=Название', 'kind:enum:hand,power:label=Вид', 'price:money:label=Цена', '--shared', '--title', 'Инструменты'),
    tcli('add', 'entity', 'orders', 'title:text:required:label=Заказ', 'amount:money:label=Сумма', '--title', 'Заказы'),
    tcli('add', 'report', 'toolKinds', '--from', 'tools', '--group', 'kind', '--sum', 'price', '--title', 'Инструменты по видам'),
    tcli('add', 'report', 'orderDays', '--from', 'orders', '--group', 'createdAt:day', '--count', '--title', 'Заказы по дням'),
    tcli('add', 'print', 'orders', '--template', 'work-order'),
  ]
  ok(steps.every((r) => r.status === 0), `a Russian tenant app with a shared and an owned report and a print form (${steps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const tGreen = checkOf(tcli('check'))
  const myWarnings = tGreen.warnings.filter((w) => w.check === 'i18n' && /Report|Print|kit\.tsx|locales/.test(w.file ?? '') && !/'(Kind|hand|power|Price|Title|Amount|Name|tool|order)'/.test(w.message))
  ok(tGreen.ok && tGreen.tests.failed === 0 && tGreen.probe.reports?.length === 2 && !myWarnings.length, `check is green; reports and print texts are translated (${JSON.stringify({ errors: tGreen.errors, reports: tGreen.probe.reports, warnings: myWarnings })})`)
  const kindsPath = join(tapp, 'app', 'api', 'toolKindsReport.ts')
  const kindsOriginal = edit(kindsPath, '          inOrg(user, tools.orgId),\n', '')
  const orgLeak = checkOf(tcli('check'))
  ok(orgLeak.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/toolKindsReport.ts' && e.message.includes('organization A added rows to tools') && e.fix.includes('inOrg')), `a shared report without inOrg is flagged for another organization (${brief(orgLeak)})`)
  writeFileSync(kindsPath, kindsOriginal)
  const tTry = tcli('try')
  ok(tTry.status === 0 && tTry.stdout.includes('✓ report toolKinds: ') && tTry.stdout.includes("✓ print orders.work-order: A's row prints as HTML for paper; B gets 404; another organization's admin 404"), `try on the tenant app (${tTry.stdout.trim().split('\n').filter((l) => !l.startsWith('✓ ') || /report|print/.test(l)).join(' | ')})`)
}

// ---- reports, exports and print forms with staff roles and accounts: a role gets them only for its tables and rows, an account never ----
async function reportsAccessSection() {
  const base = join(work, 'reports-access')
  mkdirSync(base, { recursive: true })
  const xapp = join(base, 'app')
  const xcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: xapp, encoding: 'utf8' })
  const checkOf = (r = xcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for reports with roles and accounts')
  const made = [
    xcli('add', 'entity', 'flats', 'number:text:required'),
    xcli('add', 'entity', 'requests', 'title:text:required', 'flat:ref:flats:required', 'assignee:ref:users', 'cost:money', 'status:status:new,done'),
    // A report and a print form made before the first role get allow() when it comes; the ones after get it at once.
    xcli('add', 'report', 'requestsByStatus', '--from', 'requests', '--group', 'status', '--count'),
    xcli('add', 'role', 'technician', '--sees', 'requests', '--by', 'assignee', '--can', 'requests:write', '--can', 'flats:read:all'),
    xcli('add', 'role', 'clerk', '--can', 'flats:read:all'),
    xcli('add', 'accounts', 'resident', '--record', 'flats', '--sees', 'requests', '--create', 'requests'),
    xcli('add', 'report', 'costByFlat', '--from', 'requests', '--group', 'flat', '--sum', 'cost'),
    xcli('add', 'print', 'requests', '--template', 'work-order'),
  ]
  ok(made.every((r) => r.status === 0), `reports and a print form around a role and an account kind (${made.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const apiOf = (f) => readFileSync(join(xapp, 'app', 'api', f), 'utf8')
  ok(
    ['requestsByStatusReport.ts', 'costByFlatReport.ts', 'requestsWorkOrderPrint.ts'].every((f) => apiOf(f).includes("requireUser, allow('requests')") && apiOf(f).includes("import { allow } from './_rights'")),
    'every report and print form of requests sits behind allow(\'requests\'), made before or after the first role',
  )
  const green = checkOf()
  ok(green.ok && green.probe.roles?.includes('technician') && green.probe.accounts?.includes('resident') && green.probe.reports?.length >= 2 && green.tests.failed === 0, `check is green with reports, a print form, roles and accounts (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)
  const tried = xcli('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed'), `try passes with reports, exports and print forms next to roles and accounts (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)

  const XPORT = await freePort()
  await startServer({}, { cwd: xapp, port: XPORT })
  try {
    const admin = session(XPORT)
    const m = session(XPORT)
    const tech = session(XPORT)
    const clerk = session(XPORT)
    const r1 = session(XPORT)
    await admin('POST', '/auth/setup', { email: 'boss@rep.test', password: 'secret123', name: 'Boss' })
    for (const [who, email, roleName] of [
      [m, 'max@rep.test', 'manager'],
      [tech, 'tom@rep.test', 'technician'],
      [clerk, 'cat@rep.test', 'clerk'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], role: roleName, port: XPORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const techId = (await tech('GET', '/auth/me')).body.user.id
    const flat = (await m('POST', '/flats', { number: '7' })).body
    const assigned = (await m('POST', '/requests', { title: 'Boiler', flatId: flat.id, assigneeId: techId, costCents: 1000 })).body
    const other = (await m('POST', '/requests', { title: 'Door', flatId: flat.id, costCents: 500 })).body
    const sent = await m('POST', '/resident-access', { flatId: flat.id, email: 'ann@flat.test', name: 'Ann' })
    await r1('POST', '/resident-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })

    const total = async (who, name) => (await who('GET', `/reports/${name}`)).body.total
    ok((await total(m, 'requestsByStatus')) === 2 && (await total(tech, 'requestsByStatus')) === 1 && (await total(tech, 'costByFlat')) === 1000, 'a report counts for the technician only the requests assigned to them; the manager gets all of theirs')
    const csv = await tech('GET', '/requests/export?format=csv')
    ok(csv.status === 200 && String(csv.body).includes('Boiler') && !String(csv.body).includes('Door'), `the technician's CSV export holds only the request assigned to them (${String(csv.body).slice(0, 200)})`)
    ok((await tech('GET', `/print/requests/work-order/${assigned.id}`)).status === 200 && (await tech('GET', `/print/requests/work-order/${other.id}`)).status === 404, 'the technician prints the assigned request; another one answers 404')
    const closed = await Promise.all(['/reports/requestsByStatus', '/reports/costByFlat', '/requests/export?format=xlsx', `/print/requests/work-order/${assigned.id}`].map((p) => clerk('GET', p)))
    ok(closed.every((r) => r.status === 403), `a role with no right to requests gets 403 on their reports, export and print form (${closed.map((r) => r.status).join(' ')})`)
    const outsider = await Promise.all(['/reports/requestsByStatus', '/requests/export?format=csv', `/print/requests/work-order/${assigned.id}`].map((p) => r1('GET', p)))
    ok(outsider.every((r) => r.status === 401) && (await r1('GET', '/resident/requests')).status === 200, `a resident account never gets a staff report, export or print form (${outsider.map((r) => r.status).join(' ')})`)
  } finally {
    await stopServer()
  }
}

/** The 6-digit TOTP code of a base32 secret (RFC 6238), computed here independently of the app. */
function totp(secret, step = Math.floor(Date.now() / 30_000)) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const key = []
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

async function signinSection() {
  const base = join(work, 'signin')
  mkdirSync(base, { recursive: true })
  const sapp = join(base, 'app')
  const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8' })
  const file = (rel) => join(sapp, rel)
  const checkOf = () => {
    const r = scli('check')
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message.slice(0, 140)}`))

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for the sign-in checks')
  const help = scli('help', 'signin')
  const agents = readFileSync(file('AGENTS.md'), 'utf8')
  ok(help.status === 0 && ['POST /api/auth/forgot', 'accept-invite', 'two-factor', 'APP_URL'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'signin') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help signin prints the recipe; AGENTS.md has one line pointing to it (${Buffer.byteLength(agents)} bytes)`)
  const green = checkOf()
  ok(green.ok && ['forgot', 'reset', 'invite', 'password', 'two-factor'].every((x) => green.probe.signin?.includes(x)) && green.tests.failed === 0 && green.tests.passed >= 8, `a fresh app passes check; the probe tried every sign-in flow (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)

  // ---- each rule broken on purpose: check names it (and the generated test fails too) ----
  const auth = 'app/api/auth.ts'
  const helpers = 'app/api/_signin.ts'
  const account = 'app/api/account.ts'
  const resetBody = "body(z.object({ token: linkToken, password })), async (c) => {\n    const { token, password } = c.req.valid('json')\n    const passwordHash = await hashPassword(password)\n    const used = await takeToken('reset', token)\n    if (!used) throw new HTTPException(400, { message: 'this link is invalid or expired' })\n    await db.update(users).set({ passwordHash, emailVerifiedAt: new Date() }).where(eq(users.id, used.userId))"
  const breaks = [
    ['/forgot telling which e-mails have an account', [[auth, "    return c.json({ ok: true })\n  })\n  // A new password", "    return c.json({ ok: !!user })\n  })\n  // A new password"]], 'signin', 'for an e-mail with an account and'],
    ['a reset link that never expires', [[helpers, ', isNull(authTokens.usedAt), gt(authTokens.expiresAt, now))', ', isNull(authTokens.usedAt))']], 'signin', 'a reset link still worked 25 hours later'],
    ['a reset link that works twice', [[helpers, ', isNull(authTokens.usedAt), gt(authTokens.expiresAt, now))', ', gt(authTokens.expiresAt, now))']], 'signin', 'a reset link worked twice'],
    ['a link token stored as it is', [[helpers, '  return { token, tokenHash: hashToken(token) }', '  return { token, tokenHash: token }']], 'signin', 'the token of the reset link is stored as it is in table auth_tokens'],
    ["A's reset link setting B's password", [[auth, resetBody, resetBody.replace('linkToken, password }', 'linkToken, password, email: z.string().optional() }').replace('const { token, password }', 'const { token, password, email }').replace('.where(eq(users.id, used.userId))', '.where(email ? eq(users.email, email) : eq(users.id, used.userId))')]], 'signin', "with account A's link changed the password of account B"],
    ['a reset that leaves old sessions signed in', [[auth, '    await endSessions(used.userId)\n', '']], 'signin', 'left the account signed in elsewhere'],
    ['a password change without the current password', [[account, "    const user = await withPassword(c.get('user').id, current)\n", "    const user = (await me(c.get('user').id))!\n    void current\n"]], 'signin', 'changed the password without the right current password'],
    ['a password change that keeps other sessions', [[account, '    await endSessions(user.id, getCookie(c, SESSION_COOKIE))\n', '    void getCookie\n']], 'signin', "left the person's other sessions signed in"],
    ['two-factor skipped when no code is sent', [[auth, '    if (user.totpOn) {', '    if (user.totpOn && code) {']], 'signin', 'without a code'],
    [
      'a two-factor code that works twice',
      [
        [helpers, 'totpMatch(user.totpSecret, digits, user.totpLastStep)', 'totpMatch(user.totpSecret, digits, null)'],
        [helpers, '.where(and(eq(users.id, user.id), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))', '.where(eq(users.id, user.id))'],
      ],
      'signin',
      'the same two-factor code signed in twice',
    ],
    ['a recovery code that works twice', [[helpers, '    .set({ recoveryCodes: user.recoveryCodes.filter((h) => h !== hash) })', '    .set({ recoveryCodes: user.recoveryCodes })']], 'signin', 'a recovery code signed in twice'],
    ['an invite link that works twice', [[auth, 'and(eq(invites.tokenHash, hashToken(token)), isNull(invites.usedAt), gt(invites.expiresAt, now))', 'and(eq(invites.tokenHash, hashToken(token)), gt(invites.expiresAt, now))']], 'signin', 'an invite link worked twice'],
    ['an invite link that never expires', [[auth, 'and(eq(invites.tokenHash, hashToken(token)), isNull(invites.usedAt), gt(invites.expiresAt, now))', 'and(eq(invites.tokenHash, hashToken(token)), isNull(invites.usedAt))']], 'signin', 'an invite link still worked 31 days later'],
    ['/forgot without a rate limit', [[auth, "  .post('/forgot', rateLimit({ max: 5, windowSec: 600 }), ", "  .post('/forgot', "]], 'auth', 'public POST endpoint has no rate limit'],
    [
      'sessions stored as the cookie itself',
      [
        [auth, 'values({ id: hashToken(id), userId,', 'values({ id, userId,'],
        [auth, 'eq(sessions.id, hashToken(sid))', 'eq(sessions.id, sid)'],
        ['app/api/_guard.ts', 'eq(sessions.id, hashToken(sid))', 'eq(sessions.id, sid)'],
      ],
      'signin',
      'stored as the cookie itself',
    ],
  ]
  for (const [what, edits, check, message] of breaks) {
    const originals = new Map()
    for (const [rel, from, to] of edits) {
      const before = edit(file(rel), from, to)
      if (!originals.has(rel)) originals.set(rel, before)
    }
    const broken = checkOf()
    for (const [rel, text] of originals) writeFileSync(file(rel), text)
    const hit = broken.errors.find((e) => e.check === check && e.message.includes(message) && e.fix && e.file)
    ok(!broken.ok && hit && (check !== 'signin' || broken.errors.some((e) => e.check === 'tests')), `check catches ${what}${check === 'signin' ? ', and a generated test fails' : ''} (${brief(broken)})`)
  }
  ok(checkOf().ok, 'putting the code back makes check green')

  // ---- the flows over HTTP ----
  const SPORT = await freePort()
  const APP_URL = 'https://crm.example.test'
  const mailTo = (to) => sqlite(file('data.db'), `(db) => db.query("select text from mail_outbox where \\"to\\" = '${to}' order by id desc").get()?.text ?? ''`)
  const tokenOf = (text) => text.match(/#\/[\w-]+\/([\w-]+)/)?.[1] ?? ''
  await startServer({ APP_URL }, { cwd: sapp, port: SPORT })
  try {
    const boss = session(SPORT)
    const visitor = session(SPORT)
    await boss('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    const invited = await boss('POST', '/users/invites', { email: 'mia@example.com', name: 'Mia', role: 'manager' })
    const inviteMail = mailTo('mia@example.com')
    const inviteToken = tokenOf(inviteMail)
    ok(invited.status === 200 && invited.body.link === `${APP_URL}/#/invite/${inviteToken}` && inviteMail.includes(invited.body.link) && !('tokenHash' in invited.body), `an admin invites by e-mail; the link starts with APP_URL and is in the answer too (${JSON.stringify(invited.body)})`)
    ok((await boss('GET', '/users/invites')).body.some((i) => i.email === 'mia@example.com'), 'the invite is listed until it is used')
    const mia = session(SPORT)
    ok((await mia('POST', '/auth/accept-invite', { token: inviteToken, password: 'mia-password-1' })).status === 200 && (await mia('GET', '/auth/me')).body.user?.email === 'mia@example.com', 'the invited person sets a password from the link and is signed in')
    ok((await visitor('POST', '/auth/accept-invite', { token: inviteToken, password: 'other-password-1' })).status === 400 && !(await boss('GET', '/users/invites')).body.some((i) => i.email === 'mia@example.com'), 'the invite link works once and leaves the list')
    ok((await mia('POST', '/users/invites', { email: 'x@example.com', name: 'X', role: 'admin' })).status === 403, 'a manager cannot invite')

    // A copy of the database (a backup in a bucket): every value in its sessions table, tried as the cookie, signs nobody in.
    const storedSessions = sqlite(file('data.db'), "(db) => db.query('SELECT id FROM sessions').all().map((r) => r.id)")
    const meWith = async (sid) => (await (await fetchAgain(`http://localhost:${SPORT}/api/auth/me`, { headers: { cookie: `sid=${sid}` } })).json()).user ?? null
    const fromCopy = []
    for (const sid of storedSessions) fromCopy.push(await meWith(sid))
    const bossSid = boss.cookie().slice('sid='.length)
    ok(storedSessions.length >= 2 && fromCopy.every((u) => u === null) && !storedSessions.includes(bossSid) && (await meWith(bossSid))?.email === 'boss@example.com', `a session row of a copied database does not work as a cookie (${storedSessions.length} tried); the real cookies still sign in (${JSON.stringify(fromCopy)})`)

    // forgot / reset
    const known = await visitor('POST', '/auth/forgot', { email: 'mia@example.com' })
    const unknown = await visitor('POST', '/auth/forgot', { email: 'nobody@example.com' })
    ok(known.status === 200 && JSON.stringify(known) === JSON.stringify(unknown) && mailTo('nobody@example.com') === '', `/auth/forgot answers the same for an unknown e-mail and sends nothing to it (${JSON.stringify([known, unknown])})`)
    const resetToken = tokenOf(mailTo('mia@example.com'))
    ok(mailTo('mia@example.com').includes(`${APP_URL}/#/reset/${resetToken}`), 'the reset e-mail has the link')
    ok((await visitor('POST', '/auth/reset', { token: resetToken, password: 'mia-password-2' })).status === 200, 'the reset link sets a new password')
    ok((await mia('GET', '/auth/me')).body.user === null, 'a reset signs the account out everywhere')
    ok((await visitor('POST', '/auth/reset', { token: resetToken, password: 'mia-password-3' })).status === 400, 'the reset link works once')
    ok((await mia('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-1' })).status === 401 && (await mia('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-2' })).status === 200, 'the old password stops working, the new one signs in')

    // changing one's own password
    const miaPhone = session(SPORT)
    await miaPhone('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-2' })
    const wrong = await mia('POST', '/account/password', { current: 'not-it-at-all', password: 'mia-password-4' })
    ok(wrong.status === 400 && wrong.body.error === 'the current password is wrong', `a password change with a wrong current password is refused (${JSON.stringify(wrong)})`)
    ok((await mia('POST', '/account/password', { current: 'mia-password-2', password: 'mia-password-4' })).status === 200 && (await miaPhone('GET', '/auth/me')).body.user === null && (await mia('GET', '/auth/me')).body.user?.email === 'mia@example.com', 'a password change signs out the other sessions and keeps this one')
    await stopServer()

    // two-factor sign-in (a new server: the sign-in rate limit counts per IP and smoke calls from one)
    await startServer({ APP_URL }, { cwd: sapp, port: SPORT })
    const started = await mia('POST', '/account/two-factor/start')
    ok(started.status === 200 && /^[A-Z2-7]{32}$/.test(started.body.secret) && started.body.uri.startsWith('otpauth://totp/'), `two-factor sign-in starts with a secret for the app (${JSON.stringify(started.body)})`)
    const secret = started.body.secret
    const step = Math.floor(Date.now() / 30_000)
    const on = await mia('POST', '/account/two-factor/on', { code: totp(secret, step) })
    ok(on.status === 200 && on.body.recoveryCodes?.length === 10 && (await mia('GET', '/account')).body.twoFactor === true, `a code from the app turns it on and answers 10 recovery codes once (${JSON.stringify(on.body)})`)
    const laptop = session(SPORT)
    const noCode = await laptop('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-4' })
    ok(noCode.status === 200 && noCode.body.needsCode === true && (await laptop('GET', '/auth/me')).body.user === null, `the password alone signs nobody in; the answer asks for a code (${JSON.stringify(noCode.body)})`)
    const next = totp(secret, step + 1)
    ok((await laptop('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-4', code: next })).status === 200 && (await laptop('GET', '/auth/me')).body.user?.email === 'mia@example.com', 'the password and a code sign in')
    ok((await visitor('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-4', code: next })).status === 401, 'the same code does not sign in twice')
    const recovery = on.body.recoveryCodes[0]
    ok((await visitor('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-4', code: recovery })).status === 200, 'a recovery code signs in')
    ok((await visitor('POST', '/auth/login', { email: 'mia@example.com', password: 'mia-password-4', code: recovery })).status === 401 && (await mia('GET', '/account')).body.recoveryCodesLeft === 9, 'a recovery code works once')
    ok((await boss('GET', '/users')).body.find((u) => u.email === 'mia@example.com')?.twoFactor === true, 'the team list shows who has two-factor sign-in on')
    ok((await mia('POST', '/account/two-factor/off', { current: 'wrong-password' })).status === 400 && (await mia('POST', '/account/two-factor/off', { current: 'mia-password-4' })).status === 200, 'turning it off needs the current password')
    await stopServer()

    // rate limits on the public sign-in routes
    await startServer({ APP_URL }, { cwd: sapp, port: SPORT })
    const statuses = []
    for (let i = 0; i < 6; i++) statuses.push((await visitor('POST', '/auth/forgot', { email: 'mia@example.com' })).status)
    const resets = []
    for (let i = 0; i < 11; i++) resets.push((await visitor('POST', '/auth/reset', { token: 'x'.repeat(20), password: 'whatever-1' })).status)
    ok(statuses.at(-1) === 429 && statuses.slice(0, 5).every((x) => x === 200) && resets.at(-1) === 429, `/auth/forgot and /auth/reset are rate-limited (${statuses} / ${resets})`)
  } finally {
    await stopServer()
  }
  const tried = scli('try')
  ok(tried.status === 0 && tried.stdout.includes('invites managers') && tried.stdout.trim().endsWith('all passed'), `try invites the managers through the link (${tried.stdout.trim()})`)

  // An app made before 0.10 stores the cookie itself; upgrade hashes its sessions where the files are as crmrails wrote
  // them (tests too), says everyone signs in again, and check is green.
  const rawSessions = [
    [auth, 'values({ id: hashToken(id), userId,', 'values({ id, userId,'],
    [auth, 'eq(sessions.id, hashToken(sid))', 'eq(sessions.id, sid)'],
    ['app/api/_guard.ts', 'eq(sessions.id, hashToken(sid))', 'eq(sessions.id, sid)'],
    ['app/api/_guard.ts', "import { hashToken } from './_signin'\n", ''],
    [helpers, 'ne(sessions.id, hashToken(keepSid))', 'ne(sessions.id, keepSid)'],
    ['app/test/harness.ts', 'values({ id: hashToken(sid), userId', 'values({ id: sid, userId'],
    ['app/test/harness.ts', "import { hashToken } from '../api/_signin'\n", ''],
  ]
  const asWritten = new Map()
  for (const [rel, from, to] of rawSessions) {
    const before = edit(file(rel), from, to)
    if (!asWritten.has(rel)) asWritten.set(rel, before)
  }
  const oldApp = checkOf()
  const upgraded = scli('upgrade')
  const sameAsNew = [...asWritten].filter(([rel, text]) => readFileSync(file(rel), 'utf8') !== text).map(([rel]) => rel)
  ok(!oldApp.ok && oldApp.errors.some((e) => e.check === 'signin' && e.message.includes('stored as the cookie itself')) && upgraded.status === 0 && upgraded.stdout.includes('sessions are stored hashed') && upgraded.stdout.includes('signs in again') && sameAsNew.length === 0, `an app storing sessions as the cookie fails check; upgrade stores them hashed, as a new app does, and says people sign in again (${upgraded.stdout.split('\n').find((l) => l.includes('sessions')) ?? upgraded.stdout.slice(-300)}; differ: ${sameAsNew.join(', ')})`)
  ok(checkOf().ok, 'check is green after the upgrade')
}

// ---- leads from the website: a form on other sites (CORS allowlist), a webhook mapped like an import, UTM, round-robin ----
async function leadsSection() {
  const base = join(work, 'leads')
  mkdirSync(base, { recursive: true })
  const lapp = join(base, 'app')
  const lcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: lapp, encoding: 'utf8' })
  const file = (rel) => join(lapp, rel)
  const checkOf = () => {
    const r = lcli('check')
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message.slice(0, 140)}`))

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for leads')
  const agents = readFileSync(file('AGENTS.md'), 'utf8')
  const help = lcli('help', 'leads')
  ok(help.status === 0 && ['add embed', 'add hook', 'LEAD_RULES', 'utm_source', 'hook-log', 'Apps Script'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'leads') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES, `crmrails help leads prints the recipe; AGENTS.md points to it and stays within ${AGENTS_MAX_BYTES} bytes (${Buffer.byteLength(agents)})`)
  const mapping = readFileSync(join(ROOT, 'template', 'hooks', 'app', 'api', '_mapping.ts'), 'utf8')
  const { TRANSFORMS } = await import(pathToFileURL(join(ROOT, 'src', 'import', 'config.mjs')).href)
  const mapped = [...(mapping.match(/TRANSFORM_NAMES = \[([^\]]*)\]/)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1])
  ok(mapped.join() === TRANSFORMS.join() && TRANSFORMS.every((x) => mapping.includes(`case '${x}':`)) && readFileSync(join(ROOT, 'src', 'import', 'engine.ts'), 'utf8').includes("from '../../template/hooks/app/api/_mapping.ts'"), `import and webhooks map fields with one file, and the transforms check accepts are the ones it runs (${mapped.join()})`)
  const steps = [
    lcli('add', 'entity', 'leads', 'name:text:required', 'email:email', 'phone:text', 'city:text'),
    lcli('add', 'form', 'leads', 'name', 'email', 'phone', '--path', 'contact-us', '--title', 'Contact us'),
  ]
  ok(steps.every((s) => s.status === 0) && steps[1].stdout.includes('lead_sources') && steps[1].stdout.includes('Source tab'), `add entity leads, add form leads: the form keeps where visitors came from (${steps.map((s) => s.stderr.trim()).join(' ')}${steps[1].stdout})`)
  const embed = lcli('add', 'embed', 'contact-us', '--allow', 'mysite.com,http://localhost:5500')
  ok(embed.status === 0 && embed.stdout.includes('<script src="https://<your app>/api/embed/contact-us/form.js" async></script>') && embed.stdout.includes('<iframe') && embed.stdout.includes('https://www.mysite.com'), `add embed prints a one-line script tag and an iframe for the listed sites (${embed.stdout}${embed.stderr})`)
  const wild = lcli('add', 'embed', 'contact-us', '--allow', '*.mysite.com')
  ok(wild.status !== 0 && wild.stderr.includes('no wildcards'), `add embed refuses a wildcard site (${wild.stderr.trim()})`)
  ok(lcli('add', 'embed', 'nope', '--allow', 'a.com').status !== 0, 'add embed refuses a form that does not exist')
  const hook = lcli('add', 'hook', 'webform', '--to', 'leads')
  ok(hook.status === 0 && hook.stdout.includes('/api/hooks/webform/') && existsSync(file('imports/webform.json')) && /^HOOK_WEBFORM_SECRET=\S{20,}$/m.test(readFileSync(file('.env'), 'utf8')) && !hook.stdout.includes(readFileSync(file('.env'), 'utf8').match(/^HOOK_WEBFORM_SECRET=(\S+)$/m)[1]), `add hook writes the receiver, the mapping and a random secret in .env without printing it (${hook.stdout}${hook.stderr})`)
  // The mapping a plain site form sends (form-encoded, as a WordPress or Webflow form posts): its field names, submission_id as the delivery id, its test ping skipped.
  writeFileSync(
    file('imports/webform.json'),
    JSON.stringify({ source: 'webform', hook: { secretEnv: 'HOOK_WEBFORM_SECRET', windowSec: 86400, skip: { test: 'test' } }, entities: { leads: { id: 'submission_id', fields: { name: 'Name', email: { path: 'Email', transform: ['trim', 'lower'] }, phone: { path: 'Phone', transform: 'digits' }, city: 'City' } } } }, null, 2),
  )
  edit(file('app/test/hook-webform.test.ts'), '"name": `Test name ${n}`', 'Name: `Test name ${n}`, submission_id: `${n}:${n}`')
  const green = checkOf()
  ok(green.ok && green.probe.hooks?.includes('webform') && green.tests.failed === 0, `check is green: the probe called the webhook, the form, embed and hook tests pass (${brief(green)} ${JSON.stringify(green.tests)})`)
  ok(lcli('import', 'leads', 'imports/webform.json').stderr.includes('mapping of a webhook'), 'crmrails import says a webhook mapping is not something to import')

  // ---- over HTTP: two managers, round-robin, the real server ----
  const port = await freePort()
  const secret = 'smoke-secret-0123456789abcdef'
  await startServer({ HOOK_WEBFORM_SECRET: secret, FORM_ASSIGN: 'round-robin', EMBED_ORIGINS: '' }, { cwd: lapp, port })
  try {
    const adm = session(port)
    const m1 = session(port)
    const m2 = session(port)
    await adm('POST', '/auth/setup', { email: 'admin@leads.test', password: 'secret123', name: 'Admin' })
    for (const [s, email] of [[m1, 'm1@leads.test'], [m2, 'm2@leads.test']]) {
      await addPerson(adm, { email, name: email, port })
      await s('POST', '/auth/login', { email, password: 'secret123' })
    }
    const url = `http://localhost:${port}/api`
    const js = await fetch(`${url}/embed/contact-us/form.js`)
    ok(js.status === 200 && (await js.text()).includes("'/api/embed/contact-us'"), 'the snippet script is served')
    const post = (origin, json) => fetch(`${url}/embed/contact-us`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(json) })
    const pre = await fetch(`${url}/embed/contact-us`, { method: 'OPTIONS', headers: { origin: 'https://www.mysite.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
    const allowed = await post('https://www.mysite.com', { name: 'From the site', email: 'site@example.com', source: { utm_source: 'google', utm_campaign: 'spring', page: 'https://www.mysite.com/landing?utm_source=google' } })
    ok(pre.headers.get('access-control-allow-origin') === 'https://www.mysite.com' && allowed.status === 200 && allowed.headers.get('access-control-allow-origin') === 'https://www.mysite.com' && (await allowed.json()).ok === true, `a listed site passes the preflight and posts the form (${pre.status} ${allowed.status})`)
    const refused = await post('https://evil.example', { name: 'From elsewhere' })
    const preEvil = await fetch(`${url}/embed/contact-us`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } })
    ok(refused.status === 403 && !refused.headers.get('access-control-allow-origin') && !preEvil.headers.get('access-control-allow-origin'), `another site is refused (403) and gets no CORS header (${refused.status} ${preEvil.headers.get('access-control-allow-origin')})`)
    const db = file('data.db')
    const rows = () => sqlite(db, "(db) => db.query('SELECT l.id, l.name, l.phone, l.owner_id AS ownerId, s.via, s.utm_source AS utmSource, s.utm_campaign AS utmCampaign FROM leads l LEFT JOIN lead_sources s ON s.entity = \\'leads\\' AND s.row_id = l.id ORDER BY l.id').all()")
    let all = rows()
    ok(all.length === 1 && all[0].name === 'From the site' && all[0].via === 'embed:contact-us' && all[0].utmSource === 'google' && all[0].utmCampaign === 'spring', `the lead from the other site is stored once, with its UTM (${JSON.stringify(all)})`)

    const webform = (fields, s = secret) => fetch(`${url}/hooks/webform/${s}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() })
    const delivery = { Name: 'Ivan Petrov', Email: ' Ivan@Example.COM ', Phone: '+1 (415) 555-0123', City: 'Austin', submission_id: '5551:1001', formid: 'form100', utm_source: 'bing', utm_medium: 'cpc', utm_campaign: 'autumn' }
    const first = await webform(delivery)
    const firstBody = await first.text()
    const again = await webform(delivery)
    const retried = await webform({ ...delivery, Phone: '+1 415 555 0123' })
    all = rows()
    const ivan = all.filter((r) => r.name === 'Ivan Petrov')
    ok(first.status === 200 && firstBody === '{"ok":true}' && again.status === 200 && retried.status === 200 && ivan.length === 1, `a form-encoded delivery becomes one lead; the same submission_id again is stored once (${first.status} ${firstBody} ${again.status} ${retried.status}; ${ivan.length} rows)`)
    const stored = sqlite(db, "(db) => db.query(\"SELECT email, phone, city FROM leads WHERE name = 'Ivan Petrov'\").get()")
    ok(stored.email === 'ivan@example.com' && stored.phone === '+14155550123' && stored.city === 'Austin' && ivan[0].via === 'hook:webform' && ivan[0].utmSource === 'bing' && ivan[0].utmCampaign === 'autumn', `fields are mapped by the import engine (trim, lower, digits) and UTM is kept (${JSON.stringify({ ...stored, ...ivan[0] })})`)
    const noId = { Name: 'No Id', Phone: '1' }
    const plain = [await webform(noId), await webform(noId)]
    ok(plain.every((r) => r.status === 200) && rows().filter((r) => r.name === 'No Id').length === 1, 'without a delivery id, the same body twice is stored once')
    const ping = await webform({ test: 'test' })
    ok(ping.status === 200 && rows().length === all.length + 1, 'the builder\'s test ping is answered and stores nothing')
    ok((await webform(delivery, 'wrong-secret-0123456789')).status === 404 && (await fetch(`${url}/hooks/webform`, { method: 'POST' })).status === 404, 'a wrong secret, or none, gets 404')
    const json = await fetch(`${url}/hooks/webform/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ Name: 'Json Lead', submission_id: 'j-1' }) })
    const broken = await webform({ Phone: '5', submission_id: 'x-1' })
    ok(json.status === 200 && broken.status === 400 && (await broken.text()).includes('name'), `a JSON delivery works too; one without the required name is refused with the reason (${json.status} ${broken.status})`)

    // Round-robin: the next leads alternate between the two managers.
    for (let i = 0; i < 4; i++) await webform({ Name: `RR ${i}`, submission_id: `rr-${i}` })
    const ids = sqlite(db, "(db) => db.query(\"SELECT u.email AS email, count(*) AS n FROM leads l JOIN users u ON u.id = l.owner_id GROUP BY u.email\").all()")
    const per = Object.fromEntries(ids.map((r) => [r.email, r.n]))
    ok(per['m1@leads.test'] > 0 && per['m2@leads.test'] > 0 && Math.abs(per['m1@leads.test'] - per['m2@leads.test']) <= 1 && !per['admin@leads.test'], `FORM_ASSIGN=round-robin spreads leads across the two managers (${JSON.stringify(per)})`)
    const mails = sqlite(db, "(db) => db.query(\"SELECT \\\"to\\\" AS t, count(*) AS n FROM mail_outbox GROUP BY \\\"to\\\"\").all()")
    ok(mails.some((m) => m.t === 'm1@leads.test') && mails.some((m) => m.t === 'm2@leads.test'), `each manager got an e-mail about their leads (${JSON.stringify(mails)})`)

    const log = await adm('GET', '/hook-log')
    const statuses = new Set((log.body ?? []).map((d) => d.status))
    ok(log.status === 200 && ['stored', 'duplicate', 'skipped', 'rejected'].every((s) => statuses.has(s)) && (await m1('GET', '/hook-log')).status === 403, `the admin's webhook log shows stored, repeated, skipped and refused deliveries; a manager gets 403 (${[...statuses]})`)
    const mine = all.find((r) => r.name === 'Ivan Petrov')
    const ownerEmail = sqlite(db, `(db) => db.query('SELECT email FROM users WHERE id = ${mine.ownerId}').get().email`)
    const [owner, other] = ownerEmail === 'm1@leads.test' ? [m1, m2] : [m2, m1]
    const src = await owner('GET', `/lead-sources/leads/${mine.id}`)
    ok(src.status === 200 && src.body.source?.utmSource === 'bing' && (await other('GET', `/lead-sources/leads/${mine.id}`)).status === 404, `the lead's owner reads its source; the other manager gets 404 (${JSON.stringify(src.body)})`)
  } finally {
    await stopServer()
  }

  // ---- each rule broken on purpose: check names it ----
  const hookFile = 'app/api/hook-webform.ts'
  const embedFile = 'app/api/embed-contact-us.ts'
  const breaks = [
    ['a receiver that does not check the secret', [[hookFile, "  if (!secretOk(c.req.param('secret'), process.env.HOOK_WEBFORM_SECRET)) throw new HTTPException(404, { message: 'not found' })\n", '  void secretOk\n  void HTTPException\n']], 'hooks', 'without the right secret'],
    ['a receiver without a rate limit', [[hookFile, "rateLimit({ max: 60, windowSec: 60 }), async", 'async']], 'hooks', 'never refused with 429'],
    ['a receiver that answers with rows', [[hookFile, '  return c.json({ ok: true })', '  return c.json({ ok: true, rows: await db.select().from(leads) })']], 'hooks', 'the sender must read nothing back'],
    ['a secret that is not in the URL', [[hookFile, ".post('/:secret',", ".post('/',"], [hookFile, "c.req.param('secret')", "c.req.query('secret')"]], 'hooks', 'the secret is not in the URL'],
    ['a wildcard in the list of sites', [[embedFile, "export const ORIGINS = ['https://mysite.com', 'https://www.mysite.com', 'http://localhost:5500']", "export const ORIGINS = ['*']"]], 'cors', 'no wildcards'],
    ['cors() open to every site', [[embedFile, "  .use('*', cors({ origin: (origin, c) => allowedOrigin(origin, ORIGINS, c.req.url), allowMethods: ['POST'], maxAge: 600 }))", "  .use('*', cors())"]], 'cors', 'CORS lets every site post here'],
    ['a webhook mapping with a baseUrl', [['imports/webform.json', '"source": "webform",', '"source": "webform",\n  "baseUrl": "https://api.example.com",']], 'imports', 'no "baseUrl" or "file"'],
  ]
  for (const [what, edits, check, words] of breaks) {
    const saved = edits.map(([rel, from, to]) => [rel, edit(file(rel), from, to)])
    const c = checkOf()
    ok(!c.ok && c.errors.some((e) => e.check === check && e.message.includes(words)), `check fails on ${what} (${brief(c)})`)
    for (const [rel, text] of saved.reverse()) writeFileSync(file(rel), text)
  }
  const back = checkOf()
  ok(back.ok, `putting everything back makes check green (${brief(back)})`)
  const tried = lcli('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed'), `try passes with the form, the embed and the webhook (${tried.stdout.trim().slice(-400)})`)
}

/** An app under work/<name>, its CLI, and its check as JSON. */
function scratchApp(name, ...createArgs) {
  const base = join(work, name)
  mkdirSync(base, { recursive: true })
  const dir = join(base, 'app')
  const run = (...args) => spawnSync('node', [CLI, ...args], { cwd: dir, encoding: 'utf8' })
  const created = createSync(['app', ...createArgs], { cwd: base, encoding: 'utf8' })
  const checkOf = () => {
    const r = run('check')
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message.slice(0, 160)}`))
  return { dir, run, created: created.status === 0, checkOf, brief, file: (rel) => join(dir, rel) }
}

async function uniqueTestsSection() {
  // Generated tests and print forms on fields that used to break them: a file field printed, unique fields in a tenants app.
  const a = scratchApp('uniq', '--tenants')
  ok(a.created, 'create --tenants for the generated tests')
  const steps = [
    a.run('add', 'entity', 'deals', 'title:text:required', 'contract:file', 'amount:money'),
    a.run('add', 'print', 'deals', '--template', 'invoice'),
    a.run('add', 'entity', 'members', 'name:text:required', 'email:email:unique'),
    a.run('add', 'form', 'members', 'name', 'email', '--path', 'join'),
    a.run('add', 'entity', 'parts', 'name:text:required', 'code:text:unique:global'),
    a.run('add', 'report', 'byName', '--from', 'parts', '--group', 'name', '--count'),
  ]
  ok(steps.every((s) => s.status === 0), `add a file field with a print form, a form on a unique e-mail, a report on a unique code (${steps.map((s) => s.stderr.trim()).join(' ')})`)
  const print = readFileSync(a.file('app/api/dealsInvoicePrint.ts'), 'utf8')
  ok(print.includes("value: r.contract?.name ?? ''"), 'the print form shows the file field as the stored file name')
  const c = a.checkOf()
  const about = (rel) => c.errors.filter((e) => e.file?.includes(rel))
  ok(!about('dealsInvoicePrint').length, `the print form of a table with a file field passes the type check (${a.brief(c)})`)
  ok(!about('form-join').length, `the form test in a tenants app sends distinct values for a unique e-mail (${a.brief(c)})`)
  ok(!about('byName-report').length, `the report test in a tenants app seeds distinct values for a unique code (${a.brief(c)})`)
  ok(c.ok && c.tests?.failed === 0, `check is green with all three (${a.brief(c)})`)
}

async function creatorEditSection() {
  // On a shared table only the creator or an admin changes a row: check must see a PATCH that lets anyone do it, also when
  // DELETE is refused anyway (child rows), when no owned table gives it a body, and on tables visitors may read (booking).
  const a = scratchApp('creator')
  ok(a.created, 'create an app for the creator-only edit rule')
  const steps = [
    a.run('add', 'entity', 'items', 'name:text:required', '--shared'),
    a.run('add', 'entity', 'boxes', 'name:text:required', '--shared'),
    a.run('add', 'entity', 'moves', '--parent', 'boxes', 'qty:int:required'),
    a.run('add', 'entity', 'stylists', 'name:text:required', '--shared'),
    a.run('add', 'entity', 'services', 'name:text:required', 'minutes:int:required', '--shared'),
    a.run('add', 'booking', 'appointments', '--resource', 'stylists', '--service', 'services'),
  ]
  ok(steps.every((s) => s.status === 0), `a plain shared table, one with a ledger child, and a salon booking (${steps.map((s) => s.stderr.trim()).join(' ')})`)
  const green = a.checkOf()
  ok(green.ok && ['items', 'boxes', 'stylists', 'services'].every((t) => green.probe?.creatorEdit?.includes(t)), `check is green and watches every shared table, public-read ones too (${a.brief(green)} ${JSON.stringify(green.probe?.creatorEdit)})`)
  const guard = 'const before = await editable(user, id)'
  const breaks = [
    ['items', 'app/api/items.ts', guard, 'const [before] = await db.select().from(items).where(eq(items.id, id))', 'PATCH /items/:id'],
    ['boxes (with moves)', 'app/api/boxes.ts', guard, 'const [before] = await db.select().from(boxes).where(eq(boxes.id, id))', 'PATCH /boxes/:id'],
    ['stylists (public-read)', 'app/api/stylists.ts', "  if (user.role !== 'admin' && row.createdBy !== user.id) throw new HTTPException(403, { message: 'only the person who added it or an admin can change this' })\n", '', 'PATCH /stylists/:id'],
  ]
  for (const [what, rel, from, to, words] of breaks) {
    const saved = edit(a.file(rel), from, to)
    const c = a.checkOf()
    ok(!c.ok && c.errors.some((e) => e.check === 'ownership' && e.file === rel && e.message.includes(words) && e.message.includes('manager A created')), `check fails when PATCH on ${what} lets manager B change manager A's row (${a.brief(c)})`)
    writeFileSync(a.file(rel), saved)
  }
}

async function dateFiltersSection() {
  // A hand-written route that filters by a date relative to now (overdue, older than 2 days, the next 7 days) must still
  // meet manager A's planted rows: check plants them with dates in the past and the future, not only now.
  const a = scratchApp('dates')
  ok(a.created, 'create an app for date-relative filters')
  const step = a.run('add', 'entity', 'leads', 'name:text:required', 'followUp:date', 'callAt:datetime', 'status:status:open,won,lost')
  ok(step.status === 0, `add leads with a date, a datetime and a status (${step.stderr.trim()})`)
  const own = (name) => `visibleTo(c.get('user'), leads.ownerId) /* ${name} */`
  writeFileSync(
    a.file('app/api/overdue.ts'),
    `// Overdue and upcoming leads, written by hand.
import { Hono } from 'hono'
import { and, eq, gte, lt } from 'drizzle-orm'
import { db } from '../db/client'
import { leads } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { visibleTo } from './_owned'

const DAY = 86_400_000
const today = () => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export const overdueRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', async (c) => c.json(await db.select().from(leads).where(and(lt(leads.followUp, new Date(today())), eq(leads.status, 'open'), ${own('past')}))))
  .get('/calls', async (c) => c.json(await db.select().from(leads).where(and(lt(leads.callAt, new Date(Date.now() - 2 * DAY)), eq(leads.status, 'open'), ${own('datetime')}))))
  .get('/upcoming', async (c) => c.json(await db.select().from(leads).where(and(gte(leads.followUp, new Date(today() + DAY)), lt(leads.followUp, new Date(today() + 8 * DAY)), ${own('upcoming')}))))
`,
  )
  writeFileSync(
    a.file('app/api/overdueStats.ts'),
    `// crmrails:report
// How many open leads are overdue, written by hand.
import { Hono } from 'hono'
import { and, count, eq, lt } from 'drizzle-orm'
import { db } from '../db/client'
import { leads } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { visibleTo } from './_owned'

export const overdueStatsRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', async (c) => c.json((await db.select({ n: count() }).from(leads).where(and(lt(leads.followUp, new Date(Date.now() - 86_400_000)), eq(leads.status, 'open'), ${own('report')})))[0]))
`,
  )
  edit(a.file('app/api/index.ts'), '// crmrails:imports', "import { overdueRoutes } from './overdue'\nimport { overdueStatsRoutes } from './overdueStats'\n// crmrails:imports")
  edit(a.file('app/api/index.ts'), '  // crmrails:routes', "  .route('/overdue', overdueRoutes)\n  .route('/overdue-stats', overdueStatsRoutes)\n  // crmrails:routes")
  const green = a.checkOf()
  ok(green.ok && green.probe?.seeded?.includes('leads') && green.probe?.reports?.includes('/overdue-stats'), `check is green when every date-filtered route keeps visibleTo (${a.brief(green)})`)
  const breaks = [
    ['an overdue route (date before today)', 'app/api/overdue.ts', 'past', 'GET /overdue returned'],
    ['a datetime route (more than 2 days ago)', 'app/api/overdue.ts', 'datetime', 'GET /overdue/calls returned'],
    ['an upcoming route (the next 7 days)', 'app/api/overdue.ts', 'upcoming', 'GET /overdue/upcoming returned'],
    ['an overdue count report', 'app/api/overdueStats.ts', 'report', 'report GET /overdue-stats changed'],
  ]
  for (const [what, rel, name, words] of breaks) {
    const saved = edit(a.file(rel), `, ${own(name)}`, '')
    const c = a.checkOf()
    ok(!c.ok && c.errors.some((e) => e.check === 'ownership' && e.file === rel && e.message.includes(words)), `check fails when ${what} drops the owner filter (${a.brief(c)})`)
    writeFileSync(a.file(rel), saved)
  }
}

/** The day `days` from today (UTC), as 'YYYY-MM-DD'. */
function dayFrom(days) {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)
}

async function librarySection() {
  // A tool library: tools anyone may browse with what is available, at most 3 tools out per member, an overdue list and an
  // overdue reminder the day after the due date. The catalog and the view are probed like other routes.
  const a = scratchApp('library')
  ok(a.created, 'create an app for a tool library')
  const steps = [
    ['add', 'entity', 'members', 'name:text:required', 'email:email'],
    ['add', 'entity', 'tools', 'name:text:required', 'category:enum:hand,power,garden', 'notes:text', 'supplier:text', 'copies:int:required', '--shared'],
    ['add', 'entity', 'loans', 'tool:ref:tools:required', 'member:ref:members:required', 'dueOn:date:required', 'status:status:out,returned'],
    ['add', 'total', 'tools.out', 'count:loans', '--where', 'status=out'],
    ['add', 'total', 'tools.available', 'calc:copies-out'],
    ['add', 'total', 'members.out', 'count:loans', '--where', 'status=out', '--max', '3'],
    ['add', 'view', 'loans', 'overdue', '--where', 'dueOn<today', '--where', 'status=out'],
    ['add', 'reminder', 'loans.dueOn', '--after', '1d', '--to', 'member', '--when', 'status=out'],
    ['add', 'catalog', 'tools', '--fields', 'category,available', '--path', 'library', '--title', 'Tool library'],
  ].map((args) => a.run(...args))
  ok(steps.every((r) => r.status === 0), `members, tools, loans, two totals and their difference, a limit per member, an overdue view, a reminder after the due date, a public catalog (${steps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  ok(steps[4].stdout.includes('tools.available = copies - out') && steps[6].stdout.includes('GET /api/loans/views/overdue') && steps[7].stdout.includes('1d after loans.dueOn') && steps[8].stdout.includes('visitors see id, name, category, available'), `each generator says what it made (${steps.slice(4).map((r) => r.stdout.split('\n')[0]).join(' | ')})`)
  const loansApi = readFileSync(a.file('app/api/loans.ts'), 'utf8')
  const toolsDb = readFileSync(a.file('app/db/tools.ts'), 'utf8')
  ok(
    loansApi.includes("const overdueView = () => and(before(loans.dueOn, 'today'), eq(loans.status, 'out'))") &&
      loansApi.includes('const where = and(listWhere(user, f), overdueView())') &&
      loansApi.includes('dueOnWithin: span.optional()') &&
      toolsDb.includes('// crmrails:public-read: tools') &&
      toolsDb.includes('// crmrails:public-fields: tools.id tools.name tools.category') &&
      readFileSync(a.file('app/db/totals.ts'), 'utf8').includes('export const toolAvailable = sql<number>`coalesce(${tools.copies}, 0) - (${toolOut})`'),
    'the view is the list route narrowed by a function of today; the list takes ?dueOnWithin=; the catalog marks its columns; available is copies - out',
  )
  const refused = [
    a.run('add', 'catalog', 'members'),
    a.run('add', 'view', 'loans', 'bad', '--where', 'dueOn<soon'),
    a.run('add', 'view', 'loans', 'bad', '--where', 'status=lost'),
    a.run('add', 'total', 'tools.wrong', 'calc:copies-out', '--min', '0'),
  ]
  ok(refused.every((r) => r.status !== 0) && refused[0].stderr.includes('owned by managers') && refused[1].stderr.includes('today+7d') && refused[2].stderr.includes('out, returned') && refused[3].stderr.includes('put the bound on the totals'), `an owned table as a catalog, a wrong date word, a wrong status and a bound on a calc total are refused (${refused.map((r) => r.stderr.trim().split('\n')[0]).join(' | ')})`)
  const green = a.checkOf()
  ok(green.ok && green.tests?.failed === 0, `check is green: the view, the catalog, the limit and the reminder with their tests (${a.brief(green)})`)

  // Broken on purpose: the view drops the owner filter; the catalog hands visitors a column it does not list.
  const view = edit(a.file('app/api/loans.ts'), 'const where = and(listWhere(user, f), overdueView())', 'const where = overdueView()')
  const leak = a.checkOf()
  ok(!leak.ok && leak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/loans.ts' && e.message.includes('GET /loans/views/overdue returned')), `check fails when the overdue view drops the owner filter (${a.brief(leak)})`)
  writeFileSync(a.file('app/api/loans.ts'), view)
  const catalog = edit(a.file('app/api/tools-catalog.ts'), 'category: tools.category,', 'category: tools.category, notes: tools.notes,')
  const hidden = a.checkOf()
  ok(!hidden.ok && hidden.errors.some((e) => e.check === 'public' && e.file === 'app/api/tools-catalog.ts' && e.message.includes('returned tools.notes to a visitor') && e.message.includes('public-fields')), `check fails when the catalog returns a column its public-fields line does not list (${a.brief(hidden)})`)
  writeFileSync(a.file('app/api/tools-catalog.ts'), catalog)
  const dump = join(a.dir, 'app', 'api', 'tooldump.ts')
  writeFileSync(dump, `// crmrails:public\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { tools } from '../db/schema'\n\nexport const toolDumpRoutes = new Hono().get('/', async (c) => c.json(await db.select().from(tools)))\n`)
  const indexSaved = edit(a.file('app/api/index.ts'), '// crmrails:imports', "import { toolDumpRoutes } from './tooldump'\n// crmrails:imports")
  edit(a.file('app/api/index.ts'), '  // crmrails:routes', "  .route('/tooldump', toolDumpRoutes)\n  // crmrails:routes")
  const dumped = a.checkOf()
  ok(!dumped.ok && dumped.errors.some((e) => e.check === 'public' && e.file === 'app/api/tooldump.ts' && /tools\.(notes|supplier)/.test(e.message)), `check fails when any other public route hands out the whole row of the catalog's table (${a.brief(dumped)})`)
  rmSync(dump)
  writeFileSync(a.file('app/api/index.ts'), indexSaved)
  ok(a.checkOf().ok, 'putting them back makes check green')

  // Over HTTP: a visitor browses, a member borrows up to 3, an overdue loan is on the list.
  const port = await freePort()
  await startServer({}, { cwd: a.dir, port })
  try {
    const boss = session(port)
    await boss('POST', '/auth/setup', { email: 'boss@library.test', password: 'secret123', name: 'Boss' })
    const tools = []
    for (const [name, copies] of [['Drill', 2], ['Saw', 1], ['Ladder', 1], ['Rake', 1], ['Sander', 1]]) tools.push((await boss('POST', '/tools', { name, category: 'hand', copies, notes: 'staff only note', supplier: 'Acme' })).body)
    const member = (await boss('POST', '/members', { name: 'Ann', email: 'ann@library.test' })).body
    const lend = (tool, dueOn) => boss('POST', '/loans', { toolId: tool.id, memberId: member.id, dueOn })
    const lent = [await lend(tools[0], dayFrom(-3)), await lend(tools[1], dayFrom(7)), await lend(tools[2], dayFrom(7))]
    const fourth = await lend(tools[3], dayFrom(7))
    ok(lent.every((r) => r.status === 200) && fourth.status === 409 && fourth.body.error === 'out cannot go above 3', `a member borrows 3 tools; the 4th answers 409 (${JSON.stringify([lent.map((r) => r.status), fourth.body])})`)
    const visitor = session(port)
    const list = await visitor('GET', '/catalog/tools?q=Dr')
    const drill = list.body.rows?.[0]
    ok(list.status === 200 && list.body.total === 1 && drill?.name === 'Drill' && drill.available === 1 && !JSON.stringify(list.body).includes('staff only') && !('supplier' in drill), `a visitor finds the drill in the catalog: 1 of 2 available, no notes or supplier (${JSON.stringify(list.body)})`)
    ok((await visitor('GET', `/catalog/tools/${tools[1].id}`)).body.available === 0 && (await visitor('GET', '/tools')).status === 401, 'the saw is out (available 0); the staff list still needs a sign-in')
    const overdue = await boss('GET', '/loans/views/overdue')
    const soon = await boss('GET', '/loans?dueOnWithin=7d')
    ok(overdue.status === 200 && overdue.body.total === 1 && overdue.body.rows[0].toolId === tools[0].id && soon.body.total === 2, `the overdue view holds the drill due 3 days ago; ?dueOnWithin=7d the two due in a week (${JSON.stringify([overdue.body.total, soon.body.total])})`)
  } finally {
    await stopServer()
  }
  const tried = a.run('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed') && tried.stdout.includes('view loans/overdue') && tried.stdout.includes('catalog /#/library'), `try passes and calls the view and the catalog (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}

async function gardenSection() {
  // A community garden: a yearly fee and hours worked this year per member, a summary page members see of themselves,
  // a 'behind' view (fewer than 10 hours this year, or the fee unpaid).
  const a = scratchApp('garden')
  ok(a.created, 'create an app for a community garden')
  const steps = [
    ['add', 'entity', 'members', 'name:text:required', 'email:email', 'plot:text'],
    ['add', 'entity', 'shifts', 'member:ref:members:required', 'hours:int:required', 'workedOn:date:required'],
    ['add', 'entity', 'fees', 'member:ref:members:required', 'amount:money:required', 'note:text', '--ledger', '--kind', 'charge,payment'],
    ['add', 'total', 'members.hoursThisYear', 'sum:shifts.hours', '--period', 'year'],
    ['add', 'total', 'members.owed', 'sum:fees.amount'],
    ['add', 'total', 'members.chargedThisYear', 'count:fees', '--where', 'kind=charge', '--period', 'year'],
    ['add', 'accounts', 'gardener', '--record', 'members', '--sees', 'shifts'],
    ['add', 'view', 'members', 'behind', '--where', 'hoursThisYear<10', '--title', 'Behind on hours'],
    ['add', 'view', 'members', 'unpaid', '--where', 'owed>0'],
    ['add', 'job', 'yearlyFee', '--every', '1mo', '--day', '1'],
  ].map((args) => a.run(...args))
  ok(steps.every((r) => r.status === 0), `members, shifts, fees, hours this year, money owed, fees charged this year, gardener accounts, two views, a job (${steps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const totals = readFileSync(a.file('app/db/totals.ts'), 'utf8')
  const cabinet = readFileSync(a.file('app/api/gardener.ts'), 'utf8')
  ok(
    totals.includes("export const memberHoursThisYear = () => sql<number>") && totals.includes("inPeriod(shifts.workedOn, 'year')") && totals.includes("inPeriod(fees.createdAt, 'year', true)") &&
      cabinet.includes('hoursThisYear: memberHoursThisYear(),') && cabinet.includes('owed: memberOwed,') && cabinet.includes("where(mine(c.get('account'), members.id))") &&
      readFileSync(a.file('app/ui/pages/GardenerSummary.tsx'), 'utf8').includes("{ label: t('Owed'), value: money(r.owed) },"),
    'a total over this year is a function of today; the gardener summary selects the totals of their own member only',
  )
  const green = a.checkOf()
  ok(green.ok && green.tests?.failed === 0 && green.probe?.accounts?.includes('gardener'), `check is green with the totals, the summary, the views (${a.brief(green)})`)
  const late = a.run('add', 'total', 'members.shiftsThisMonth', 'count:shifts', '--period', 'month')
  ok(late.status === 0 && late.stdout.includes('gardener accounts see it on /#/gardener/summary') && readFileSync(a.file('app/api/gardener.ts'), 'utf8').includes('shiftsThisMonth: memberShiftsThisMonth(),'), `a total added later shows on the gardener summary too (${late.stdout.trim().split('\n').slice(0, 4).join(' | ')})`)

  // Broken on purpose: the summary reads any member, not the account's own.
  const saved = edit(a.file('app/api/gardener.ts'), "where(mine(c.get('account'), members.id))", 'where(eq(members.id, members.id))')
  const leak = a.checkOf()
  ok(!leak.ok && leak.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/gardener.ts' && e.message.includes('GET /gardener/summary')), `check fails when the summary hands a gardener another member's record (${a.brief(leak)})`)
  writeFileSync(a.file('app/api/gardener.ts'), saved)
  ok(a.checkOf().ok, 'putting it back makes check green')

  const port = await freePort()
  await startServer({}, { cwd: a.dir, port })
  try {
    const boss = session(port)
    await boss('POST', '/auth/setup', { email: 'boss@garden.test', password: 'secret123', name: 'Boss' })
    const ann = (await boss('POST', '/members', { name: 'Ann', email: 'ann@garden.test', plot: 'A1' })).body
    const bob = (await boss('POST', '/members', { name: 'Bob', email: 'bob@garden.test', plot: 'B2' })).body
    const lastYear = `${new Date().getUTCFullYear() - 1}-06-01`
    for (const [m, hours, workedOn] of [[ann, 6, dayFrom(0)], [ann, 6, dayFrom(0)], [bob, 4, dayFrom(0)], [bob, 20, lastYear]]) await boss('POST', '/shifts', { memberId: m.id, hours, workedOn })
    await boss('POST', '/fees', { memberId: ann.id, amountCents: 5000, kind: 'charge' })
    await boss('POST', '/fees', { memberId: ann.id, amountCents: 5000, kind: 'payment' })
    await boss('POST', '/fees', { memberId: bob.id, amountCents: 5000, kind: 'charge' })
    const one = (await boss('GET', `/members/${bob.id}`)).body
    ok(one.hoursThisYear === 4 && one.owed === 5000 && one.chargedThisYear === 1, `Bob: 4 hours this year (last year's 20 do not count), owes 50.00, one fee charged this year (${JSON.stringify(one)})`)
    const behind = (await boss('GET', '/members/views/behind')).body.rows.map((r) => r.name)
    const unpaid = (await boss('GET', '/members/views/unpaid')).body.rows.map((r) => r.name)
    ok(JSON.stringify(behind) === '["Bob"]' && JSON.stringify(unpaid) === '["Bob"]', `Bob is behind on hours and unpaid, Ann neither (${JSON.stringify({ behind, unpaid })})`)
    const invite = await boss('POST', '/gardener-access', { memberId: ann.id, email: 'ann@garden.test', name: 'Ann' })
    const token = String(invite.body?.link ?? '').split('/').pop()
    const gardener = session(port)
    const joined = await gardener('POST', '/gardener-auth/join', { token, password: 'secret-123' })
    const mine = await gardener('GET', '/gardener/summary')
    ok(joined.status === 200 && mine.status === 200 && mine.body.id === ann.id && mine.body.hoursThisYear === 12 && mine.body.owed === 0 && !('plot' in mine.body), `Ann signs in and sees her own summary: 12 hours this year, nothing owed (${JSON.stringify(mine.body)})`)
  } finally {
    await stopServer()
  }
  const tried = a.run('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed') && tried.stdout.includes('view members/behind'), `try passes with the views and the gardener summary (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}

async function certificatesSection() {
  // Certifications that expire: a view of the ones expiring within 30 days, a list filter for the same, and a reminder
  // after the expiry while nobody renewed them.
  const a = scratchApp('certs')
  ok(a.created, 'create an app for certifications')
  const steps = [
    ['add', 'entity', 'employees', 'name:text:required', 'email:email'],
    ['add', 'entity', 'certificates', 'title:text:required', 'employee:ref:employees:required', 'expiresOn:date:required', 'renewedOn:date'],
    ['add', 'view', 'certificates', 'expiring', '--where', 'expiresOn>=today', '--where', 'expiresOn<=today+30d', '--title', 'Expiring in 30 days'],
    ['add', 'view', 'certificates', 'expired', '--where', 'expiresOn<today', '--where', 'renewedOn=none'],
    ['add', 'reminder', 'certificates.expiresOn', '--after', '1d', '--to', 'employee', '--when', 'renewedOn=none'],
  ].map((args) => a.run(...args))
  ok(steps.every((r) => r.status === 0), `employees, certificates, two views, a reminder after expiry (${steps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const test = readFileSync(a.file('app/test/certificates-view-expiring.test.ts'), 'utf8')
  ok(test.includes('a value that meets both, and for each one a value that misses only it') && readFileSync(a.file('app/jobs/certificatesExpiresOnAfter1d.ts'), 'utf8').includes('isNull(certificates.renewedOn)'), 'the view test finds a day inside the 30 days and one past each end; the reminder waits while renewedOn is empty')
  const green = a.checkOf()
  ok(green.ok && green.tests?.failed === 0, `check is green (${a.brief(green)})`)
  const port = await freePort()
  await startServer({}, { cwd: a.dir, port })
  try {
    const boss = session(port)
    await boss('POST', '/auth/setup', { email: 'boss@certs.test', password: 'secret123', name: 'Boss' })
    const person = (await boss('POST', '/employees', { name: 'Ann', email: 'ann@certs.test' })).body
    const made = {}
    for (const [title, days] of [['First aid', 10], ['Forklift', 40], ['Welding', -5], ['Today', 0], ['Edge', 30]]) made[title] = (await boss('POST', '/certificates', { title, employeeId: person.id, expiresOn: dayFrom(days) })).body
    const names = async (path) => (await boss('GET', path)).body.rows.map((r) => r.title).sort()
    const expiring = await names('/certificates/views/expiring')
    const within = await names('/certificates?expiresOnWithin=30d')
    const expired = await names('/certificates/views/expired')
    const past = await names('/certificates?overdue=expiresOn')
    ok(JSON.stringify(expiring) === '["Edge","First aid","Today"]' && JSON.stringify(within) === JSON.stringify(expiring) && JSON.stringify(expired) === '["Welding"]' && JSON.stringify(past) === '["Welding"]', `expiring within 30 days: today, in 10 and in 30 days; not in 40, not 5 days ago (${JSON.stringify({ expiring, within, expired, past })})`)
    await boss('PATCH', `/certificates/${made.Welding.id}`, { renewedOn: dayFrom(0) })
    ok(JSON.stringify(await names('/certificates/views/expired')) === '[]', 'a renewed certificate leaves the expired view')
    ok((await boss('GET', '/certificates?expiresOnBefore=soon')).status === 400, 'a date word the list does not know answers 400')
  } finally {
    await stopServer()
  }
}

// ---- add classes: a yoga studio (12 places, weekly series, public schedule, a race for the last place, the waitlist, the cancel
// link) and a dance academy (parent accounts, teachers who mark attendance for a whole class); the rules broken on purpose ----
async function classesSection() {
  const y = scratchApp('yoga')
  ok(y.created, 'create an app for a yoga studio')
  const help = spawnSync('node', [CLI, 'help', 'classes'], { encoding: 'utf8' })
  const agents = readFileSync(y.file('AGENTS.md'), 'utf8')
  ok(
    help.status === 0 && ['add classes classes --capacity 12', 'IMMEDIATE transaction', 'teachesOnly', 'add reminder <singular>Enrollments.startsAt'].every((x) => help.stdout.includes(x)) && agents.includes('`add classes`') && agents.includes('crmrails help booking|classes') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES,
    `crmrails help classes prints the recipe; AGENTS.md points to it in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  const owned = y.run('add', 'entity', 'clients', 'name:text:required')
  const refused = [
    y.run('add', 'classes', 'classes', '--repeat', 'daily'),
    y.run('add', 'classes', 'classes', '--teacher', 'clients'),
    y.run('add', 'classes', 'classes', '--accounts', 'member'),
    y.run('add', 'classes', 'classes', '--path', 'yoga'),
    y.run('add', 'classes', 'classes', '--capacity', '0'),
  ]
  ok(
    owned.status === 0 && refused.every((r) => r.status !== 0) && ['only weekly', 'must be --shared', 'make them first', 'add --public', 'places from 1'].every((x, i) => refused[i].stderr.includes(x)) && !existsSync(y.file('app/api/classes.ts')),
    `add classes refuses a daily repeat, an owned teacher table, unknown accounts, --path without --public, 0 places (${refused.map((r) => r.stderr.trim().split('\n')[0]).join(' | ')})`,
  )
  const made = y.run('add', 'classes', 'classes', '--capacity', '12', '--teacher', 'ref:users', '--repeat', 'weekly', '--waitlist', '--public')
  const reminder = y.run('add', 'reminder', 'classEnrollments.startsAt', '--before', '1d', '--to', 'email', '--when', 'status=enrolled')
  const cfg = JSON.parse(readFileSync(y.file('crmrails.json'), 'utf8')).classes?.classes
  const dbText = readFileSync(y.file('app/db/classes.ts'), 'utf8')
  ok(
    made.status === 0 &&
      ['POST /api/schedule (5 per 10 min', 'PUT /api/classes/:id/attendance', '/#/schedule/spot/<token>', 'app/jobs/classSeriesAhead.ts', 'marked // crmrails:team-edit'].every((x) => made.stdout.includes(x)) &&
      cfg?.enrollments === 'classEnrollments' && cfg.capacity === 12 && cfg.teacher === 'users' && cfg.waitlist === true && cfg.path === 'schedule' && cfg.series === 'classSeries' &&
      dbText.startsWith('// crmrails:team-edit: classes, class_enrollments, class_series\n// crmrails:public-read: classes') &&
      reminder.status === 0,
    `add classes writes the yoga studio, records it in crmrails.json, marks the tables; add reminder takes the places table (${(made.stderr + reminder.stderr).trim()})`,
  )
  const noTenants = y.run('add', 'tenants')
  ok(noTenants.status !== 0 && noTenants.stderr.includes('classes'), `add tenants refuses an app with classes (their tables have no orgId) (${noTenants.stderr.trim().slice(0, 160)})`)
  const green = y.checkOf()
  ok(green.ok && green.tests.failed === 0 && green.tests.passed >= 12 && green.probe?.classes?.includes('classes') && green.probe?.shared?.includes('class_enrollments'), `check is green: the generated tests pass, teachers and visitors are probed (${y.brief(green)} ${JSON.stringify(green.tests)})`)

  // Break the rules on purpose.
  const rules = y.file('app/api/_classes.ts')
  const full = edit(rules, '    if ((await enrolledIn(tx, row.id)) >= row.capacity) {', '    if ((await enrolledIn(tx, row.id)) >= row.capacity + 1000) {')
  const overbooked = y.checkOf()
  ok(overbooked.errors.some((e) => e.check === 'tests' && e.file?.includes('classes.test.ts') && e.message.includes('race for the last place')), `without the count of places the race test fails the check (${y.brief(overbooked)})`)
  writeFileSync(rules, full)
  const testFile = y.file('app/test/classes.test.ts')
  const tests = readFileSync(testFile, 'utf8')
  rmSync(testFile)
  edit(rules, '  return only ? inArray(classes.teacherId, only) : undefined', '  return only ? undefined : undefined')
  const open = y.checkOf()
  writeFileSync(rules, full)
  ok(
    ['GET /classes showed teacher B a class of teacher A', 'GET /classes/:id showed teacher B a class of teacher A and the people in it', 'PATCH /classes/:id let teacher B', 'POST /classes/:id/enrollments let teacher B'].every((m) => open.errors.some((e) => e.check === 'classes' && e.file === 'app/api/classes.ts' && e.message.includes(m))),
    `a teacher filter left out is caught by the probe alone, tests removed (${y.brief(open)})`,
  )
  const pub = y.file('app/api/schedule.ts')
  const pubText = edit(pub, "import { rateLimit } from './_guard'", "import { db } from '../db/client'\nimport { classEnrollments } from '../db/schema'\nimport { rateLimit } from './_guard'")
  edit(pub, '    const rows = await openClasses(from)', '    const people = await db.select({ name: classEnrollments.name }).from(classEnrollments)\n    const rows = (await openClasses(from)).map((r) => ({ ...r, people }))')
  const leaked = y.checkOf()
  writeFileSync(pub, pubText)
  writeFileSync(testFile, tests)
  ok(leaked.errors.some((e) => e.check === 'classes' && e.file === 'app/api/schedule.ts' && e.message.includes('public GET /schedule showed a visitor the name')), `a public schedule that lists the people is caught by the probe alone (${y.brief(leaked)})`)
  const tried = y.run('try')
  ok(tried.status === 0 && tried.stdout.includes('✓ classes classes: two people race for the last place: one gets it, the other waits') && tried.stdout.trim().endsWith('all passed'), `try races two visitors for the last place, cancels by the link, marks attendance, keeps a teacher to their classes (${tried.stdout.trim().split('\n').filter((l) => l.includes('classes') || l.startsWith('✗')).join(' | ')})`)

  // Over HTTP: a weekly Vinyasa class of 12, 11 places taken at the desk, two visitors race for the last one.
  const port = await freePort()
  await startServer({}, { cwd: y.dir, port })
  try {
    const admin = session(port)
    const tina = session(port)
    const desk = session(port)
    ok((await admin('POST', '/auth/setup', { email: 'owner@yoga.test', password: 'secret123', name: 'Owner' })).status === 200, 'yoga: the first account')
    for (const [who, email] of [
      [tina, 'tina@yoga.test'],
      [desk, 'dan@yoga.test'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], port })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const tinaId = (await tina('GET', '/auth/me')).body.user.id
    const today = new Date().toISOString().slice(0, 10)
    const weekday = ((new Date(Date.now() + 2 * 86400_000).getUTCDay() + 6) % 7) + 1
    const series = await admin('POST', '/classes/series', { title: 'Vinyasa', weekday, time: '18:00', minutes: 60, teacherId: tinaId, from: today })
    const schedule = async () => (await session(port)('GET', `/schedule?from=${today}`)).body
    const first = (await schedule()).classes?.find((r) => r.title === 'Vinyasa')
    ok(series.status === 200 && series.body.made >= 8 && series.body.capacity === 12 && first?.left === 12 && first.time === '18:00', `a weekly series makes 8+ weeks of Vinyasa at 18:00 with 12 places; the public schedule shows it (${JSON.stringify(series.body).slice(0, 160)} ${JSON.stringify(first)})`)
    for (let i = 1; i <= 11; i++) await desk('POST', `/classes/${first.id}/enrollments`, { name: `Member ${i}`, email: `member-${i}@yoga.test` })
    const ann = session(port)
    const bob = session(port)
    const race = await Promise.all([ann('POST', '/schedule', { classId: first.id, name: 'Ann Secret', email: 'ann@yoga.test' }), bob('POST', '/schedule', { classId: first.id, name: 'Bob Secret', email: 'bob@yoga.test' })])
    const after = (await schedule()).classes.find((r) => r.id === first.id)
    ok(race.every((r) => r.status === 200) && race.map((r) => r.body.status).sort().join() === 'enrolled,waitlist' && after.left === 0 && after.full === true && !JSON.stringify(await schedule()).includes('Secret'), `two visitors race for the last of 12 places: one gets it, the other is on the waitlist; the schedule shows it full and no names (${race.map((r) => JSON.stringify(r.body.status)).join(' ')})`)
    ok((await ann('POST', '/schedule', { classId: first.id, name: 'Ann Again', email: 'ANN@yoga.test' })).status === 409, 'the same e-mail cannot take a second place in one class')
    const winner = race.find((r) => r.body.status === 'enrolled')
    const waiting = race.find((r) => r.body.status === 'waitlist')
    const tokenOf = (r) => r.body.link.split('/').pop()
    const cancelled = await session(port)('POST', `/schedule/spot/${tokenOf(winner)}/cancel`)
    const movedUp = await session(port)('GET', `/schedule/spot/${tokenOf(waiting)}`)
    ok(cancelled.status === 200 && cancelled.body.status === 'cancelled' && movedUp.body.status === 'enrolled' && (await session(port)('GET', '/schedule/spot/not-a-token')).status === 404, `the winner cancels by the private link; the one on the waitlist moves up (${JSON.stringify(movedUp.body)})`)
    const lone = (await admin('POST', '/classes', { title: 'Workshop', startsAt: new Date(Date.now() + 3 * 86400_000).toISOString(), minutes: 120 })).body
    const tinaSees = (await tina('GET', `/classes?from=${today}&to=${new Date(Date.now() + 6 * 86400_000).toISOString().slice(0, 10)}`)).body
    const deskSees = (await desk('GET', `/classes?from=${today}&to=${new Date(Date.now() + 6 * 86400_000).toISOString().slice(0, 10)}`)).body
    ok(tinaSees.mine?.[0] === tinaId && tinaSees.classes.every((r) => r.teacherId === tinaId) && !tinaSees.classes.some((r) => r.id === lone.id) && (await tina('GET', `/classes/${lone.id}`)).status === 404 && deskSees.classes.some((r) => r.id === lone.id), 'Tina, a teacher, sees only her classes; the front desk sees the workshop too')
    const soon = (await admin('POST', '/classes', { title: 'Lunch flow', startsAt: new Date(Date.now() + 10 * 60_000).toISOString(), minutes: 45, teacherId: tinaId })).body
    for (const n of [1, 2, 3]) await desk('POST', `/classes/${soon.id}/enrollments`, { name: `Lunch ${n}` })
    const roster = (await tina('GET', `/classes/${soon.id}`)).body.people
    const marked = await tina('PUT', `/classes/${soon.id}/attendance`, { marks: roster.map((p, i) => ({ id: p.id, attendance: i === 2 ? 'absent' : 'present' })) })
    ok(marked.status === 200 && marked.body.people.map((p) => p.attendance).join() === 'present,present,absent', `the teacher marks attendance for the whole class at once (${JSON.stringify(marked.body).slice(0, 200)})`)
  } finally {
    await stopServer()
  }

  // A dance academy: teachers with sign-ins, dancers with parent accounts, lessons of 8 places.
  const d = scratchApp('dance')
  ok(d.created, 'create an app for a dance academy')
  const steps = [
    d.run('add', 'entity', 'teachers', 'name:text:required', 'user:ref:users', '--shared'),
    d.run('add', 'entity', 'dancers', 'name:text:required'),
    d.run('add', 'accounts', 'parent', '--record', 'dancers', '--reads', 'teachers'),
    d.run('add', 'classes', 'lessons', '--capacity', '8', '--teacher', 'teachers', '--accounts', 'parent'),
  ]
  ok(steps.every((r) => r.status === 0) && steps[3].stdout.includes('GET POST /api/parent-lessons/lessonEnrollments'), `teachers, dancers, parent accounts and lessons (${steps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const dGreen = d.checkOf()
  ok(dGreen.ok && dGreen.tests.failed === 0 && dGreen.probe?.accounts?.includes('parent') && dGreen.probe?.classes?.includes('lessons') && !dGreen.warnings.some((w) => w.check === 'accounts'), `check is green: parents and teachers are probed (${d.brief(dGreen)} ${JSON.stringify(dGreen.warnings.map((w) => w.message))})`)
  const accFile = d.file('app/api/parent-lessons.ts')
  const accText = edit(accFile, ".where(and(eq(lessonEnrollments.id, Number(c.req.param('id'))), mine(c.get('account'), lessonEnrollments.dancerId)))", ".where(eq(lessonEnrollments.id, Number(c.req.param('id'))))")
  const lessonTests = d.file('app/test/lessons.test.ts')
  const lessonTestText = readFileSync(lessonTests, 'utf8')
  rmSync(lessonTests)
  const stolen = d.checkOf()
  writeFileSync(accFile, accText)
  writeFileSync(lessonTests, lessonTestText)
  ok(stolen.errors.some((e) => e.check === 'accounts' && e.file === 'app/api/parent-lessons.ts' && e.message.includes('POST /parent-lessons/lessonEnrollments/:id/cancel let parent B change a row of another parent')), `a parent who can cancel another family's place is caught by the probe alone (${d.brief(stolen)})`)
  const dTried = d.run('try')
  ok(dTried.status === 0 && dTried.stdout.includes('✓ classes lessons:') && dTried.stdout.includes('parent accounts take places for their own record') && dTried.stdout.trim().endsWith('all passed'), `try on the academy: the race, attendance by the teacher, parents kept to their own places (${dTried.stdout.trim().split('\n').filter((l) => l.includes('lessons') || l.startsWith('✗')).join(' | ')})`)

  const dport = await freePort()
  await startServer({}, { cwd: d.dir, port: dport })
  try {
    const admin = session(dport)
    const tina = session(dport)
    const olga = session(dport)
    await admin('POST', '/auth/setup', { email: 'head@dance.test', password: 'secret123', name: 'Head' })
    const teacherRows = []
    for (const [who, email, name] of [
      [tina, 'tina@dance.test', 'Tina'],
      [olga, 'olga@dance.test', 'Olga'],
    ]) {
      await addPerson(admin, { email, name, port: dport })
      await who('POST', '/auth/login', { email, password: 'secret123' })
      const userId = (await who('GET', '/auth/me')).body.user.id
      teacherRows.push((await admin('POST', '/teachers', { name, userId })).body)
    }
    const [tinaRow, olgaRow] = teacherRows
    const parents = []
    for (const name of ['Mia', 'Leo']) {
      const dancer = (await admin('POST', '/dancers', { name })).body
      const parent = session(dport)
      const sent = await admin('POST', '/parent-access', { dancerId: dancer.id, email: `parent-of-${name.toLowerCase()}@dance.test`, name: `Parent of ${name}` })
      await parent('POST', '/parent-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })
      parents.push({ parent, dancer })
    }
    const [p1, p2] = parents
    const lesson = (await admin('POST', '/lessons', { title: 'Ballet, level 1', startsAt: new Date(Date.now() + 10 * 60_000).toISOString(), minutes: 60, teacherId: tinaRow.id })).body
    const seen = (await p1.parent('GET', '/parent-lessons/lessons')).body.lessons?.find((r) => r.id === lesson.id)
    const mine = await p1.parent('POST', '/parent-lessons/lessonEnrollments', { lessonId: lesson.id, dancerId: p2.dancer.id })
    const theirs = await p2.parent('POST', '/parent-lessons/lessonEnrollments', { lessonId: lesson.id })
    const p2List = (await p2.parent('GET', '/parent-lessons/lessonEnrollments')).body.rows
    ok(seen?.left === 8 && mine.status === 200 && theirs.status === 200 && p2List.length === 1 && p2List[0].id === theirs.body.id && (await p2.parent('POST', `/parent-lessons/lessonEnrollments/${mine.body.id}/cancel`)).status === 404, `two parents take places for their own dancers; one sees only their own and cannot cancel the other's (${JSON.stringify(p2List)})`)
    const roster = await tina('GET', `/lessons/${lesson.id}`)
    ok(roster.status === 200 && roster.body.people.map((p) => p.name).sort().join() === 'Leo,Mia' && roster.body.people.every((p) => p.dancerId !== null), `Tina sees her lesson with Mia and Leo, each tied to their dancer (${JSON.stringify(roster.body.people?.map((p) => [p.name, p.dancerId]))})`)
    ok((await olga('GET', `/lessons/${lesson.id}`)).status === 404 && (await olga('PUT', `/lessons/${lesson.id}/attendance`, { marks: [{ id: mine.body.id, attendance: 'absent' }] })).status === 404, 'Olga, another teacher, neither sees the lesson nor marks its attendance')
    const marks = roster.body.people.map((p) => ({ id: p.id, attendance: p.name === 'Mia' ? 'present' : 'absent' }))
    const marked = await tina('PUT', `/lessons/${lesson.id}/attendance`, { marks })
    ok(marked.status === 200 && marked.body.people.map((p) => `${p.name}:${p.attendance}`).sort().join() === 'Leo:absent,Mia:present', `Tina marks the whole lesson at once (${JSON.stringify(marked.body.people?.map((p) => p.attendance))})`)
    const parentView = (await p1.parent('GET', '/parent-lessons/lessonEnrollments')).body.rows
    ok(parentView.length === 1 && parentView[0].attendance === 'present' && !JSON.stringify(parentView).includes('Leo'), 'the parent of Mia sees her place and attendance, nothing of Leo')
    ok(olgaRow.id !== tinaRow.id, 'two teachers in the academy')
  } finally {
    await stopServer()
  }
}

/**
 * Payments (crmrails add payments): a dance school charging monthly fees per family (parents pay their own), a class pack
 * of 10 used up by visits, an invoice paid by a public link; check catches each payment rule broken on purpose; then over
 * HTTP with Stripe as the provider, its API played by a local fake and its webhooks signed here.
 */
async function paymentsSection() {
  const base = join(work, 'pay')
  mkdirSync(base, { recursive: true })
  const papp = join(base, 'app')
  const pcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: papp, encoding: 'utf8' })
  const checkOf = (r = pcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`)).slice(0, 700)
  const broken = (edits) => {
    const originals = edits.map(([rel, from, to]) => [join(papp, rel), edit(join(papp, rel), from, to)])
    try {
      return checkOf()
    } finally {
      for (const [path, text] of originals.reverse()) writeFileSync(path, text)
    }
  }

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for payments')
  const agents = readFileSync(join(papp, 'AGENTS.md'), 'utf8')
  const help = pcli('help', 'payments')
  ok(
    help.status === 0 && ['add payments packs --kind package --uses visits', 'verifyWebhook', 'app/api/_pay-<name>.ts', 'STRIPE_WEBHOOK_SECRET', 'useFakeProvider'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'payments') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES,
    `crmrails help payments prints the recipe and how to write an adapter; AGENTS.md points to it in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  const adds = [
    pcli('add', 'entity', 'families', 'name:text:required'),
    pcli('add', 'entity', 'memberships', 'student:text:required', 'fee:money:required', 'family:ref:families:required'),
    pcli('add', 'entity', 'lessons', 'topic:text:required', 'price:money:required', 'family:ref:families:required'),
    pcli('add', 'accounts', 'parent', '--record', 'families', '--sees', 'memberships', '--sees', 'lessons'),
    pcli('add', 'entity', 'clients', 'name:text:required'),
    pcli('add', 'entity', 'packs', 'client:ref:clients:required', 'classes:int:required', 'price:money:required'),
    pcli('add', 'entity', 'visits', 'day:date:required', 'client:ref:clients:required'),
    pcli('add', 'entity', 'invoices', 'title:text:required', 'amount:money:required', 'client:ref:clients'),
  ]
  ok(adds.every((r) => r.status === 0), `entities and parent accounts for payments (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const refusals = [
    [pcli('add', 'payments', 'nope'), 'no entity nope'],
    [pcli('add', 'payments', 'families'), 'has none'],
    [pcli('add', 'payments', 'memberships', '--for', 'teacher'), 'no accounts of kind teacher'],
    [pcli('add', 'payments', 'invoices', '--for', 'parent'), 'parent accounts do not see invoices'],
    [pcli('add', 'payments', 'invoices', '--kind', 'package'), 'needs a required link'],
  ]
  ok(refusals.every(([r, text]) => r.status !== 0 && r.stderr.includes(text)) && !existsSync(join(papp, 'app', 'api', '_billing.ts')), `add payments refuses what cannot work, before writing anything (${refusals.map(([r]) => r.stderr.trim()).join(' | ')})`)

  const monthly = pcli('add', 'payments', 'memberships', '--amount', 'fee', '--for', 'parent', '--kind', 'subscription')
  const pack = pcli('add', 'payments', 'packs', '--kind', 'package', '--uses', 'visits')
  const invoice = pcli('add', 'payments', 'invoices')
  const lessonsPay = pcli('add', 'payments', 'lessons', '--for', 'parent')
  const file = (rel) => readFileSync(join(papp, rel), 'utf8')
  ok(
    [monthly, pack, invoice, lessonsPay].every((r) => r.status === 0) &&
      file('app/jobs/index.ts').includes('membershipsCharges') &&
      file('app/api/visits.ts').includes('takePackCredit(tx, row.clientId') &&
      file('app/ui/pages/InvoiceCard.tsx').includes("<PaymentsTab table='invoices'") &&
      file('app/api/_payable.ts').includes("payer: { kind: 'parent', key: 'familyId', link: memberships.familyId }") &&
      existsSync(join(papp, 'app', 'api', 'parent-payments.ts')),
    `add payments: monthly fees paid by parents, a class pack used by visits, invoices; a tab on each record page (${[monthly, pack, invoice].map((r) => (r.stderr || r.stdout.split('\n')[0]).trim()).join(' | ')})`,
  )
  // A role that reads invoices but has no payments line in app/rights.ts: the payments router refuses it (allow('payments')).
  ok(pcli('add', 'role', 'clerk', '--can', 'invoices:read:all').status === 0 && file('app/api/payments.ts').includes(".use('*', requireUser, allow('payments'))"), 'a clerk who reads invoices, with no payments rights; the payments router answers through allow()')
  const green = checkOf()
  ok(green.ok && ['memberships', 'packs', 'invoices'].every((t) => green.probe.payments?.includes(t)) && green.tests.failed === 0 && green.probe.accounts?.includes('parent'), `check is green; the payments probe ran on every payable table (${brief(green)} ${JSON.stringify(green.probe?.payments)} ${JSON.stringify(green.warnings).slice(0, 300)})`)
  const tried = pcli('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed'), `try passes with payments, the visits taking credits (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)

  // Each rule broken on purpose: check must fail on it.
  const cases = [
    [
      'the amount comes from the request',
      [['app/api/payments.ts', "const payment = await livePayment(c.get('user'), Number(c.req.param('id')))\n    return c.json(await startPayment(", "const payment = { ...(await livePayment(c.get('user'), Number(c.req.param('id')))), amountCents: Number(((await c.req.json()) as { amountCents?: number }).amountCents ?? 0) }\n    return c.json(await startPayment("]],
      /asked the provider for 1 /,
    ],
    ['the Stripe webhook is not checked for a signature', [['app/api/_payments.ts', "if (!verifyStripeSignature(req.headers.get('stripe-signature') ?? '', rawBody, env('STRIPE_WEBHOOK_SECRET'))) return null", '']], /as stripe with (no|a wrong) signature changed/],
    [
      'a repeated webhook is counted again',
      [
        ['app/api/_billing.ts', 'const key = r.eventId ?? `${r.paymentId}:${r.status}:${r.amountCents}`', 'const key = crypto.randomUUID()'],
        ['app/api/_billing.ts', ".set({ ...set, status: 'paid', paidAt: new Date(), problem: null })\n    .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))", ".set({ ...set, status: 'paid', paidAt: new Date(), problem: null })\n    .where(eq(payments.id, payment.id))"],
        ['app/api/_billing.ts', "if ((payment.status === 'paid' || payment.status === 'refunded') && payment.provider === provider && payment.providerId === r.paymentId) outcome = 'paid already'\n      else if (payment.status === 'paid' || payment.status === 'refunded') {", "if (Number('0')) outcome = 'paid already'\n      else if (Number('0')) {"],
      ],
      /delivered twice changed packCredits/,
    ],
    [
      'the page the payer comes back to marks the payment paid',
      [['app/api/pay.ts', 'export const payRoutes = new Hono()\n', "export const payRoutes = new Hono()\n  .get('/back/:token', rateLimit({ max: 30, windowSec: 60 }), async (c) => {\n    const p = await paymentByLink(c.req.param('token'))\n    if (c.req.query('status') === 'paid') await applyWebhook('stripe', { paymentId: 'back', ref: String(p.id), status: 'paid', amountCents: p.amountCents, currency: p.currency })\n    return c.json({ ok: true })\n  })\n"]],
      /GET \/pay\/back\/:token changed a payment/,
    ],
    ['a parent pays a charge of another family', [['app/api/parent-payments.ts', 'where(and(eq(payments.id, id), mine(account, payments.familyId), ofTheirRows(account)))', 'where(eq(payments.id, id))']], /let parent B start a payment/],
    ['a webhook with another amount marks the charge paid', [['app/api/_billing.ts', 'else if (r.amountCents !== payment.amountCents || r.currency.toUpperCase() !== payment.currency) {', 'else if (Number(r.amountCents) < 0) {']], /paid 1 \w+ instead of 4321/],
  ]
  // Before 0.10 the router had no allow(): a role without payments rights charged a row it reads and got the charge back.
  const openCharge = broken([['app/api/payments.ts', ".use('*', requireUser, allow('payments'))", ".use('*', requireUser)"]])
  ok(!openCharge.ok && openCharge.errors.some((e) => e.check === 'rights' && e.file === 'app/api/payments.ts' && /POST \/payments\/charge answers \d+ to the clerk role, which may not create payments/.test(e.message)), `check fails when the payments router lets a role without payments rights charge (${brief(openCharge)})`)
  for (const [what, edits, expect] of cases) {
    const c = broken(edits)
    ok(!c.ok && c.errors.some((e) => e.check === 'payments' && expect.test(e.message)), `check fails when ${what} (${brief(c)})`)
  }
  ok(checkOf().ok, 'check is green again after the broken cases are put back')

  // Apps of 0.9.1: crmrails upgrade gives them what a new app has, word for word: admins find the charges of deleted rows
  // (payments.ts, _billing.ts), a parent reaches a charge only while its row is their family's, and a membership moved to
  // another family takes its open charges along (parent-payments.ts, the PATCH of memberships).
  {
    const files = ['app/api/payments.ts', 'app/api/_billing.ts', 'app/api/_payments.ts', 'app/test/fake-pay.ts', 'app/api/parent-payments.ts', 'app/api/memberships.ts']
    const fresh = Object.fromEntries(files.map((f) => [f, file(f)]))
    const payerLine = "    // Linked to another family: its charges not started yet are now theirs to pay; one being paid stays with whoever started it (crmrails add payments --for parent).\n    if (data.familyId !== undefined) await db.update(payments).set({ familyId: row.familyId, linkHash: null }).where(and(eq(payments.paidTable, 'memberships'), eq(payments.paidId, row.id), inArray(payments.status, ['due', 'failed'])))\n"
    const payerLine092 = "    // Linked to another family: its open charges are now theirs to pay (crmrails add payments --for parent).\n    if (data.familyId !== undefined) await db.update(payments).set({ familyId: row.familyId, linkHash: null }).where(and(eq(payments.paidTable, 'memberships'), eq(payments.paidId, row.id), inArray(payments.status, ['due', 'pending', 'failed'])))\n"
    const diffOf = (list) => list.filter((f) => file(f) !== fresh[f]).map((f) => { const a = file(f).split('\n'), b = fresh[f].split('\n'), i = a.findIndex((l, n) => l !== b[n]); return ` ${f}:${i + 1} ${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])}` }).join('')
    const old = {
      'app/api/payments.ts': paymentsTs091(fresh['app/api/payments.ts']),
      'app/api/_billing.ts': billingTs091(billingTs092(fresh['app/api/_billing.ts'])),
      'app/api/_payments.ts': providersTs092(fresh['app/api/_payments.ts']),
      'app/test/fake-pay.ts': fakePayTs092(fresh['app/test/fake-pay.ts']),
      'app/api/parent-payments.ts': accountPaymentsTs091(accountPaymentsTs092(fresh['app/api/parent-payments.ts'], 'parent', 'familyId'), 'parent', 'familyId'),
      'app/api/memberships.ts': fresh['app/api/memberships.ts'].replace(payerLine, ''),
    }
    for (const f of files) writeFileSync(join(papp, f), old[f])
    const up = pcli('upgrade')
    const same = files.filter((f) => file(f) === fresh[f])
    const said = ['app/api/payments.ts: admins also find the charges whose row is gone', 'app/api/_billing.ts: a charge whose table is no longer payable can still be refunded', 'app/api/_billing.ts: Pay pressed again gives the checkout that is open', 'app/api/_payments.ts: providers may give an open checkout again', 'app/test/fake-pay.ts: the fake provider keeps its checkouts', 'app/api/parent-payments.ts: a parent reaches a charge only while its row is theirs', 'app/api/parent-payments.ts: a charge being paid stays with whoever started it', 'app/api/memberships.ts: a row linked to another family takes its charges not started yet to that parent']
    const has = [['app/api/payments.ts', 'function rowGone('], ['app/api/_billing.ts', 'export const entryOf'], ['app/api/parent-payments.ts', 'function ofTheirRows('], ['app/api/memberships.ts', payerLine]].every(([f, x]) => file(f).includes(x))
    ok(up.status === 0 && has && same.length === files.length && said.every((x) => up.stdout.includes(x)) && checkOf().ok, `crmrails upgrade brings a 0.9.1 app's payment routes, ledger, providers, test helper and PATCH to what a new app has, and says what it changed (${same.length}/${files.length} the same${diffOf(files)}; ${up.stdout.split('\n').filter((l) => l.startsWith('Changed')).join(' | ').slice(0, 900)}${up.stderr.slice(0, 200)})`)
    // An app of 0.9.2: one checkout per charge, a second payment noted, pay links of deleted rows, a charge being paid
    // left with its payer, paid charges kept in sight; each file as crmrails 0.9.2 wrote it.
    const old092 = {
      'app/api/_billing.ts': billingTs092(fresh['app/api/_billing.ts']),
      'app/api/_payments.ts': providersTs092(fresh['app/api/_payments.ts']),
      'app/test/fake-pay.ts': fakePayTs092(fresh['app/test/fake-pay.ts']),
      'app/api/parent-payments.ts': accountPaymentsTs092(fresh['app/api/parent-payments.ts'], 'parent', 'familyId'),
      'app/api/memberships.ts': fresh['app/api/memberships.ts'].replace(payerLine, payerLine092),
    }
    const files092 = Object.keys(old092)
    for (const f of files092) writeFileSync(join(papp, f), old092[f])
    const changed092 = files092.filter((f) => file(f) !== fresh[f])
    const up092 = pcli('upgrade')
    const said092 = ['app/api/_billing.ts: Pay pressed again gives the checkout that is open', 'app/api/_payments.ts: providers may give an open checkout again', 'app/test/fake-pay.ts: the fake provider keeps its checkouts', 'app/api/parent-payments.ts: a charge being paid stays with whoever started it', 'app/api/memberships.ts: a row linked to another family leaves a charge being paid with whoever started it']
    ok(changed092.length === files092.length && up092.status === 0 && files092.every((f) => file(f) === fresh[f]) && said092.every((x) => up092.stdout.includes(x)) && checkOf().ok, `crmrails upgrade brings a 0.9.2 app's ledger, providers, test helper, parent routes and PATCH to what a new app has (${changed092.length} downgraded;${diffOf(files092)} ${up092.stdout.split('\n').filter((l) => l.startsWith('Changed')).join(' | ').slice(0, 900)}${up092.stderr.slice(0, 200)})`)
    // Hand-edited: a 0.9.2 ledger whose startPayment was changed is left as it is, with what to do by hand.
    const hand092 = old092['app/api/_billing.ts'].replace("  if (provider.name !== 'manual') {\n    await db\n", "  if (provider.name !== 'manual' && started.paymentId) {\n    await db\n")
    writeFileSync(join(papp, 'app/api/_billing.ts'), hand092)
    const left092 = pcli('upgrade')
    ok(left092.status === 1 && file('app/api/_billing.ts') === hand092 && left092.stdout.includes('  by hand: app/api/_billing.ts: in startPayment, give the open checkout of a pending charge again'), `a hand-edited 0.9.2 _billing.ts is left as it is, with what to do by hand (${left092.status}; ${left092.stdout.split('\n').filter((l) => l.includes('_billing.ts')).join(' | ').slice(0, 300)})`)
    writeFileSync(join(papp, 'app/api/_billing.ts'), fresh['app/api/_billing.ts'])
    // A 0.9.0 payments.ts whose doc comment above visiblePayment was taken out: nothing is spliced at a guessed place.
    const handEdited = paymentsTs090(paymentsTs091(fresh['app/api/payments.ts'])).replace('/** Charge `id`, if this user may see it; else 404. */\n', '')
    writeFileSync(join(papp, 'app/api/payments.ts'), handEdited)
    const left = pcli('upgrade')
    ok(left.status === 1 && file('app/api/payments.ts') === handEdited && left.stdout.includes('  by hand: app/api/payments.ts: find a charge only if the caller also sees its row'), `a hand-edited payments.ts (no doc comment above visiblePayment) is left as it is, with what to do by hand (${left.status}; ${left.stdout.split('\n').filter((l) => l.includes('payments.ts')).join(' | ').slice(0, 400)})`)
    writeFileSync(join(papp, 'app/api/payments.ts'), fresh['app/api/payments.ts'])
  }

  // Over HTTP: Stripe as the provider, its API answered by a fake on this machine, its webhooks signed here.
  const { createServer: httpServer } = await import('node:http')
  const sessions = []
  // Checkout Sessions as Stripe keeps them: open until paid (state 'complete') or expired (by the app, or by the test).
  const state = new Map()
  const stripeApi = httpServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      const send = (code, body) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(body)))
      const one = req.url.match(/^\/v1\/checkout\/sessions\/(cs_test_\d+)(\/expire)?$/)
      if (one) {
        const [, id, expire] = one
        const s = sessions[Number(id.slice(8)) - 1]
        if (!s) return send(404, { error: { message: 'No such checkout.session' } })
        if (expire) {
          if (state.get(id) !== 'open') return send(400, { error: { message: `Only Checkout Sessions with a status in ["open"] can be expired; this one is ${state.get(id)}` } })
          state.set(id, 'expired')
          s.expired = true
        }
        return send(200, { id, status: state.get(id), url: state.get(id) === 'open' ? `https://checkout.stripe.test/${id}` : null, amount_total: Number(s.form['line_items[0][price_data][unit_amount]']), currency: s.form['line_items[0][price_data][currency]'], mode: s.form.mode })
      }
      const form = Object.fromEntries(new URLSearchParams(raw))
      sessions.push({ path: req.url, auth: req.headers.authorization, form })
      const id = `cs_test_${sessions.length}`
      state.set(id, 'open')
      send(200, { id, url: `https://checkout.stripe.test/${id}` })
    })
  })
  const SP = await freePort()
  await new Promise((r) => stripeApi.listen(SP, '127.0.0.1', r))
  const PPORT = await freePort()
  const WHSEC = 'whsec_smoke_test'
  const payEnv = { PAYMENTS_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_smoke', STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_API_URL: `http://127.0.0.1:${SP}`, APP_URL: `http://localhost:${PPORT}`, TRUST_PROXY: '1', PROBLEMS_QUIET: 'off' }
  const payDb = join(papp, 'data.db')
  // A time `secondsAgo` before now as SQL for a created_at column: epoch seconds in SQLite, a timestamptz in Postgres.
  const epochAt = (secondsAgo) => { const at = Math.floor(Date.now() / 1000) - secondsAgo; return PG ? `to_timestamp(${at})` : String(at) }
  const signatureRows = () => sqlite(payDb, "(db) => db.query(\"SELECT level, cause, count FROM errors WHERE kind = 'payment' ORDER BY id\").all()")
  const signatureMail = () => sqlite(payDb, "(db) => db.query(\"SELECT subject FROM mail_outbox WHERE subject LIKE 'A problem in the app%' OR subject LIKE 'Problems in the app%'\").all()")
  const settle = async (cond) => {
    for (let i = 0; i < 30 && !cond(); i++) await new Promise((r) => setTimeout(r, 100))
  }
  // The app's webhook secret is not the provider's (rotated at Stripe, or mistyped here): every webhook is refused, each
  // from another of Stripe's addresses, right after a start, when no address is known yet. Nothing was verified in the last
  // hour, so it is one error and the owner is told.
  await startServer({ ...payEnv, STRIPE_WEBHOOK_SECRET: 'whsec_before_rotation' }, { cwd: papp, port: PPORT })
  try {
    await session(PPORT)('POST', '/auth/setup', { email: 'boss@pay.test', password: 'secret123', name: 'Boss' })
    const rotated = []
    for (let i = 0; i < 6; i++) {
      const body = JSON.stringify({ id: `evt_rotated_${i}`, type: 'checkout.session.completed', data: { object: {} } })
      const t = Math.floor(Date.now() / 1000)
      rotated.push((await fetchAgain(`http://localhost:${PPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`, 'x-forwarded-for': `198.51.100.${20 + i}` }, body })).status)
    }
    await settle(() => signatureMail().length > 0)
    await new Promise((r) => setTimeout(r, 300))
    const rotatedSeen = { rows: signatureRows(), mail: signatureMail() }
    ok(
      rotated.every((st) => st === 400) && rotatedSeen.rows.some((r) => r.level === 'error' && r.cause === 'signature') && rotatedSeen.mail.length === 1 && rotatedSeen.mail[0].subject.includes('signature does not match'),
      `a webhook secret that is not the provider's refuses every webhook from any address after a fresh start, and reaches the owner as one error (${JSON.stringify(rotatedSeen)})`,
    )
  } finally {
    await stopServer()
  }
  sqlite(payDb, "(db) => { db.run('DELETE FROM errors'); db.run('DELETE FROM mail_outbox'); return true }")
  // TRUST_PROXY: the pay-link requests of the later cases come from addresses of their own (X-Forwarded-For), past the rate limit the earlier ones use up.
  await startServer(payEnv, { cwd: papp, port: PPORT })
  const hook = async (event, { secret = WHSEC, signature } = {}) => {
    const body = JSON.stringify(event)
    const t = Math.floor(Date.now() / 1000)
    const sig = signature ?? `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`
    const res = await fetchAgain(`http://localhost:${PPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'stripe-signature': sig } : {}) }, body })
    return res.status
  }
  let evt = 0
  const completed = (sessionId, ref, cents, extra = {}) => ({ id: `evt_smoke_${++evt}`, type: 'checkout.session.completed', data: { object: { id: sessionId, object: 'checkout.session', mode: 'payment', payment_status: 'paid', client_reference_id: String(ref), amount_total: cents, currency: 'usd', payment_intent: `pi_smoke_${sessionId}`, ...extra } } })
  try {
    const admin = session(PPORT)
    const m = session(PPORT)
    const m2 = session(PPORT)
    const visitor = session(PPORT)
    await admin('POST', '/auth/login', { email: 'boss@pay.test', password: 'secret123' })
    for (const [who, email] of [
      [m, 'mia@pay.test'],
      [m2, 'max@pay.test'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], port: PPORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const statusOf = async (id) => (await m('GET', `/payments/${id}`)).body.status

    // Unsigned webhooks from one stranger's address while the provider's own keep passing: anyone can post them, so they stay
    // warnings in the error log and never reach the owner (nor use up the owner's once-a-day message).
    const anonymous = []
    const genuine = []
    for (let i = 0; i < 20; i++) {
      if (i % 5 === 0) genuine.push(await hook({ id: `evt_hello_${i}`, type: 'customer.created', data: { object: {} } }))
      anonymous.push((await fetchAgain(`http://localhost:${PPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.77' }, body: JSON.stringify({ id: `evt_anon_${i}`, type: 'checkout.session.completed', data: { object: {} } }) })).status)
    }
    for (let i = 0; i < 30 && (signatureRows()[0]?.count ?? 0) < 20 && !signatureRows().some((r) => r.level === 'error'); i++) await new Promise((r) => setTimeout(r, 100))
    await new Promise((r) => setTimeout(r, 500))
    const anonSeen = { rows: signatureRows(), mail: signatureMail() }
    ok(
      genuine.every((st) => st === 200) && anonymous.every((st) => st === 400) && anonSeen.rows.length === 1 && anonSeen.rows[0].level === 'warning' && anonSeen.rows[0].cause === 'signature-once' && anonSeen.rows[0].count === 20 && anonSeen.mail.length === 0,
      `20 unsigned webhooks from a stranger's address while verified ones keep passing are warnings only; the owner gets no message (${genuine.join(',')}; ${JSON.stringify(anonSeen)})`,
    )

    // A dance school: monthly fees per family, each parent pays their own.
    const fam1 = (await m('POST', '/families', { name: 'Garcia' })).body
    const fam2 = (await m('POST', '/families', { name: 'Okafor' })).body
    const mem1 = (await m('POST', '/memberships', { student: 'Lucia', feeCents: 12000, familyId: fam1.id })).body
    const mem2 = (await m('POST', '/memberships', { student: 'Ada', feeCents: 9000, familyId: fam2.id })).body
    const fee1 = (await m('POST', '/payments/charge', { table: 'memberships', id: mem1.id, amountCents: 1 })).body
    const fee2 = (await m('POST', '/payments/charge', { table: 'memberships', id: mem2.id })).body
    ok(fee1.amountCents === 12000 && /^\d{4}-\d\d$/.test(fee1.period) && fee1.status === 'due' && fee2.amountCents === 9000, `staff charge this month's fee of each membership, of its own amount (${JSON.stringify(fee1)})`)
    const p1 = session(PPORT)
    const p2 = session(PPORT)
    for (const [who, familyId, email] of [
      [p1, fam1.id, 'rosa@garcia.test'],
      [p2, fam2.id, 'chi@okafor.test'],
    ]) {
      const sent = await m('POST', '/parent-access', { familyId, email, name: email.split('@')[0] })
      await who('POST', '/parent-auth/join', { token: sent.body.link.split('/').pop(), password: 'secret123' })
    }
    const mine1 = (await p1('GET', '/parent-payments')).body
    const mine2 = (await p2('GET', '/parent-payments')).body
    ok(mine1.rows?.length === 1 && mine1.rows[0].id === fee1.id && mine1.dueCents === 12000 && !('ownerId' in mine1.rows[0]) && mine2.rows?.length === 1 && mine2.rows[0].id === fee2.id, `each parent sees only their family's fee and what is due (${JSON.stringify(mine1)})`)
    const stolen = await p2('POST', `/parent-payments/${fee1.id}/pay`)
    const paying = await p1('POST', `/parent-payments/${fee1.id}/pay`, { amountCents: 1 })
    const sent1 = sessions.at(-1)
    ok(stolen.status === 404 && paying.status === 200 && paying.body.redirectUrl === `https://checkout.stripe.test/cs_test_${sessions.length}` && sent1.form['line_items[0][price_data][unit_amount]'] === '12000' && sent1.form.client_reference_id === String(fee1.id) && sent1.form.success_url.endsWith('/#/parent/payments') && sent1.auth === 'Bearer sk_test_smoke', `a parent pays their fee: Stripe Checkout gets the fee's own amount; another parent gets 404 (${JSON.stringify(sent1)})`)
    const back = await p1('GET', `/parent-payments?status=paid&session_id=cs_test_${sessions.length}`)
    ok(back.status === 200 && (await statusOf(fee1.id)) === 'pending', 'coming back from Stripe with "paid" in the address changes nothing: the fee is pending')
    ok((await hook(completed(`cs_test_${sessions.length}`, fee1.id, 12000))) === 200 && (await statusOf(fee1.id)) === 'paid' && (await p1('GET', '/parent-payments')).body.dueCents === 0, 'the signed checkout.session.completed marks the fee paid; nothing is due')
    const sub = await p2('POST', '/parent-payments/subscribe', { table: 'memberships', id: mem2.id })
    const subForm = sessions.at(-1).form
    ok(sub.status === 200 && subForm.mode === 'subscription' && subForm['line_items[0][price_data][recurring][interval]'] === 'month' && subForm['subscription_data[metadata][crmrails_ref]'] === `memberships:${mem2.id}`, `a parent starts a card subscription for the monthly fee (${JSON.stringify(subForm)})`)
    const invoicePaid = { id: `evt_smoke_${++evt}`, type: 'invoice.paid', data: { object: { id: 'in_smoke_1', object: 'invoice', amount_paid: 9000, currency: 'usd', payment_intent: 'pi_smoke_in_1', parent: { subscription_details: { metadata: { crmrails_ref: `memberships:${mem2.id}` } } } } } }
    ok((await hook(invoicePaid)) === 200 && (await statusOf(fee2.id)) === 'paid', "Stripe's invoice.paid of the subscription pays the open month")

    // A class pack of 10, used up by visits.
    const client = (await m('POST', '/clients', { name: 'Noor' })).body
    const pack10 = (await m('POST', '/packs', { clientId: client.id, classes: 10, priceCents: 9900 })).body
    const packCharge = (await m('POST', '/payments/charge', { table: 'packs', id: pack10.id })).body
    const visit = (n) => m('POST', '/visits', { day: `2026-05-${String(n).padStart(2, '0')}`, clientId: client.id })
    ok((await visit(1)).status === 409, 'no visit before the pack is paid: 409')
    await m('POST', `/payments/${packCharge.id}/pay`)
    const packSession = `cs_test_${sessions.length}`
    const packPaid = completed(packSession, packCharge.id, 9900)
    ok((await hook(packPaid)) === 200 && (await hook(packPaid)) === 200 && (await m('GET', `/clients/${client.id}`)).body.classesLeft === 10, 'the pack is paid; the same webhook delivered twice credits 10 classes once')
    const codes = []
    for (let n = 1; n <= 11; n++) codes.push((await visit(n)).status)
    ok(codes.slice(0, 10).every((c) => c === 200) && codes[10] === 409 && (await m('GET', `/clients/${client.id}`)).body.classesLeft === 0 && (await m('GET', `/visits?clientId=${client.id}`)).body.total === 10, `ten visits use the pack; the eleventh is refused and not saved (${codes.join(',')})`)
    const refund = { id: `evt_smoke_${++evt}`, type: 'charge.refunded', data: { object: { id: 'ch_smoke_1', object: 'charge', payment_intent: `pi_smoke_${packSession}`, amount_refunded: 9900, currency: 'usd' } } }
    ok((await hook(refund)) === 200 && (await statusOf(packCharge.id)) === 'refunded', 'a refund at Stripe (charge.refunded) is recorded on the charge')

    // An invoice paid by a public link.
    const inv = (await m('POST', '/invoices', { title: 'Wedding choreography', amountCents: 25000, clientId: client.id })).body
    const invCharge = (await m('POST', '/payments/charge', { table: 'invoices', id: inv.id })).body
    const linked = await m('POST', `/payments/${invCharge.id}/link`)
    const token = String(linked.body.link ?? '').split('/').pop()
    const shown = await visitor('GET', `/pay/link/${token}`)
    ok(linked.status === 200 && linked.body.link.startsWith(`http://localhost:${PPORT}/#/pay/`) && shown.status === 200 && shown.body.amountCents === 25000 && shown.body.status === 'due' && !JSON.stringify(shown.body).includes('Wedding') && (await m2('POST', `/payments/${invCharge.id}/link`)).status === 404, `staff make a pay link; a visitor sees the amount and status, nothing of the invoice; manager B cannot make one (${JSON.stringify(shown.body)})`)
    ok((await visitor('GET', `/pay/link/${'x'.repeat(32)}`)).status === 404, 'a made-up pay link is 404')
    const payByLink = await visitor('POST', `/pay/link/${token}`, { amountCents: 1 })
    const linkForm = sessions.at(-1).form
    ok(payByLink.status === 200 && linkForm['line_items[0][price_data][unit_amount]'] === '25000' && linkForm.success_url.endsWith(`/#/pay/${token}`), `the visitor pays by the link; Stripe gets the invoice's own amount (${JSON.stringify(linkForm)})`)
    const linkSession = `cs_test_${sessions.length}`
    await visitor('GET', `/pay/link/${token}?status=paid&session_id=${linkSession}`)
    const event = completed(linkSession, invCharge.id, 25000)
    // The error log: one refused webhook (anyone can post one) is a warning; the owner hears only when they repeat, once.
    const forged = await hook(event, { secret: 'whsec_not_the_one' })
    await settle(() => signatureRows().length > 0)
    await new Promise((r) => setTimeout(r, 300))
    const once = { rows: signatureRows(), mail: signatureMail() }
    ok(forged === 400 && once.rows.length === 1 && once.rows[0].level === 'warning' && once.rows[0].cause === 'signature-once' && once.mail.length === 0, `one webhook with a wrong signature is a warning in the error log; the owner is not told (${JSON.stringify(once)})`)
    const unsigned = await hook(event, { signature: '' })
    const flood = []
    for (let i = 0; i < 5; i++) flood.push(await hook(event, { secret: 'whsec_not_the_one' }))
    await settle(() => signatureMail().length > 0)
    await new Promise((r) => setTimeout(r, 300))
    const repeated = { rows: signatureRows(), mail: signatureMail() }
    ok(flood.every((s) => s === 400) && repeated.rows.some((r) => r.level === 'error' && r.cause === 'signature') && repeated.mail.length === 1 && repeated.mail[0].subject.includes('signature does not match'), `refused webhooks that repeat for the provider in use are one error; the owner is told once (${JSON.stringify(repeated)})`)
    const cheap = await hook(completed(linkSession, invCharge.id, 100))
    ok(forged === 400 && unsigned === 400 && cheap === 200 && (await statusOf(invCharge.id)) === 'pending' && (await m('GET', `/payments/${invCharge.id}`)).body.problem?.includes('1 USD'), `the return address, a forged and an unsigned webhook change nothing; a genuine one with another amount leaves it unpaid with a note (${forged}, ${unsigned}, ${cheap})`)
    ok((await hook(event)) === 200 && (await visitor('GET', `/pay/link/${token}`)).body.status === 'paid' && (await m2('GET', `/payments/${invCharge.id}`)).status === 404 && !(await m2('GET', '/payments')).body.rows.length, 'the genuine webhook marks the invoice paid; the link shows it; manager B sees none of these payments')
    let limited = false
    for (let i = 0; i < 12 && !limited; i++) limited = (await visitor('POST', `/pay/link/${token}`)).status === 429
    ok(limited, 'paying by link is rate-limited')
    // Behind the proxy (TRUST_PROXY) the caller is the last X-Forwarded-For entry, the one the proxy added: entries the caller
    // put before it, and a Fly-Client-IP header off Fly, change neither the address nor its rate limit.
    const spoofed = []
    for (let i = 0; i < 12; i++) spoofed.push((await visitor('POST', `/pay/link/${'y'.repeat(32)}`, undefined, { 'x-forwarded-for': `198.51.100.${i}, 203.0.113.99`, 'fly-client-ip': `198.51.100.${i}` })).status)
    const ipOf = spawnSync('bun', ['-e', `import { clientIp } from './app/api/_guard.ts'; const c = (h) => ({ req: { header: (n) => h[n] }, env: { ip: '10.0.0.5' } }); console.log(JSON.stringify([clientIp(c({ 'fly-client-ip': '192.0.2.7', 'x-forwarded-for': '198.51.100.1, 192.0.2.7' })), clientIp(c({ 'x-forwarded-for': '198.51.100.1, 192.0.2.8' }))]))`], { cwd: papp, encoding: 'utf8', env: { ...process.env, TRUST_PROXY: '1', FLY_APP_NAME: 'smoke' } })
    ok(
      spoofed.slice(0, 10).every((st) => st === 404) && spoofed.slice(10).every((st) => st === 429) && ipOf.stdout.trim().split('\n').pop() === '["192.0.2.7","10.0.0.5"]',
      `a caller who writes other addresses before the proxy's in X-Forwarded-For (or a Fly-Client-IP off Fly) keeps one address and one rate limit; on Fly, Fly-Client-IP names the caller (${spoofed.join(',')}; ${ipOf.stdout.trim().slice(-200)} ${ipOf.stderr.trim().slice(-200)})`,
    )
    // Forwarding headers only from a proxy the app trusts: one on this machine (TRUST_PROXY=1), or an address or range
    // TRUST_PROXY lists. A caller that reaches the app directly (crmrails ship without a domain, docker run -p) keeps its
    // own address whatever X-Forwarded-For it writes.
    const peers = spawnSync('bun', ['-e', `import { clientIp } from './app/api/_guard.ts'; const c = (ip, xff) => clientIp({ req: { header: (n) => (n === 'x-forwarded-for' ? xff : undefined) }, env: { ip } }); const out = [c('203.0.113.9', '198.51.100.1'), c('203.0.113.9', '198.51.100.2, 198.51.100.3'), c('172.17.0.1', '198.51.100.4'), c('127.0.0.1', '1.2.3.4, 198.51.100.5'), c('::1', '198.51.100.6'), c('::ffff:127.0.0.1', '198.51.100.7')]; process.env.TRUST_PROXY = '10.0.0.0/8,2400:cb00::/32'; out.push(c('10.1.2.3', '198.51.100.8'), c('2400:cb00:2::1', '198.51.100.9'), c('11.1.2.3', '198.51.100.10'), c('127.0.0.1', '198.51.100.11')); process.env.TRUST_PROXY = ''; out.push(c('127.0.0.1', '198.51.100.12')); console.log(JSON.stringify(out))`], { cwd: papp, encoding: 'utf8', env: { ...process.env, TRUST_PROXY: '1', FLY_APP_NAME: '' } })
    ok(
      peers.stdout.trim().split('\n').pop() === JSON.stringify(['203.0.113.9', '203.0.113.9', '172.17.0.1', '198.51.100.5', '198.51.100.6', '198.51.100.7', '198.51.100.8', '198.51.100.9', '11.1.2.3', '198.51.100.11', '127.0.0.1']),
      `X-Forwarded-For names the caller only when the request came from this machine or an address TRUST_PROXY lists; a direct caller and Docker's gateway keep their own address (${peers.stdout.trim().slice(-400)} ${peers.stderr.trim().slice(-300)})`,
    )
    // The same through the running app, from an address of this computer that is not loopback (when it has one).
    const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address
    if (lan) {
      const direct = []
      for (let i = 0; i < 12; i++) direct.push(await fetch(`http://${lan}:${PPORT}/api/pay/link/${'z'.repeat(32)}`, { method: 'POST', headers: { 'x-forwarded-for': `198.51.100.${40 + i}` } }).then((r) => r.status, (e) => String(e.message)))
      ok(direct.slice(0, 10).every((st) => st === 404) && direct.slice(10).every((st) => st === 429), `a direct caller (${lan}, not loopback) with a new X-Forwarded-For on every request keeps one rate limit with TRUST_PROXY=1 (${direct.join(',')})`)
    } else console.log('  (skipped: this computer has no address but loopback, so no direct caller to try)')

    // Bank transfer: staff mark it paid by hand, and refunded.
    const inv2 = (await m('POST', '/invoices', { title: 'Costumes', amountCents: 4000 })).body
    const manualCharge = (await m('POST', '/payments/charge', { table: 'invoices', id: inv2.id })).body
    const marked = await m('POST', `/payments/${manualCharge.id}/mark-paid`)
    ok(marked.status === 200 && marked.body.status === 'paid' && marked.body.provider === 'manual' && (await m('POST', `/payments/${manualCharge.id}/mark-paid`)).status === 409 && (await m('POST', `/payments/${manualCharge.id}/mark-refunded`)).body.status === 'refunded', 'staff mark a bank transfer paid (once), then refunded')

    // A membership moved to another family: its open charge goes with it; the first family neither sees nor starts it.
    const mem3 = (await m('POST', '/memberships', { student: 'Tomas', feeCents: 5000, familyId: fam1.id })).body
    const fee3 = (await m('POST', '/payments/charge', { table: 'memberships', id: mem3.id })).body
    const sawBefore = ((await p1('GET', '/parent-payments')).body.rows ?? []).some((r) => r.id === fee3.id)
    const moved = await m('PATCH', `/memberships/${mem3.id}`, { familyId: fam2.id })
    const p1Rows = (await p1('GET', '/parent-payments')).body.rows ?? []
    const p1Start = await p1('POST', `/parent-payments/${fee3.id}/pay`)
    const p2Rows = (await p2('GET', '/parent-payments')).body.rows ?? []
    const p2Pay = await p2('POST', `/parent-payments/${fee3.id}/pay`)
    const p2Form = sessions.at(-1).form
    const fam = sqlite(join(papp, 'data.db'), `(db) => db.query("select family_id as familyId from payments where id = ${Number(fee3.id)}").get()`)
    ok(
      sawBefore && moved.status === 200 && !p1Rows.some((r) => r.id === fee3.id) && p1Start.status === 404 && p2Rows.some((r) => r.id === fee3.id && r.amountCents === 5000) && p2Pay.status === 200 && p2Form['line_items[0][price_data][unit_amount]'] === '5000' && p2Form.client_reference_id === String(fee3.id) && fam?.familyId === fam2.id,
      `a membership moved from one family to another: the first parent no longer sees or starts its charge (${p1Start.status}); the second sees it and pays 50.00 under their own family (${p2Pay.status}, ${p2Form['line_items[0][price_data][unit_amount]']}, family ${fam?.familyId})`,
    )

    // A paid invoice whose row is deleted: the admin still finds and refunds its charge; the manager does not see it.
    const inv3 = (await m('POST', '/invoices', { title: 'Recital tickets', amountCents: 3000 })).body
    const goneCharge = (await m('POST', '/payments/charge', { table: 'invoices', id: inv3.id })).body
    await m('POST', `/payments/${goneCharge.id}/mark-paid`)
    const del = await m('DELETE', `/invoices/${inv3.id}`)
    const adminList = (await admin('GET', '/payments?limit=500')).body.rows ?? []
    const adminSees = adminList.find((p) => p.id === goneCharge.id)
    const adminOne = await admin('GET', `/payments/${goneCharge.id}`)
    const mgrList = (await m('GET', '/payments?limit=500')).body.rows ?? []
    const mgrOne = await m('GET', `/payments/${goneCharge.id}`)
    const adminLink = await admin('POST', `/payments/${goneCharge.id}/link`)
    const refunded = await admin('POST', `/payments/${goneCharge.id}/mark-refunded`)
    ok(
      del.status < 300 && adminSees?.rowGone === true && adminOne.status === 200 && adminOne.body.rowGone === true && !mgrList.some((p) => p.id === goneCharge.id) && mgrOne.status === 404 && adminLink.status === 409 && refunded.status === 200 && refunded.body.status === 'refunded' && adminList.filter((p) => p.id !== goneCharge.id).every((p) => p.rowGone === false),
      `the charge of a deleted invoice: the admin lists it marked rowGone and refunds it (${refunded.status}), a new pay link is refused (${adminLink.status}); the manager sees none of it (${mgrOne.status})`,
    )

    // One open checkout per charge: Pay pressed twice gives the same Stripe session; once it expired, a new one.
    const inv4 = (await m('POST', '/invoices', { title: 'Spring show', amountCents: 7000 })).body
    const c4 = (await m('POST', '/payments/charge', { table: 'invoices', id: inv4.id })).body
    const made4 = sessions.length
    const first4 = await m('POST', `/payments/${c4.id}/pay`)
    const again4 = await m('POST', `/payments/${c4.id}/pay`)
    const link4 = String((await m('POST', `/payments/${c4.id}/link`)).body.link ?? '').split('/').pop()
    const byLink4 = await visitor('POST', `/pay/link/${link4}`, undefined, { 'x-forwarded-for': '203.0.113.4' })
    const opened4 = sessions.length - made4
    state.set(`cs_test_${made4 + 1}`, 'expired')
    const after4 = await m('POST', `/payments/${c4.id}/pay`)
    ok(
      first4.status === 200 && again4.body.redirectUrl === first4.body.redirectUrl && byLink4.body.redirectUrl === first4.body.redirectUrl && opened4 === 1 && after4.status === 200 && after4.body.redirectUrl === `https://checkout.stripe.test/cs_test_${made4 + 2}` && sessions.length === made4 + 2,
      `Pay pressed twice, and by the pay link, opens one Stripe checkout (${opened4} opened: ${first4.body.redirectUrl} ${again4.body.redirectUrl ?? again4.status} ${byLink4.body.redirectUrl ?? byLink4.status}); once it expired, Pay opens a new one (${after4.body.redirectUrl ?? after4.status})`,
    )

    // Marked paid by hand while its checkout was open, then paid at Stripe too: recorded, and the overpayment noted for a refund.
    const inv5 = (await m('POST', '/invoices', { title: 'Summer camp', amountCents: 6000 })).body
    const c5 = (await m('POST', '/payments/charge', { table: 'invoices', id: inv5.id })).body
    await m('POST', `/payments/${c5.id}/pay`)
    const s5 = `cs_test_${sessions.length}`
    const marked5 = await m('POST', `/payments/${c5.id}/mark-paid`)
    state.set(s5, 'complete')
    const late5 = await hook(completed(s5, c5.id, 6000))
    const seen5 = (await m('GET', `/payments/${c5.id}`)).body
    const outcome5 = sqlite(join(papp, 'data.db'), `(db) => db.query("select outcome from payment_events where payment_id = ${Number(c5.id)} order by id desc").get()`)
    ok(
      marked5.status === 200 && late5 === 200 && seen5.status === 'paid' && /overpaid by 60 USD: marked paid by hand, then paid at stripe too \(pi_smoke_cs_test_\d+\); refund that payment at stripe/.test(seen5.problem ?? '') && outcome5?.outcome === 'paid twice',
      `a charge marked paid by hand and then paid at Stripe: the second payment is noted for a refund (${seen5.status}: ${seen5.problem}; ${outcome5?.outcome})`,
    )

    // A pay link of a deleted invoice opens nothing.
    const inv6 = (await m('POST', '/invoices', { title: 'Lost and found', amountCents: 1500 })).body
    const c6 = (await m('POST', '/payments/charge', { table: 'invoices', id: inv6.id })).body
    const link6 = String((await m('POST', `/payments/${c6.id}/link`)).body.link ?? '').split('/').pop()
    await m('DELETE', `/invoices/${inv6.id}`)
    const made6 = sessions.length
    const shown6 = await visitor('GET', `/pay/link/${link6}`, undefined, { 'x-forwarded-for': '203.0.113.6' })
    const paid6 = await visitor('POST', `/pay/link/${link6}`, undefined, { 'x-forwarded-for': '203.0.113.6' })
    ok(shown6.status === 404 && paid6.status === 404 && sessions.length === made6, `the pay link of a deleted invoice neither shows nor opens a checkout (${shown6.status}, ${paid6.status}, ${sessions.length - made6} opened)`)

    // A membership moved to another family while the first family's checkout is open: the charge stays theirs, its payment
    // is recorded under them; the second family taking it over closes that checkout first.
    const famOf = (id) => sqlite(join(papp, 'data.db'), `(db) => db.query("select family_id as familyId, status from payments where id = ${Number(id)}").get()`)
    const mem7 = (await m('POST', '/memberships', { student: 'Ines', feeCents: 4400, familyId: fam1.id })).body
    const c7 = (await m('POST', '/payments/charge', { table: 'memberships', id: mem7.id })).body
    await p1('POST', `/parent-payments/${c7.id}/pay`)
    const s7 = `cs_test_${sessions.length}`
    await m('PATCH', `/memberships/${mem7.id}`, { familyId: fam2.id })
    const kept7 = famOf(c7.id)
    state.set(s7, 'complete')
    await hook(completed(s7, c7.id, 4400))
    const paid7 = famOf(c7.id)
    const mem8 = (await m('POST', '/memberships', { student: 'Juan', feeCents: 3300, familyId: fam1.id })).body
    const c8 = (await m('POST', '/payments/charge', { table: 'memberships', id: mem8.id })).body
    await p1('POST', `/parent-payments/${c8.id}/pay`)
    const s8 = `cs_test_${sessions.length}`
    await m('PATCH', `/memberships/${mem8.id}`, { familyId: fam2.id })
    const take8 = await p2('POST', '/parent-payments/pay', { table: 'memberships', id: mem8.id })
    const now8 = famOf(c8.id)
    ok(
      kept7?.familyId === fam1.id && paid7?.familyId === fam1.id && paid7?.status === 'paid' && state.get(s8) === 'expired' && take8.status === 200 && take8.body.redirectUrl === `https://checkout.stripe.test/cs_test_${sessions.length}` && now8?.familyId === fam2.id && now8?.status === 'pending',
      `a fee whose checkout the first family started stays theirs when the membership moves (family ${kept7?.familyId}) and is paid under them (${JSON.stringify(paid7)}); the second family taking one over closes the first checkout (${state.get(s8)}) and pays under their own family (${take8.status}, ${JSON.stringify(now8)})`,
    )

    // A lesson paid before it moved to another family: the family that paid it still sees it; the new family neither sees
    // it nor is told it is not billed.
    const lesson = (await m('POST', '/lessons', { topic: 'Tango', priceCents: 2200, familyId: fam1.id })).body
    const unbilled1 = ((await p1('GET', '/parent-payments')).body.unbilled ?? []).some((u) => u.table === 'lessons' && u.id === lesson.id)
    const pay9 = await p1('POST', '/parent-payments/pay', { table: 'lessons', id: lesson.id })
    const s9 = `cs_test_${sessions.length}`
    const c9 = (await m('GET', `/payments?table=lessons&rowId=${lesson.id}`)).body.rows?.[0]
    state.set(s9, 'complete')
    await hook(completed(s9, c9?.id, 2200))
    await m('PATCH', `/lessons/${lesson.id}`, { familyId: fam2.id })
    const l1 = (await p1('GET', '/parent-payments')).body
    const l2 = (await p2('GET', '/parent-payments')).body
    ok(
      unbilled1 && pay9.status === 200 && c9?.status === 'pending' && (l1.rows ?? []).some((r) => r.id === c9.id && r.status === 'paid') && !(l2.rows ?? []).some((r) => r.id === c9.id) && !(l2.unbilled ?? []).some((u) => u.table === 'lessons' && u.id === lesson.id),
      `a lesson paid before it moved to another family: the paying family still lists its charge (${(l1.rows ?? []).filter((r) => r.id === c9?.id).map((r) => r.status)}); the new family neither lists it nor sees the lesson as not billed (${JSON.stringify(l2.unbilled)})`,
    )
  } finally {
    await stopServer()
    stripeApi.close()
  }

  // A quiet shop: the provider's webhooks passed two days ago, none since, no checkout open. Junk posts to the webhook stay
  // warnings, however many come in an hour; once a checkout of the provider is open, refused webhooks may be its own, and
  // five in an hour reach the owner.
  sqlite(payDb, "(db) => { db.run('DELETE FROM errors'); db.run('DELETE FROM mail_outbox'); db.run(\"UPDATE payments SET status = 'failed' WHERE status = 'pending'\"); db.run('UPDATE payment_events SET created_at = " + epochAt(2 * 86400) + "'); return true }")
  await startServer(payEnv, { cwd: papp, port: PPORT })
  try {
    const junk = async (n, from) => {
      const out = []
      for (let i = 0; i < n; i++) out.push((await fetchAgain(`http://localhost:${PPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ id: `evt_junk_${from}_${i}`, type: 'checkout.session.completed', data: { object: {} } }) })).status)
      return out
    }
    const quiet = await junk(8, '203.0.113.88')
    await settle(() => (signatureRows()[0]?.count ?? 0) >= 8 || signatureRows().some((r) => r.level === 'error'))
    await new Promise((r) => setTimeout(r, 300))
    const quietSeen = { rows: signatureRows(), mail: signatureMail() }
    ok(
      quiet.every((st) => st === 400) && quietSeen.rows.length === 1 && quietSeen.rows[0].level === 'warning' && quietSeen.rows[0].count === 8 && quietSeen.mail.length === 0,
      `a quiet shop (its last verified webhook two days ago, no checkout open) keeps 8 junk webhooks in an hour as warnings; the owner gets no message (${JSON.stringify(quietSeen)})`,
    )
    sqlite(payDb, "(db) => { db.run(\"UPDATE payments SET status = 'pending' WHERE id = (SELECT max(id) FROM payments WHERE provider = 'stripe')\"); return true }")
    const open = await junk(5, '203.0.113.89')
    await settle(() => signatureRows().some((r) => r.level === 'error'))
    const openSeen = signatureRows()
    ok(open.every((st) => st === 400) && openSeen.some((r) => r.level === 'error' && r.cause === 'signature'), `with a checkout of the provider open, refused webhooks in an hour reach the owner (${JSON.stringify(openSeen)})`)
  } finally {
    await stopServer()
  }

  // After a long quiet spell (the last verified webhook 60 days ago, past QUIET_DAYS): a checkout left open from before it
  // keeps junk posts warnings; a checkout started since then is waiting for the provider, so refused webhooks reach the owner.
  sqlite(payDb, "(db) => { db.run('DELETE FROM errors'); db.run('DELETE FROM mail_outbox'); db.run(\"UPDATE payments SET status = 'failed' WHERE status = 'pending'\"); db.run('UPDATE payment_events SET created_at = " + epochAt(60 * 86400) + "'); db.run(\"UPDATE payments SET status = 'pending', created_at = " + epochAt(61 * 86400) + " WHERE id = (SELECT max(id) FROM payments WHERE provider = 'stripe')\"); return true }")
  await startServer(payEnv, { cwd: papp, port: PPORT })
  try {
    const junk = async (n, from) => {
      const out = []
      for (let i = 0; i < n; i++) out.push((await fetchAgain(`http://localhost:${PPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from }, body: JSON.stringify({ id: `evt_late_${from}_${i}`, type: 'checkout.session.completed', data: { object: {} } }) })).status)
      return out
    }
    const stale = await junk(6, '203.0.113.90')
    await settle(() => (signatureRows()[0]?.count ?? 0) >= 6 || signatureRows().some((r) => r.level === 'error'))
    await new Promise((r) => setTimeout(r, 300))
    const staleSeen = { rows: signatureRows(), mail: signatureMail() }
    ok(stale.every((st) => st === 400) && !staleSeen.rows.some((r) => r.level === 'error') && staleSeen.mail.length === 0, `60 days after the last verified webhook, a checkout open since before it keeps junk webhooks warnings (${JSON.stringify(staleSeen)})`)
    sqlite(payDb, "(db) => { db.run(\"UPDATE payments SET created_at = " + epochAt(0) + " WHERE id = (SELECT max(id) FROM payments WHERE provider = 'stripe')\"); return true }")
    const late = await junk(5, '203.0.113.91')
    await settle(() => signatureRows().some((r) => r.level === 'error'))
    const lateSeen = signatureRows()
    ok(late.every((st) => st === 400) && lateSeen.some((r) => r.level === 'error' && r.cause === 'signature'), `60 days after the last verified webhook, a checkout started since then makes refused webhooks reach the owner (a secret that changed in the quiet spell) (${JSON.stringify(lateSeen)})`)
  } finally {
    await stopServer()
  }
}

// ---- invoices: quotes, credit notes, lines and taxes, numbers, payments in parts, records and monthly runs, accounts ----
async function invoicesSection() {
  const base = join(work, 'inv')
  mkdirSync(base, { recursive: true })
  const iapp = join(base, 'app')
  const icli = (...args) => spawnSync('node', [CLI, ...args], { cwd: iapp, encoding: 'utf8' })
  const file = (rel) => join(iapp, rel)
  const read = (rel) => readFileSync(file(rel), 'utf8')
  const checkOf = (r = icli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`)).slice(0, 700)
  const broken = (edits) => {
    const originals = edits.map(([rel, from, to]) => [file(rel), edit(file(rel), from, to)])
    try {
      return checkOf()
    } finally {
      for (const [path, text] of originals.reverse()) writeFileSync(path, text)
    }
  }

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for invoices')
  const agents = read('AGENTS.md')
  const help = icli('help', 'invoices')
  ok(
    help.status === 0 && ['add invoices --customer clients', '--from visits --qty hours --price rate', '--monthly memberships', 'GLOBAL_UNIQUE', 'ROUNDING', 'POST /:id/credit', 'kind `balance`'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'invoices') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES,
    `crmrails help invoices prints the recipe; AGENTS.md points to it in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  const adds = [
    icli('add', 'entity', 'clients', 'name:text:required', 'email:email', 'rate:money'),
    icli('add', 'entity', 'visits', 'day:date:required', 'hours:int:required', 'client:ref:clients:required', 'note:text'),
    icli('add', 'entity', 'memberships', 'student:text:required', 'fee:money:required', 'client:ref:clients:required', 'status:enum:active,paused'),
    icli('add', 'entity', 'notes', 'text:text:required', '--shared'),
    icli('add', 'accounts', 'client', '--record', 'clients', '--sees', 'visits'),
    // Bulk hand-over of clients made before invoices: add invoices puts the moves of documents and charges at its marker.
    icli('add', 'bulk', 'clients'),
  ]
  ok(adds.every((r) => r.status === 0), `entities, bulk edit of clients and client accounts for invoices (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const refusals = [
    [icli('add', 'invoices', '--from', 'visits'), 'name who the invoices are for first'],
    [icli('add', 'invoices', '--customer', 'nope'), 'no entity nope'],
    [icli('add', 'invoices', '--customer', 'notes'), 'it is --shared'],
    [icli('add', 'invoices', '--customer', 'clients', '--accounts', 'teacher'), 'no accounts of that kind'],
    [icli('add', 'invoices', '--customer', 'clients', '--prefix', 'inv-1'), 'capital letters'],
    [icli('add', 'invoices', '--customer', 'clients', '--prefix', 'Q'), 'quotes are numbered Q-'],
    [icli('add', 'invoices', '--customer', 'clients', '--prefix', 'CN'), 'credit notes CN-'],
  ]
  ok(refusals.every(([r, text]) => r.status !== 0 && r.stderr.includes(text)) && !existsSync(file('app/api/_invoices.ts')), `add invoices refuses what cannot work, before writing anything (${refusals.map(([r]) => r.stderr.trim().split('\n')[0]).join(' | ')})`)
  const made = [icli('add', 'invoices', '--customer', 'clients', '--accounts', 'client'), icli('add', 'invoices', '--from', 'visits', '--qty', 'hours', '--price', 'rate'), icli('add', 'invoices', '--monthly', 'memberships', '--price', 'fee', '--when', 'status=active')]
  const later = [icli('add', 'invoices', '--from', 'memberships', '--price', 'nope'), icli('add', 'invoices', '--monthly', 'visits')]
  const rights = read('app/rights.ts')
  ok(
    made.every((r) => r.status === 0) &&
      later.every((r) => r.status !== 0) &&
      rights.includes("'invoices.number',") &&
      /client: \{ record: 'clients', rights: \{[^\n]*invoices: \{ rows: 'customerId', can: LOOK \}, invoiceLines: \{ rows: 'customerId', can: LOOK \}[^\n]*memberships: \{ rows: 'clientId', can: LOOK \}/.test(rights) &&
      read('app/api/_payable.ts').includes("kind: 'balance'") &&
      read('app/api/_invoices.ts').includes('visits: async (customerId, until, visible)') &&
      read('app/jobs/membershipsInvoices.ts').includes("monthlyRun('memberships', monthOf(slot), slot)") &&
      read('app/ui/pages/ClientCard.tsx').includes('<InvoicesOfCustomer customerId={r.id} />'),
    `add invoices: documents for clients with client accounts, invoices from visits, a monthly run of memberships; one sequence of numbers declared, accounts see their own (${[...made, ...later].map((r) => (r.stderr || r.stdout.split('\n')[0]).trim().slice(0, 160)).join(' | ')})`,
  )
  const green = checkOf()
  ok(
    green.ok && ['numbers', 'lines', 'monthly memberships'].every((x) => green.probe.invoices?.includes(x)) && green.probe.payments?.includes('invoices') && green.probe.accounts?.includes('client') && green.tests.failed === 0,
    `check is green; the invoices probe ran its numbers, lines and monthly run (${brief(green)} ${JSON.stringify(green.probe?.invoices)} ${JSON.stringify(green.warnings).slice(0, 300)})`,
  )
  const tried = icli('try')
  ok(tried.status === 0 && tried.stdout.trim().endsWith('all passed'), `try passes with invoices (${tried.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ').slice(0, 600)})`)

  // Each rule broken on purpose: check must fail on it.
  const has = (c, check, text) => !c.ok && c.errors.some((e) => e.check === check && e.message.includes(text))
  const cases = [
    ['the list of invoices loses the owner filter', [['app/api/invoices.ts', '    const where = and(\n      visibleTo(user, invoices.ownerId),', '    const where = and(\n']], 'ownership', 'GET /invoices returned a row owned by another manager'],
    ["the PDF reads a document's lines without its owner", [['app/api/_invoices.ts', '.where(and(linesOf(row.doc), lines))', '.where(eq(invoiceLines.invoiceId, row.doc.id))']], 'ownership', "GET /invoices/:id/pdf showed manager B, on B's own document, a line of manager A's"],
    ['the one sequence of numbers is not declared', [['app/rights.ts', "  'invoices.number',\n", '']], 'rights', "B's numbers tell how many documents A made"],
    ["the accounts' invoices lose the customer filter", [['app/api/client-invoices.ts', "and(mine(account, invoices.customerId), ne(invoices.status, 'draft'))", "ne(invoices.status, 'draft')"]], 'accounts', 'returned a row of another client'],
    ["a charge is found by its own owner only, not by its row's", [['app/api/payments.ts', ', visibleTo(user, payments.ownerId), ofVisibleRows(user))', ', visibleTo(user, payments.ownerId))'], ['app/api/payments.ts', "      ofVisibleRows(c.get('user')),\n", '']], 'payments', 'after the row was handed to manager B'],
    ['the monthly run puts every fee on every invoice', [['app/api/_invoices.ts', 'for (const f of fees) byCustomer.set(f.customerId, [...(byCustomer.get(f.customerId) ?? []), f])', 'for (const f of fees) byCustomer.set(f.customerId, fees)']], 'jobs', 'the fees of another client'],
  ]
  for (const [what, edits, check, text] of cases) {
    const c = broken(edits)
    ok(has(c, check, text), `check fails when ${what} (${brief(c)})`)
  }
  ok(checkOf().ok, 'check is green again after the broken cases are put back')

  // An app whose payments came before charges went with their rows (0.9.0): crmrails upgrade brings both in.
  {
    const moveLine = "await tx.update(payments).set({ ownerId: set.ownerId }).where(and(eq(payments.paidTable, 'invoices'), inArray(payments.paidId, tx.select({ id: invoices.id }).from(invoices).where(inArray(invoices.customerId, ids)))))"
    const hadMove = read('app/api/clients.ts').includes(moveLine)
    const now = read('app/api/payments.ts')
    writeFileSync(file('app/api/payments.ts'), paymentsTs090(paymentsTs091(now)))
    writeFileSync(file('app/api/clients.ts'), read('app/api/clients.ts').replace(`        ${moveLine}\n`, ''))
    const up = icli('upgrade')
    const again = read('app/api/payments.ts')
    ok(
      hadMove && up.status === 0 && again.includes('ofVisibleRows(user))') && again.includes("ofVisibleRows(c.get('user')),") && again.includes('function rowGone(') && read('app/api/clients.ts').includes(moveLine) && up.stdout.includes('app/api/clients.ts: an owner change now also moves the charges of invoices') && checkOf().ok,
      `bulk hand-over of clients moves their invoices' charges; crmrails upgrade gives a 0.9.0 app both rules and names the charge moves it added (${hadMove} ${up.stdout.split('\n').filter((l) => l.includes('charge')).join(' | ').slice(0, 400)}${up.stderr.slice(0, 200)})`,
    )
  }

  // OWNER_STAYS: a hand-over of clients that leaves invoices with the old owner on purpose (the moves taken out by hand,
  // the tables listed) stays that way through any later add; check agrees.
  {
    const clientsBefore = read('app/api/clients.ts')
    const rightsBefore = read('app/rights.ts')
    const taken = clientsBefore.split('\n').filter((l) => /^ +await tx\.update\((invoices|invoiceLines)\)|paidTable, 'invoices'\)/.test(l) && l.includes('set.ownerId'))
    writeFileSync(file('app/api/clients.ts'), clientsBefore.split('\n').filter((l) => !taken.includes(l)).join('\n'))
    writeFileSync(file('app/rights.ts'), rightsBefore.replace('  // crmrails:owner-stays\n', "  'invoices',\n  'invoiceLines',\n  // crmrails:owner-stays\n"))
    const handed = read('app/api/clients.ts')
    const views = icli('add', 'views', 'clients')
    const after = read('app/api/clients.ts')
    const stays = checkOf()
    ok(taken.length === 3 && views.status === 0 && !taken.some((l) => after.includes(l.trim())) && after === handed && stays.ok && !views.stdout.includes('app/api/clients.ts:'), `invoices and their lines in OWNER_STAYS, their moves taken out of the clients' bulk hand-over: add views writes none of them back, and check is green (${taken.length} lines; ${views.stdout.split('\n').filter((l) => l.includes('clients.ts')).join(' | ').slice(0, 300)}${views.stderr.slice(0, 200)} ${brief(stays)})`)
    writeFileSync(file('app/api/clients.ts'), clientsBefore)
    writeFileSync(file('app/rights.ts'), rightsBefore)
  }

  // Invoices made by 0.9.0: the 0.9.1 fixes of a quote invoiced twice at once and of a taken number come with upgrade.
  {
    const now = read('app/api/_invoices.ts')
    const older = swapAll(
      now,
      [
        ["    // Only a monthly run's document of a period that has one already is skipped (null); any other clash is a 409.\n    if (!made && d.period) return null\n    if (!made) throw new HTTPException(409, { message: 'another document has this number already' })\n", '    if (!made) return null\n'],
        [
          "  // Asked again inside the write: of two requests at once, the second finds the first one's invoice and keeps nothing.\n  return createDocument({ kind: 'invoice', customerId: quote.customerId, ownerId: quote.ownerId, quoteId: quote.id, note: quote.note }, lines.map((l) => copyOf(l)), async (tx, doc) => {\n    const [other] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.quoteId, quote.id), ne(invoices.status, 'void'), ne(invoices.id, doc.id)))\n    if (other) throw new HTTPException(409, { message: 'this quote has an invoice already' })\n  })\n",
          "  return createDocument({ kind: 'invoice', customerId: quote.customerId, ownerId: quote.ownerId, quoteId: quote.id, note: quote.note }, lines.map((l) => copyOf(l)))\n",
        ],
      ],
      'app/api/_invoices.ts',
    )
    writeFileSync(file('app/api/_invoices.ts'), older)
    const up = icli('upgrade')
    ok(up.status === 0 && read('app/api/_invoices.ts') === now && up.stdout.includes('a document number that is taken answers 409') && up.stdout.includes('a quote made into an invoice by two requests at once gives one invoice'), `crmrails upgrade brings the 0.9.1 fixes of invoices to an app made before them (${up.stdout.split('\n').filter((l) => l.includes('_invoices.ts')).join(' | ').slice(0, 400)}${up.stderr.slice(0, 200)})`)
  }

  // The sums in both roundings, from the app's own module.
  const sums = spawnSync('bun', ['-e', "import { documentTotals as d } from './app/api/_invoice-math.ts'; const l = [0, 1, 2].map(() => ({ qtyMilli: 1000, unitCents: 102, discountBp: 0, rateBp: 1900, inclusive: false, taxName: 'VAT' })); console.log(JSON.stringify([d(l, 'line').taxCents, d(l, 'document').taxCents]))"], { cwd: iapp, encoding: 'utf8' })
  ok(sums.stdout.trim() === '[57,58]', `tax rounded per line (3 × 0.19) or once per document (0.5814 → 0.58) (${sums.stdout.trim()}${sums.stderr.slice(0, 200)})`)

  // A clerk: sees every client (not their names), keeps invoices of their own, reads lines only.
  const clerkRole = icli('add', 'role', 'clerk', '--can', 'clients:read:all')
  const rightsText = read('app/rights.ts')
  const clerkAt = rightsText.indexOf('clerk: {')
  const clerkBlock = rightsText.slice(clerkAt, rightsText.indexOf('\n  },', clerkAt))
  writeFileSync(file('app/rights.ts'), rightsText.slice(0, clerkAt) + clerkBlock.replace("clients: { rows: 'all', can: LOOK }", "clients: { rows: 'all', can: LOOK, hide: ['name'] },\n    invoices: { rows: 'own', can: WORK },\n    invoiceLines: { rows: 'own', can: LOOK }").replace('},,', '},') + rightsText.slice(clerkAt + clerkBlock.length))
  ok(clerkRole.status === 0 && read('app/rights.ts').includes("invoiceLines: { rows: 'own', can: LOOK }") && read('app/rights.ts').includes("hide: ['name']"), `a clerk role: every client without names, invoices of their own, lines read-only (${clerkRole.stderr.trim()})`)

  // Stripe Checkout faked: a payment with a provider stays pending until its webhook.
  const { createServer: httpServer } = await import('node:http')
  const checkouts = []
  const stripeApi = httpServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      checkouts.push({ ...Object.fromEntries(new URLSearchParams(raw)), _path: req.url })
      const id = `cs_inv_${checkouts.length}`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id, url: `https://checkout.stripe.test/${id}` }))
    })
  })
  const SP = await freePort()
  await new Promise((r) => stripeApi.listen(SP, '127.0.0.1', r))
  const WHSEC = 'whsec_smoke_invoices'
  const IPORT = await freePort()
  await startServer({ APP_URL: `http://localhost:${IPORT}`, PAYMENTS_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_smoke', STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_API_URL: `http://127.0.0.1:${SP}` }, { cwd: iapp, port: IPORT })
  const hook = async (sessionId, ref, cents) => {
    const body = JSON.stringify({ id: `evt_inv_${sessionId}`, type: 'checkout.session.completed', data: { object: { id: sessionId, object: 'checkout.session', mode: 'payment', payment_status: 'paid', client_reference_id: String(ref), amount_total: cents, currency: 'usd', payment_intent: `pi_${sessionId}` } } })
    const t = Math.floor(Date.now() / 1000)
    const sig = `t=${t},v1=${createHmac('sha256', WHSEC).update(`${t}.${body}`).digest('hex')}`
    return (await fetchAgain(`http://localhost:${IPORT}/api/pay/webhook/stripe`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sig }, body })).status
  }
  try {
    const admin = session(IPORT)
    const m = session(IPORT)
    const m2 = session(IPORT)
    await admin('POST', '/auth/setup', { email: 'boss@inv.test', password: 'secret123', name: 'Boss' })
    for (const [who, email] of [
      [m, 'mia@inv.test'],
      [m2, 'max@inv.test'],
    ]) {
      await addPerson(admin, { email, name: email.split('@')[0], port: IPORT })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const vat = (await admin('POST', '/tax-rates', { name: 'VAT', percent: 20, isDefault: true })).body
    const reduced = (await admin('POST', '/tax-rates', { name: 'Reduced', percent: 7, inclusive: true })).body
    ok(vat.rateBp === 2000 && reduced.inclusive === true && (await m('POST', '/tax-rates', { name: 'Mine', percent: 1 })).status === 403 && (await m('GET', '/tax-rates')).body.length === 2, 'admins keep the tax rates; managers read them')
    const ann = (await m('POST', '/clients', { name: 'Ann', email: 'ann@client.test', rateCents: 8000 })).body
    const bob = (await m('POST', '/clients', { name: 'Bob', email: 'bob@client.test', rateCents: 5000 })).body

    // Sums: an exclusive rate with a discount, an inclusive rate, no tax, and a line whose tax rounds.
    const inv = await m('POST', '/invoices', {
      customerId: ann.id,
      totalCents: 1,
      lines: [
        { description: 'Consulting', quantity: 2.5, unitCents: 8000, discountPercent: 10, taxRateId: vat.id },
        { description: 'Books', quantity: 3, unitCents: 1070, taxRateId: reduced.id },
        { description: 'Postage', quantity: 1, unitCents: 99 },
        { description: 'Stickers', quantity: 3, unitCents: 102, taxRateId: vat.id },
      ],
    })
    const doc = inv.body
    const taxes = (doc.taxes ?? []).map((x) => `${x.name} ${x.netCents} ${x.taxCents}`)
    ok(
      inv.status === 200 && doc.subtotalCents === 21405 && doc.discountCents === 2000 && doc.taxCents === 3871 && doc.totalCents === 25276 && taxes.join() === 'Reduced 3000 210,VAT 18306 3661' && doc.status === 'draft',
      `totals: 2.5 h × 80 less 10 % + 20 % VAT, 3 × 10.70 with 7 % inside, 0.99 without tax, 3 × 1.02 + 20 % rounded per line (${JSON.stringify({ s: doc.subtotalCents, d: doc.discountCents, t: doc.taxCents, total: doc.totalCents, taxes })})`,
    )
    const line = (await m('POST', `/invoices/${doc.id}/lines`, { description: 'Extra', quantity: 1, unitCents: 1000, taxRateId: vat.id })).body
    const changed = await m('PATCH', `/invoices/${doc.id}/lines/${line.id}`, { quantity: 2 })
    ok(changed.status === 200 && (await m('GET', `/invoices/${doc.id}`)).body.totalCents === 25276 + 2400 && (await m('DELETE', `/invoices/${doc.id}/lines/${line.id}`)).status === 200 && (await m('GET', `/invoices/${doc.id}`)).body.totalCents === 25276, 'a line added, changed and removed in a draft: the total follows')

    // Numbers: made at once, none shared, one after another, per kind and year.
    const many = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? m : m2)('POST', '/invoices', { customerId: i % 2 ? ann.id : bob.id })))
    const bobByMax = many.filter((r, i) => i % 2 === 0)
    const seqs = many.filter((r) => r.status === 200).map((r) => r.body.seq).sort((a, b) => a - b)
    const year = new Date().getUTCFullYear()
    ok(
      bobByMax.every((r) => r.status === 404) && many.filter((r) => r.status === 200).length === 6 && new Set(seqs).size === 6 && seqs.every((s, i, a) => !i || s === a[i - 1] + 1) && many.every((r) => r.status !== 200 || new RegExp(`^INV-(${year - 1}|${year}|${year + 1})-\\d{4}$`).test(r.body.number)),
      `twelve invoices made at once: Max may not invoice Mia's Bob (404), Mia's six get six numbers one after another (${many.map((r) => r.body.number ?? r.status).join(' ')})`,
    )

    // Sent by e-mail with a pay link, paid in two parts, then paid.
    const sent = await m('POST', `/invoices/${doc.id}/send`)
    const mail = sqlite(join(iapp, 'data.db'), `(db) => db.query("select \\"to\\", subject, text from mail_outbox where \\"to\\" = 'ann@client.test' order by id desc").all()`)
    ok(sent.status === 200 && sent.body.doc.status === 'sent' && sent.body.mailed === 1 && sent.body.link?.includes('/#/pay/') && mail.length === 1 && mail[0].text.includes(doc.number) && mail[0].text.includes('$252.76') && mail[0].text.includes(sent.body.link), `send: the invoice is e-mailed to the client with its sums and a pay link for $252.76 (${JSON.stringify(mail[0] ?? sent.body).slice(0, 300)})`)
    ok((await m('POST', `/invoices/${doc.id}/lines`, { description: 'Late', quantity: 1, unitCents: 1 })).status === 409 && (await m('POST', `/invoices/${doc.id}/accept`)).status === 409, 'a sent invoice takes no new lines; an invoice cannot be accepted (409)')
    const part = await m('POST', `/invoices/${doc.id}/mark-paid`, { amountCents: 10000 })
    const afterPart = (await m('GET', `/invoices/${doc.id}`)).body
    const shown = await session(IPORT)('GET', `/pay/link/${sent.body.link.split('/').pop()}`)
    ok(part.status === 200 && afterPart.status === 'partly_paid' && afterPart.owedCents === 15276 && shown.body.amountCents === 15276, `a bank transfer of $100: partly paid, $152.76 owed, and the pay link now asks for that (${afterPart.status} ${afterPart.owedCents} ${shown.body.amountCents})`)
    const over = await m('POST', `/invoices/${doc.id}/mark-paid`, { amountCents: 15277 })
    const rest = await m('POST', `/invoices/${doc.id}/mark-paid`, { amountCents: 15276 })
    const paid = (await m('GET', `/invoices/${doc.id}`)).body
    ok(over.status === 409 && rest.status === 200 && paid.status === 'paid' && paid.paidCents === 25276 && paid.owedCents === 0 && (await m('POST', `/invoices/${doc.id}/void`)).status === 409, 'more than is owed is refused; the rest makes it paid; a paid invoice cannot be voided')

    // PDF and paper: the total in the bytes, for its owner only.
    const pdf = await m('GET', `/invoices/${doc.id}/pdf`)
    const print = await m('GET', `/invoices/${doc.id}/print`)
    ok(pdf.status === 200 && pdf.headers.get('content-type') === 'application/pdf' && String(pdf.body).startsWith('%PDF-1.4') && String(pdf.body).includes('($252.76)') && String(pdf.body).includes(`Invoice ${doc.number})`) && print.status === 200 && String(print.body).includes('$252.76') && String(print.body).includes('@media print'), `the PDF carries the number and the total $252.76; the printable page too (${String(pdf.body).length} characters, ${pdf.headers.get('content-type')})`)
    ok((await m2('GET', `/invoices/${doc.id}/pdf`)).status === 404 && (await m2('GET', `/invoices/${doc.id}`)).status === 404 && !(await m2('GET', '/invoices')).body.rows.length && (await m2('GET', '/invoices/summary')).body.owedCents === 0, "manager Max gets none of Mia's invoices, PDFs or sums")

    // A credit note, and a quote that becomes an invoice.
    const inv2 = (await m('POST', '/invoices', { customerId: bob.id, lines: [{ description: 'Rent', quantity: 1, unitCents: 80000, taxRateId: vat.id }] })).body
    await m('POST', `/invoices/${inv2.id}/send`)
    const note = await m('POST', `/invoices/${inv2.id}/credit`, { lines: [{ lineId: (await m('GET', `/invoices/${inv2.id}`)).body.lines[0].id, quantity: 0.5 }] })
    const half = (await m('GET', `/invoices/${inv2.id}`)).body
    const again = await m('POST', `/invoices/${inv2.id}/credit`, { lines: [{ lineId: half.lines[0].id, quantity: 0.5 }] })
    const third = await m('POST', `/invoices/${inv2.id}/credit`, {})
    ok(note.status === 200 && /^CN-\d{4}-\d{4}$/.test(note.body.number) && note.body.totalCents === 48000 && half.status === 'partly_paid' && half.owedCents === 48000 && again.status === 200 && (await m('GET', `/invoices/${inv2.id}`)).body.status === 'paid' && third.status === 409, `a credit note of half the rent leaves $480 owed; a second half credits the rest (paid); a third would exceed the invoice (${note.body.number} ${half.owedCents} ${third.status})`)
    const quote = (await m('POST', '/invoices', { kind: 'quote', customerId: bob.id, lines: [{ description: 'Kitchen', quantity: 1, unitCents: 250000, taxRateId: vat.id }] })).body
    const early = await m('POST', `/invoices/${quote.id}/invoice`)
    await m('POST', `/invoices/${quote.id}/send`)
    const fromQuote = await m('POST', `/invoices/${quote.id}/invoice`)
    const quote2 = (await m('POST', '/invoices', { kind: 'quote', customerId: bob.id, lines: [{ description: 'Porch', quantity: 1, unitCents: 1000 }] })).body
    await m('POST', `/invoices/${quote2.id}/send`)
    await m('POST', `/invoices/${quote2.id}/accept`)
    const both = await Promise.all([m('POST', `/invoices/${quote2.id}/invoice`), m('POST', `/invoices/${quote2.id}/invoice`)])
    const ofQuote2 = sqlite(join(iapp, 'data.db'), `(db) => db.query("select id from invoices where quote_id = ${Number(quote2.id)}").all()`)
    ok(both.map((r) => r.status).sort().join() === '200,409' && ofQuote2.length === 1, `two requests at once to invoice one quote: one invoice, the other answers 409 (${both.map((r) => r.status).join(',')}; ${ofQuote2.length} invoice(s))`)
    ok(/^Q-\d{4}-\d{4}$/.test(quote.number) && early.status === 409 && fromQuote.status === 200 && fromQuote.body.kind === 'invoice' && fromQuote.body.quoteId === quote.id && fromQuote.body.totalCents === 300000 && (await m('GET', `/invoices/${quote.id}`)).body.status === 'accepted' && (await m('POST', `/invoices/${quote.id}/invoice`)).status === 409, `a sent quote becomes a draft invoice of the same lines, once; the quote is accepted (${quote.number} → ${fromQuote.body.number})`)

    // Invoices from records: hours × the client's rate, each visit once; a void invoice lets them go.
    for (const [day, hours] of [
      ['2026-11-03', 2],
      ['2026-11-10', 3],
    ])
      await m('POST', '/visits', { day, hours, clientId: ann.id, note: `Session ${day}` })
    const fromVisits = await m('POST', '/invoices/from/visits', { customerId: ann.id })
    const twice = await m('POST', '/invoices/from/visits', { customerId: ann.id })
    await m('POST', `/invoices/${fromVisits.body.id}/send`)
    const fromVisitsLink = (await m('POST', `/invoices/${fromVisits.body.id}/link`)).body.link
    const lines = (await m('GET', `/invoices/${fromVisits.body.id}`)).body.lines ?? []
    await m('POST', `/invoices/${fromVisits.body.id}/void`)
    const freed = await m('POST', '/invoices/from/visits', { customerId: ann.id })
    const voidLink = await session(IPORT)('GET', `/pay/link/${String(fromVisitsLink ?? '').split('/').pop()}`)
    ok(
      fromVisits.status === 200 && lines.length === 2 && lines[0].qtyMilli === 2000 && lines[0].unitCents === 8000 && lines[0].taxName === 'VAT' && fromVisits.body.totalCents === 48000 && twice.status === 409 && freed.status === 200 && voidLink.status === 404 && (await m2('POST', '/invoices/from/visits', { customerId: ann.id })).status === 404,
      `from visits: 5 h × $80 + VAT = $480 on a draft, each visit once; voided, they can be invoiced again and its pay link is gone; Max may not (${fromVisits.body.totalCents} ${twice.status} ${freed.status})`,
    )

    // The monthly run: one invoice per client and month, e-mailed to that client only; a second run makes none.
    await m('POST', '/memberships', { student: 'Ann junior', feeCents: 12000, clientId: ann.id, status: 'active' })
    await m('POST', '/memberships', { student: 'Bob junior', feeCents: 9000, clientId: bob.id, status: 'active' })
    await m('POST', '/memberships', { student: 'Bob paused', feeCents: 7000, clientId: bob.id, status: 'paused' })
    writeFileSync(file('run-monthly.ts'), "import { monthlyRun } from './app/api/_invoices'\nconsole.log(JSON.stringify([await monthlyRun('memberships', '2031-01'), await monthlyRun('memberships', '2031-01')]))\nprocess.exit(0)\n")
    const run = spawnSync('bun', ['run-monthly.ts'], { cwd: iapp, encoding: 'utf8', env: { ...process.env, APP_URL: `http://localhost:${IPORT}` } })
    rmSync(file('run-monthly.ts'), { force: true })
    const monthly = sqlite(join(iapp, 'data.db'), `(db) => db.query("select customer_id AS customerId, total_cents AS totalCents, status, number from invoices where period = '2031-01' order by customer_id").all()`)
    const monthMail = sqlite(join(iapp, 'data.db'), `(db) => db.query("select \\"to\\", text from mail_outbox where text like '%(2031-01)%'").all()`)
    const toBob = monthMail.filter((x) => x.to === 'bob@client.test')
    ok(
      run.stdout.trim().split('\n').pop() === '[2,0]' && monthly.length === 2 && monthly.map((x) => x.totalCents).join() === '14400,10800' && monthly.every((x) => x.status === 'sent') && monthMail.length === 2 && toBob.length === 1 && toBob[0].text.includes('Bob junior') && !toBob[0].text.includes('Ann junior') && !toBob[0].text.includes('Bob paused'),
      `the monthly run of 2031-01: an invoice per client of their active fees, each e-mailed to its client; run twice, it makes none the second time (${run.stdout.trim()}${run.stderr.slice(0, 200)} ${JSON.stringify(monthly)})`,
    )

    // A client account: only its own client's sent documents, their PDF, paying what is owed.
    const invite = await m('POST', '/client-access', { clientId: bob.id, email: 'bob.portal@client.test', name: 'Bob' })
    const portal = session(IPORT)
    await portal('POST', '/client-auth/join', { token: String(invite.body?.link ?? '').split('/').pop(), password: 'secret123' })
    const mine = (await portal('GET', '/client-invoices')).body
    const ids = (mine.rows ?? []).map((r) => r.id)
    const bobMonthly = monthly.find((x) => x.customerId === bob.id)
    const bobDoc = (mine.rows ?? []).find((r) => r.number === bobMonthly?.number)
    const pay = bobDoc ? await portal('POST', `/client-invoices/${bobDoc.id}/pay`) : { status: 0 }
    ok(
      mine.rows?.length > 0 && !ids.includes(doc.id) && (mine.rows ?? []).every((r) => r.status !== 'draft') && (await portal('GET', `/client-invoices/${doc.id}`)).status === 404 && (await portal('GET', `/client-invoices/${doc.id}/pdf`)).status === 404 && (await portal('POST', `/client-invoices/${doc.id}/pay`)).status === 404 && bobDoc && String((await portal('GET', `/client-invoices/${bobDoc.id}/pdf`)).body).includes('($108.00)') && pay.status === 200 && (await portal('GET', '/invoices')).status === 401,
      `Bob's account sees only Bob's sent documents and their PDF, pays what Bob owes, and gets none of Ann's (${JSON.stringify(mine.rows?.map((r) => `${r.number}:${r.status}`))} ${pay.status})`,
    )

    // Payments follow what is owed. Bob pays $100 online (pending at Stripe); a $60 bank transfer comes in meanwhile.
    const owe100 = async (description) => {
      const made = (await m('POST', '/invoices', { customerId: bob.id, lines: [{ description, quantity: 1, unitCents: 10000 }] })).body
      await m('POST', `/invoices/${made.id}/send`)
      return made
    }
    const startPay = async (id) => {
      const r = await portal('POST', `/client-invoices/${id}/pay`)
      const form = checkouts.at(-1) ?? {}
      return { status: r.status, session: `cs_inv_${checkouts.length}`, ref: Number(form.client_reference_id), cents: Number(form['line_items[0][price_data][unit_amount]']) }
    }
    const transfer = await owe100('Pending then transfer')
    const first = await startPay(transfer.id)
    const bank = await m('POST', `/invoices/${transfer.id}/mark-paid`, { amountCents: 6000 })
    const second = await startPay(transfer.id)
    const closedFirst = checkouts.some((c) => c._path === `/v1/checkout/sessions/${first.session}/expire`)
    ok(first.status === 200 && first.cents === 10000 && bank.status === 200 && second.status === 200 && second.cents === 4000 && second.ref !== first.ref && closedFirst, `a $60 transfer while Bob's $100 payment is pending: his next Pay asks for the $40 left, on a new charge, and the $100 checkout is closed at Stripe (${first.cents} then ${second.cents}; closed ${closedFirst})`)
    const staleMark = await m('POST', `/payments/${first.ref}/mark-paid`)
    ok(staleMark.status === 409 && (await m('GET', `/payments/${first.ref}`)).body.status !== 'paid', `staff cannot mark the set-aside $100 charge paid by hand (${staleMark.status})`)
    const late = await hook(first.session, first.ref, 10000)
    const lateCharge = (await m('GET', `/payments/${first.ref}`)).body
    ok(late === 200 && lateCharge.status === 'paid' && String(lateCharge.problem ?? '').includes('overpaid by 60'), `Stripe still confirms the first $100: recorded, with the $60 overpayment noted on it (${lateCharge.status} ${lateCharge.problem})`)

    const busy = await owe100('Pending then void, then credit')
    const paying = await startPay(busy.id)
    const voidWhilePending = await m('POST', `/invoices/${busy.id}/void`)
    ok(paying.cents === 10000 && voidWhilePending.status === 409 && (await m('GET', `/invoices/${busy.id}`)).body.status === 'sent', `an invoice with a payment pending at Stripe is not voided (${voidWhilePending.status})`)
    const busyLine = (await m('GET', `/invoices/${busy.id}`)).body.lines[0]
    await m('POST', `/invoices/${busy.id}/credit`, { lines: [{ lineId: busyLine.id, quantity: 0.5 }] })
    const afterCredit = await startPay(busy.id)
    const byHand = await m('POST', `/payments/${afterCredit.ref}/mark-paid`)
    const settled = (await m('GET', `/invoices/${busy.id}`)).body
    ok(afterCredit.cents === 5000 && byHand.status === 200 && byHand.body.amountCents === 5000 && settled.status === 'paid' && settled.paidCents === 5000 && settled.owedCents === 0, `a $50 credit note while paying: the next Pay asks for $50; marked paid by hand, the charge is $50 and the invoice is paid, not overpaid (${afterCredit.cents} ${byHand.body.amountCents} ${settled.paidCents})`)

    // The clerk: no invoices for other people's clients, no line changes, no client names.
    const clerk = session(IPORT)
    await addPerson(admin, { email: 'clerk@inv.test', name: 'clerk', role: 'clerk', port: IPORT })
    await clerk('POST', '/auth/login', { email: 'clerk@inv.test', password: 'secret123' })
    const zed = (await m('POST', '/clients', { name: 'Zorana Quist', email: 'zq@client.test' })).body
    const handed = await clerk('POST', '/invoices', { customerId: zed.id })
    ok(handed.status === 403 && !(await m('GET', `/invoices?customerId=${zed.id}`)).body.rows.length, `a clerk (invoices of their own, no reassign) may not make an invoice for Mia's client (${handed.status})`)
    const draft = (await m('POST', '/invoices', { customerId: zed.id, lines: [{ description: 'Clerk draft', quantity: 1, unitCents: 500 }] })).body
    const clerkId = sqlite(join(iapp, 'data.db'), `(db) => db.query("select id from users where email = 'clerk@inv.test'").get()`)?.id
    sqlite(join(iapp, 'data.db'), `(db) => { db.run("update invoices set owner_id = ${Number(clerkId)} where id = ${Number(draft.id)}"); db.run("update invoice_lines set owner_id = ${Number(clerkId)} where invoice_id = ${Number(draft.id)}"); return 1 }`)
    const theirs = (await clerk('GET', `/invoices/${draft.id}`)).body
    const lineCodes = [
      (await clerk('POST', `/invoices/${draft.id}/lines`, { description: 'More', quantity: 1, unitCents: 1 })).status,
      (await clerk('PATCH', `/invoices/${draft.id}/lines/${theirs.lines?.[0]?.id}`, { quantity: 9 })).status,
      (await clerk('DELETE', `/invoices/${draft.id}/lines/${theirs.lines?.[0]?.id}`)).status,
    ]
    ok(theirs.id === draft.id && lineCodes.every((c) => c === 403) && (await clerk('GET', `/invoices/${draft.id}`)).body.totalCents === 500, `a clerk with lines read-only may not add, change or remove lines of their own draft (${lineCodes.join(',')})`)
    const clerkList = (await clerk('GET', '/invoices')).body.rows ?? []
    const clerkPrint = String((await clerk('GET', `/invoices/${draft.id}/print`)).body)
    const clerkPdf = String((await clerk('GET', `/invoices/${draft.id}/pdf`)).body)
    // A client handed to another manager takes its invoices and their charges along: the old owner reaches none of them.
    const hal = (await m('POST', '/clients', { name: 'Hal', email: 'hal@client.test' })).body
    const halInv = (await m('POST', '/invoices', { customerId: hal.id, lines: [{ description: 'Handover', quantity: 1, unitCents: 30000 }] })).body
    await m('POST', `/invoices/${halInv.id}/send`)
    await m('POST', `/invoices/${halInv.id}/mark-paid`, { amountCents: 5000 })
    await m('POST', `/invoices/${halInv.id}/link`)
    const halCharges = (await m('GET', `/payments?table=invoices&rowId=${halInv.id}`)).body.rows ?? []
    const dueCharge = halCharges.find((p) => p.status === 'due')
    const manual = halCharges.find((p) => p.status === 'paid')
    const maxId = sqlite(join(iapp, 'data.db'), `(db) => db.query("select id from users where email = 'max@inv.test'").get()`)?.id
    const handover = await admin('POST', '/clients/bulk', { ids: [hal.id], set: { ownerId: maxId } })
    const miaList = (await m('GET', `/payments?table=invoices&rowId=${halInv.id}`)).body.rows ?? []
    const miaAll = (await m('GET', '/payments?limit=500')).body.rows ?? []
    const miaTries = [
      (await m('GET', `/payments/${dueCharge?.id}`)).status,
      (await m('POST', `/payments/${dueCharge?.id}/mark-paid`)).status,
      (await m('POST', `/payments/${dueCharge?.id}/link`)).status,
      (await m('POST', `/payments/${dueCharge?.id}/pay`)).status,
      (await m('POST', `/payments/${manual?.id}/mark-refunded`)).status,
    ]
    const stillOwed = (await m2('GET', `/invoices/${halInv.id}`)).body
    const maxList = (await m2('GET', `/payments?table=invoices&rowId=${halInv.id}`)).body.rows ?? []
    ok(
      halCharges.length === 2 && dueCharge && manual && handover.status === 200 && !miaList.length && !miaAll.some((p) => p.paidId === halInv.id && p.paidTable === 'invoices') && miaTries.every((c) => c === 404) && stillOwed.status === 'partly_paid' && stillOwed.owedCents === 25000 && maxList.length === 2,
      `after the admin hands Mia's client to Max, Mia cannot list, read, pay, link, mark paid or refund its invoice's charges (${miaList.length} listed; ${miaTries.join(',')}); the invoice stays partly paid with $250 owed (${stillOwed.status} ${stillOwed.owedCents}); Max sees both (${maxList.length})`,
    )
    const maxMarks = await m2('POST', `/payments/${dueCharge?.id}/mark-paid`)
    ok(maxMarks.status === 200 && (await m2('GET', `/invoices/${halInv.id}`)).body.status === 'paid', `Max, the new owner, marks the $250 paid (${maxMarks.status})`)
    ok(clerkList.some((r) => r.id === draft.id) && clerkList.every((r) => r.customerName == null) && theirs.customerName == null && !clerkPrint.includes('Zorana') && !clerkPdf.includes('Zorana') && String((await m('GET', `/invoices/${draft.id}/print`)).body).length > 0, `client names hidden from the clerk stay hidden on invoices: list, card, printable page and PDF (${JSON.stringify(clerkList.map((r) => r.customerName))} ${theirs.customerName})`)
  } finally {
    await stopServer()
    stripeApi.close()
  }

  // A move line of the clients' bulk hand-over reformatted by hand still counts: a table made below it gets its move. One
  // taken out is named, with what to write, instead of a table below it silently getting none.
  {
    const made = icli('add', 'entity', 'projects', 'name:text:required', 'client:ref:clients:required')
    const projectMove = 'await tx.update(projects).set({ ownerId: set.ownerId }).where(inArray(projects.clientId, ids))'
    const had = read('app/api/clients.ts').includes(projectMove)
    const byHand = 'await tx\n          .update(projects)\n          .set({ ownerId: set.ownerId })\n          .where(inArray(projects.clientId, ids))'
    writeFileSync(file('app/api/clients.ts'), read('app/api/clients.ts').replace(projectMove, byHand))
    const tasks = icli('add', 'entity', 'tasks', 'title:text:required', 'project:ref:projects:required')
    const taskMove = 'await tx.update(tasks).set({ ownerId: set.ownerId }).where(inArray(tasks.projectId, tx.select({ id: projects.id }).from(projects).where(inArray(projects.clientId, ids))))'
    const gotTasks = read('app/api/clients.ts').includes(taskMove)
    const reformatted = read('app/api/clients.ts')
    writeFileSync(file('app/api/clients.ts'), reformatted.replace(byHand, '@@gone').split('\n').filter((l) => !l.includes('@@gone') && !l.includes('await tx.update(tasks)')).join('\n'))
    const without = read('app/api/clients.ts')
    const steps = icli('add', 'entity', 'steps', 'title:text:required', 'task:ref:tasks:required')
    const named = steps.stdout.split('\n').find((l) => l.includes('by hand: app/api/clients.ts: projects has no owner move'))
    ok(
      made.status === 0 && had && tasks.status === 0 && gotTasks && !without.includes('update(projects)') && steps.status === 0 && !!named && named.includes('so steps below it got none') && named.includes(`write there ${projectMove} and ${taskMove} and await tx.update(steps)`) && named.includes("add 'projects' to OWNER_STAYS") && read('app/api/clients.ts') === without,
      `a projects move reformatted by hand: tasks made below it get their move (${gotTasks}); with the moves taken out, steps made below them get none and the add names it (${named?.trim().slice(0, 300) ?? steps.stdout.slice(-300)})`,
    )
  }

  // Every text of the invoice pages, PDF, mail and messages in each language.
  for (const lang of ['ru', 'es', 'de', 'pt', 'fr']) {
    const dir = join(base, `lang-${lang}`)
    const madeLang = createSync(['app', '--lang', lang, '--no-install'], { cwd: (mkdirSync(dir, { recursive: true }), dir), encoding: 'utf8' })
    const lapp = join(dir, 'app')
    const steps = [
      ['add', 'entity', 'clients', 'name:text:required', 'email:email', 'rate:money'],
      ['add', 'entity', 'visits', 'day:date:required', 'hours:int:required', 'client:ref:clients:required'],
      ['add', 'accounts', 'client', '--record', 'clients', '--sees', 'visits'],
      ['add', 'invoices', '--customer', 'clients', '--accounts', 'client'],
      ['add', 'invoices', '--from', 'visits'],
    ].map((a) => spawnSync('node', [CLI, ...a], { cwd: lapp, encoding: 'utf8' }))
    const { translations } = await import(pathToFileURL(join(ROOT, 'src', 'commands', 'check.mjs')))
    const warnings = translations(lapp, JSON.parse(readFileSync(join(lapp, 'crmrails.json'), 'utf8')))
    const missing = warnings.filter((w) => !w.message.includes('TODO')).map((w) => w.message)
    const scan = spawnSync('bun', [join(ROOT, 'scripts', 'i18n-scan.ts'), join(lapp, 'app', 'ui')], { encoding: 'utf8' })
    const raw = scan.stdout.trim() ? JSON.parse(scan.stdout).map((p) => p.text) : ['scan failed']
    ok(madeLang.status === 0 && steps.every((r) => r.status === 0) && missing.length === 0 && raw.length === 0, `--lang ${lang}: every text of invoices has a ${lang} entry, no raw UI text (${JSON.stringify({ failed: steps.filter((r) => r.status).map((r) => r.stderr.trim().slice(0, 120)), missing: missing.slice(0, 4), raw: raw.slice(0, 4) })})`)
  }
}

// ---- notifications beyond e-mail: notify() in every app, add notifications (Telegram, SMS), the probes, a server with fakes ----
async function notificationsSection() {
  const base = join(work, 'notify')
  mkdirSync(base, { recursive: true })
  const napp = join(base, 'app')
  const ncli = (...args) => spawnSync('node', [CLI, ...args], { cwd: napp, encoding: 'utf8' })
  const file = (rel) => join(napp, rel)
  const read = (rel) => readFileSync(file(rel), 'utf8')
  const checkOf = (r = ncli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`)).slice(0, 700)
  /** check with these edits in place, then the files as they were. */
  const broken = (edits) => {
    const originals = edits.map(([rel, from, to]) => [file(rel), edit(file(rel), from, to)])
    try {
      return checkOf()
    } finally {
      for (const [path, text] of originals.reverse()) writeFileSync(path, text)
    }
  }

  ok(createSync(['app'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for notifications')
  const agents = read('AGENTS.md')
  const help = ncli('help', 'notifications')
  ok(
    help.status === 0 && ['add notifications --channels telegram,sms', 'X-Telegram-Bot-Api-Secret-Token', 'SMS_DAILY_PER_PERSON', 'Vonage', 'Not built: browser push'].every((x) => help.stdout.includes(x)) && pointsTo(agents, 'notifications') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES && read('app/api/_notify.ts').includes('export async function notify('),
    `crmrails help notifications prints the recipe; every app has notify(); AGENTS.md points to it in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  const adds = [
    ncli('add', 'entity', 'clients', 'name:text:required', 'email:email', 'phone:text'),
    ncli('add', 'entity', 'visits', 'day:date:required', 'client:ref:clients:required'),
    ncli('add', 'entity', 'stylists', 'name:text:required', '--shared'),
    ncli('add', 'booking', 'appointments', '--resource', 'stylists'),
    ncli('add', 'tasks', '--on', 'clients', '--remind', '1h'),
    ncli('add', 'reminder', 'appointments.startsAt', '--before', '1d', '--to', 'clientEmail'),
    ncli('add', 'accounts', 'client', '--record', 'clients', '--sees', 'visits'),
  ]
  ok(adds.every((r) => r.status === 0), `clients, visits, a booking, tasks, reminders and client accounts (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  // Without add notifications: the generated code calls notify(), which sends e-mail as before.
  const plain = checkOf()
  ok(
    plain.ok && read('app/jobs/_scheduler.ts').includes("await notify(mail.to, { kind: reminder.kind ?? 'reminder', ...mail })") && read('app/api/_appointments.ts').includes("await notify(row.clientEmail, { kind: 'booking'") && read('app/api/tasks.ts').includes("kind: 'assignment'") && !existsSync(file('app/api/_telegram.ts')),
    `before add notifications reminders, bookings and task assignments go through notify() (e-mail only) and check is green (${brief(plain)})`,
  )

  const refusals = [
    [ncli('add', 'notifications'), 'usage: crmrails add notifications'],
    [ncli('add', 'notifications', '--channels', 'telegram,push'), 'push: unknown channel; choose from telegram, sms'],
    [ncli('add', 'notifications', '--channels', 'email'), 'e-mail is always on'],
    [ncli('add', 'notifications', '--channels', 'sms', '--to', 'x'), 'unknown option --to'],
  ]
  ok(refusals.every(([r, text]) => r.status !== 0 && r.stderr.includes(text)) && !existsSync(file('app/db/notify.ts')), `add notifications refuses unknown channels and options before writing anything (${refusals.map(([r]) => r.stderr.trim().split('\n')[0]).join(' | ')})`)
  const mailBefore = read('app/api/_mail.ts')
  writeFileSync(file('app/api/_mail.ts'), mailBefore + '\n// my change\n')
  const changed = ncli('add', 'notifications', '--channels', 'telegram')
  writeFileSync(file('app/api/_mail.ts'), mailBefore)
  ok(changed.status !== 0 && changed.stderr.includes('app/api/_mail.ts was changed by hand') && !existsSync(file('app/db/notify.ts')), `a hand-changed outbox file is not overwritten (${changed.stderr.trim().slice(0, 200)})`)

  const telegram = ncli('add', 'notifications', '--channels', 'telegram')
  const again = ncli('add', 'notifications', '--channels', 'telegram')
  const sms = ncli('add', 'notifications', '--channels', 'telegram,sms')
  ok(
    telegram.status === 0 && again.status === 0 && again.stdout.includes('nothing to add') && sms.status === 0 && sms.stdout.includes('added notifications by sms') && !sms.stdout.includes('app/api/_telegram.ts') &&
      ['app/api/_telegram.ts', 'app/api/telegram.ts', 'app/api/_sms.ts', 'app/api/sms.ts', 'app/api/outbox.ts', 'app/api/client-notify.ts', 'app/ui/pages/ClientNotify.tsx', 'app/ui/pages/Outbox.tsx'].every((f) => existsSync(file(f))) &&
      read('app/api/_mail.ts').includes('telegram, // app/api/_telegram.ts') && read('app/api/_mail.ts').includes('sms, // app/api/_sms.ts') &&
      read('app/ui/pages/Account.tsx').includes('#/account/notifications') && read('app/api/_notify.ts').includes('client: async ({ id, email })') &&
      JSON.stringify(JSON.parse(read('crmrails.json')).notifications) === JSON.stringify({ channels: ['telegram', 'sms'] }),
    `add notifications --channels telegram, again (nothing to add), then telegram,sms adds only SMS; the client cabinet gets the page (${[telegram, again, sms].map((r) => (r.stderr || r.stdout.split('\n')[0]).trim()).join(' | ')})`,
  )
  const t0 = Date.now()
  const green = checkOf()
  const took = Date.now() - t0
  ok(green.ok && green.tests.failed === 0 && ['outbox', 'telegram', 'sms'].every((x) => green.probe.notifications?.includes(x)), `check is green with notifications: the outbox, Telegram and SMS probes ran, in ${took} ms (${brief(green)} ${JSON.stringify(green.probe?.notifications)})`)

  // Broken on purpose: each guarantee once.
  const noSecret = broken([['app/api/telegram.ts', 'secret.length < 16 ||', 'false &&']])
  ok(!noSecret.ok && noSecret.errors.some((e) => e.check === 'notifications' && e.file === 'app/api/telegram.ts' && e.message.includes('wrong secret')), `a Telegram webhook that skips its secret fails the check (${brief(noSecret)})`)
  const fromBody = broken([['app/api/notify.ts', ".post('/telegram', rateLimit({ max: 10, windowSec: 600 }), async (c) => c.json(await telegramLink(me(c))))", ".post('/telegram', rateLimit({ max: 10, windowSec: 600 }), async (c) => {\n    const asked: { userId?: number } = await c.req.json().catch(() => ({}))\n    return c.json(await telegramLink(asked.userId ? { person: 'user', personId: asked.userId, email: '' } : me(c)))\n  })"]])
  ok(!fromBody.ok && fromBody.errors.some((e) => e.check === 'notifications' && e.file === 'app/api/notify.ts' && e.message.includes("bound manager A's account")), `a connect link made for the person named in the body fails the check (${brief(fromBody)})`)
  const noLimit = broken([['app/api/_notify.ts', '  if (mine.n >= perPerson) return', '  if (mine.n >= perPerson * 1000) return']])
  ok(!noLimit.ok && noLimit.errors.some((e) => e.check === 'notifications' && e.message.includes('SMS to one number')), `SMS without the per-number limit fail the check (${brief(noLimit)})`)
  const openOutbox = broken([
    ['app/api/outbox.ts', "import { requireRole, type Env } from './_guard'", "import { requireUser, type Env } from './_guard'"],
    ['app/api/outbox.ts', ".use('*', requireRole('admin'))", ".use('*', requireUser)"],
  ])
  ok(!openOutbox.ok && openOutbox.errors.some((e) => e.check === 'notifications' && e.file === 'app/api/outbox.ts' && e.message.includes('for admins only')), `an outbox open to managers fails the check (${brief(openOutbox)})`)
  const ping = broken([
    ['app/api/clients.ts', "import { t } from '../i18n'\n", "import { t } from '../i18n'\nimport { notify } from './_notify'\nimport { clientAccounts } from '../db/schema'\n"],
    ['app/api/clients.ts', '  // crmrails:client-routes', "  .post('/:id/ping', async (c) => {\n    const accounts = await db.select().from(clientAccounts).where(eq(clientAccounts.clientId, Number(c.req.param('id'))))\n    for (const a of accounts) await notify({ account: 'client', id: a.id }, { kind: 'reminder', text: 'Ping' })\n    return c.json({ ok: true })\n  })\n  // crmrails:client-routes"],
  ])
  ok(!ping.ok && ping.errors.some((e) => e.check === 'notifications' && e.file === 'app/api/clients.ts' && e.message.includes('POST /clients/:id/ping')), `a route that lets manager B message the client account of manager A's client fails the check (${brief(ping)})`)
  ok(checkOf().ok, 'putting them back makes check green')

  // The real server with a fake Bot API and a fake Twilio: connect, choose, fall back, retry, limit, STOP.
  const FPORT = await freePort()
  const NPORT = await freePort()
  const fake = await startFake('fake-notify.mjs', FPORT, { FAKE_TELEGRAM_TOKEN: 'bot-token-1', FAKE_TWILIO_SID: 'ACsmoke', FAKE_TWILIO_TOKEN: 'twilio-token-1' }, '/_log')
  const TG = 'smoke-telegram-secret-0123456789'
  const SS = 'smoke-sms-secret-0123456789'
  const appUrl = `http://localhost:${NPORT}`
  const env = {
    APP_URL: appUrl,
    MAIL_PROVIDER: '',
    TELEGRAM_BOT_TOKEN: 'bot-token-1',
    TELEGRAM_BOT_USERNAME: 'smoke_bot',
    TELEGRAM_WEBHOOK_SECRET: TG,
    TELEGRAM_API_URL: `http://127.0.0.1:${FPORT}`,
    SMS_PROVIDER: 'twilio',
    TWILIO_ACCOUNT_SID: 'ACsmoke',
    TWILIO_AUTH_TOKEN: 'twilio-token-1',
    TWILIO_FROM: '+15550000000',
    TWILIO_API_URL: `http://127.0.0.1:${FPORT}`,
    SMS_WEBHOOK_SECRET: SS,
    SMS_DAILY_PER_PERSON: '3',
    OUTBOX_BACKOFF_MS: '200',
  }
  const fakeLog = async () => (await fetch(`http://127.0.0.1:${FPORT}/_log`)).json()
  const fakeDo = (what) => fetch(`http://127.0.0.1:${FPORT}/${what}`, { method: 'POST' })
  const wait = async (cond, ms = 6000) => {
    for (let i = 0; i < ms / 100; i++) {
      if (await cond()) return true
      await new Promise((r) => setTimeout(r, 100))
    }
    return false
  }
  const outbox = (where) => sqlite(file('data.db'), `(db) => db.query("SELECT channel, kind, \\"to\\" AS t, status, attempts, error FROM mail_outbox WHERE ${where.replace(/"/g, '\\"')} ORDER BY id").all()`)
  /** What Telegram posts when someone writes to the bot. */
  const tgUpdate = (text, chat, secret = TG) => fetch(`${appUrl}/api/telegram/webhook/${secret}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret }, body: JSON.stringify({ update_id: 1, message: { message_id: 1, text, chat: { id: chat, type: 'private' } } }) })
  const codeOf = (res) => new URL(res.body.url).searchParams.get('start')
  await startServer(env, { cwd: napp, port: NPORT })
  try {
    const boss = session(NPORT)
    await boss('POST', '/auth/setup', { email: 'boss@notify.test', password: 'secret123', name: 'Boss' })
    await addPerson(boss, { email: 'mia@notify.test', name: 'Mia', port: NPORT })
    const mia = session(NPORT)
    await mia('POST', '/auth/login', { email: 'mia@notify.test', password: 'secret123' })
    const miaId = (await mia('GET', '/auth/me')).body.user.id

    // Connect Telegram: the link, then "/start <code>" from the chat; a wrong secret is turned away.
    const link = await mia('POST', '/notify/telegram')
    const code = codeOf(link)
    const forged = await tgUpdate(`/start ${code}`, 9001, 'wrong-telegram-secret-0123456789')
    const bound = await tgUpdate(`/start ${code}`, 9001)
    const settings = (await mia('GET', '/notify')).body
    ok(
      link.status === 200 && link.body.url.startsWith('https://t.me/smoke_bot?start=') && forged.status === 404 && bound.status === 200 && settings.telegram.connected && (await wait(async () => (await fakeLog()).telegram.some((m) => m.chat === '9001' && m.text.startsWith('Connected')))),
      `Connect Telegram: t.me/smoke_bot?start=<code>; the bot's webhook binds chat 9001 (a wrong secret: ${forged.status}) and the bot says so through the outbox (${JSON.stringify(settings.telegram)})`,
    )

    // Channel choice and fallback: assignments by Telegram; a reminder kind left alone goes by e-mail.
    ok((await mia('PUT', '/notify', { choices: { assignment: 'telegram' } })).status === 200, 'Mia picks Telegram for assignments')
    const task = await boss('POST', '/tasks', { title: 'Call the supplier', due: new Date(Date.now() + 86400_000).toISOString(), ownerId: miaId })
    const reached = await wait(async () => (await fakeLog()).telegram.some((m) => m.chat === '9001' && m.text.includes('Call the supplier')))
    const lead = await boss('POST', '/tasks', { title: 'Own task', due: new Date(Date.now() + 86400_000).toISOString() })
    ok(task.status === 200 && reached && lead.status === 200 && outbox(`kind = 'assignment'`).length === 1, `a task the boss gives Mia reaches her Telegram (one fetch to the Bot API); the boss's own task notifies nobody (${JSON.stringify(outbox(`kind = 'assignment'`))})`)
    // The outbox row keeps Telegram's message_id (the fake answers its count of messages).
    const sentRow = sqlite(file('data.db'), `(db) => db.query("SELECT provider_id AS providerId FROM mail_outbox WHERE channel = 'telegram' AND kind = 'assignment' AND status = 'sent'").get()`)
    const tgSent = (await fakeLog()).telegram
    const tgIndex = tgSent.findIndex((m) => m.chat === '9001' && m.text.includes('Call the supplier'))
    ok(sentRow?.providerId === String(tgIndex + 1), `the outbox row of a sent Telegram message keeps Telegram's message_id (${JSON.stringify({ sentRow, tgIndex })})`)

    // Problems of the app: an admin may route them to Telegram; a manager cannot choose that kind.
    await tgUpdate(`/start ${codeOf(await boss('POST', '/notify/telegram'))}`, 9100)
    const bossKinds = (await boss('GET', '/notify')).body.kinds?.map((k) => k.key) ?? []
    const miaKinds = (await mia('GET', '/notify')).body.kinds?.map((k) => k.key) ?? []
    const bossProblems = await boss('PUT', '/notify', { choices: { problems: 'telegram' } })
    const miaProblems = await mia('PUT', '/notify', { choices: { assignment: 'telegram', problems: 'telegram' } })
    ok(bossKinds.includes('problems') && !miaKinds.includes('problems') && bossProblems.status === 200 && bossProblems.body.choices?.problems === 'telegram' && miaProblems.status === 400, `an admin routes the app's problems to Telegram; a manager is not offered that kind and cannot choose it (${JSON.stringify({ boss: bossProblems.status, mia: miaProblems.status, miaError: miaProblems.body?.error })})`)
    await mia('PUT', '/notify', { choices: { assignment: 'telegram', reminder: 'email' } })
    const miaRows = () => outbox(`"to" = 'mia@notify.test' AND channel = 'email'`)
    const before = miaRows().length
    await fakeDo('_block?chat=9001')
    await boss('POST', '/tasks', { title: 'Blocked bot', due: new Date(Date.now() + 86400_000).toISOString(), ownerId: miaId })
    const dropped = await wait(async () => outbox(`channel = 'telegram' AND status = 'failed' AND error LIKE '%disconnected%'`).length === 1)
    const fellBack = await boss('POST', '/tasks', { title: 'After the block', due: new Date(Date.now() + 86400_000).toISOString(), ownerId: miaId })
    ok(dropped && !(await mia('GET', '/notify')).body.telegram.connected && fellBack.status === 200 && miaRows().length === before + 1, `a bot the person blocked (403) is not tried again and the chat is disconnected; the next assignment falls back to e-mail (${JSON.stringify(outbox(`channel = 'telegram' AND status = 'failed'`))})`)

    // Retry with backoff: the Bot API fails twice, the third try goes through.
    await tgUpdate(`/start ${codeOf(await mia('POST', '/notify/telegram'))}`, 9002)
    await mia('PUT', '/notify', { choices: { assignment: 'telegram' } })
    await fakeDo('_fail?n=2')
    await boss('POST', '/tasks', { title: 'Retry me', due: new Date(Date.now() + 86400_000).toISOString(), ownerId: miaId })
    const retried = await wait(async () => (await fakeLog()).telegram.some((m) => m.chat === '9002' && m.text.includes('Retry me')), 10_000)
    const row = outbox(`channel = 'telegram' AND "to" = '9002' AND kind = 'assignment'`)[0]
    ok(retried && row?.status === 'sent' && row.attempts === 3 && (await fakeLog()).failed === 2, `a message the Bot API refused twice is sent on the third try, 200 ms then 400 ms later (${JSON.stringify(row)})`)

    // SMS: a confirmed number only, the daily limit per number (3 here, the code included), then e-mail; STOP.
    const phone = '+491700000001'
    const sent = await mia('POST', '/notify/phone', { phone: '+49 170 0000001' })
    const smsCode = (await wait(async () => (await fakeLog()).sms.some((m) => m.to === phone))) ? (await fakeLog()).sms.find((m) => m.to === phone).body.match(/\d{6}/)[0] : ''
    const early = await mia('PUT', '/notify', { choices: { assignment: 'sms' } })
    const confirmed = await mia('POST', '/notify/phone/confirm', { code: smsCode })
    ok(sent.status === 200 && early.status === 400 && confirmed.status === 200 && confirmed.body.phone?.verified && (await mia('PUT', '/notify', { choices: { assignment: 'sms' } })).status === 200, `the code reaches the fake Twilio from +15550000000; SMS can be chosen only after it came back (${JSON.stringify(confirmed.body.phone)})`)
    for (const title of ['Sms one', 'Sms two', 'Sms three', 'Sms four']) await boss('POST', '/tasks', { title, due: new Date(Date.now() + 86400_000).toISOString(), ownerId: miaId })
    await wait(async () => (await fakeLog()).sms.filter((m) => m.to === phone).length >= 3)
    await new Promise((r) => setTimeout(r, 300))
    const smsGot = (await fakeLog()).sms.filter((m) => m.to === phone).map((m) => m.body)
    const limited = outbox(`channel = 'sms' AND status = 'limited'`)
    ok(smsGot.length === 3 && smsGot.some((b) => b.includes('Sms one')) && smsGot.some((b) => b.includes('Sms two')) && limited.length === 2 && outbox(`channel = 'email' AND "to" = 'mia@notify.test' AND kind = 'assignment'`).length >= 3, `SMS_DAILY_PER_PERSON=3: the code and two assignments by SMS; the next two are kept as 'limited' and go by e-mail (${JSON.stringify(smsGot)})`)
    const twilioSig = (form) => createHmac('sha1', 'twilio-token-1').update(`${appUrl}/api/sms/inbound/${SS}` + Object.keys(form).sort().map((k) => k + form[k]).join('')).digest('base64')
    const reply = (form, sig = twilioSig(form)) => fetch(`${appUrl}/api/sms/inbound/${SS}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body: new URLSearchParams(form).toString() })
    const fakeStop = await reply({ From: phone, Body: 'STOP' }, 'forged')
    const realStop = await reply({ From: phone, Body: 'STOP' })
    const after = (await mia('GET', '/notify')).body.phone
    ok(fakeStop.status === 404 && realStop.status === 200 && after?.stopped, `STOP signed by Twilio stops SMS to the number; an unsigned one is turned away (${fakeStop.status}, ${realStop.status}, ${JSON.stringify(after)})`)

    // The outbox page: admins only, failures with the provider's answer.
    const failed = await boss('GET', '/outbox?status=failed')
    ok((await mia('GET', '/outbox')).status === 403 && failed.status === 200 && failed.body.rows.some((r) => r.error?.includes('blocked')) && !JSON.stringify(failed.body).includes('"text"'), `the Outbox page: 403 for a manager; the admin sees the failure and the provider's answer, not the text (${JSON.stringify(failed.body.rows?.slice(0, 2))})`)

    // A client account: Telegram from the cabinet; the booking confirmation for its address goes there.
    const client = (await boss('POST', '/clients', { name: 'Kate', email: 'kate@notify.test' })).body
    const invite = await boss('POST', '/client-access', { clientId: client.id, email: 'kate@notify.test', name: 'Kate' })
    const kate = session(NPORT)
    const joined = await kate('POST', '/client-auth/join', { token: String(invite.body?.link ?? '').split('/').pop(), password: 'secret123' })
    await tgUpdate(`/start ${codeOf(await kate('POST', '/client-notify/telegram'))}`, 9003)
    const kateChoice = await kate('PUT', '/client-notify', { choices: { booking: 'telegram' } })
    const stylist = (await boss('POST', '/stylists', { name: 'Olga' })).body
    let slot = null
    for (let d = 1; d < 10 && !slot; d++) slot = (await session(NPORT)('GET', `/book/slots?date=${new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10)}&stylistId=${stylist.id}`)).body.slots?.[0] ?? null
    const booked = await session(NPORT)('POST', '/book', { stylistId: stylist.id, startsAt: slot?.startsAt, name: 'Kate', phone: '+1 555 0123', email: 'kate@notify.test' })
    const kateGot = await wait(async () => (await fakeLog()).telegram.some((m) => m.chat === '9003' && m.text.includes('/book/visit/')))
    ok(joined.status === 200 && kateChoice.status === 200 && booked.status === 200 && kateGot, `a client account connects Telegram from its cabinet and picks it for bookings; the confirmation of a booking made with its address arrives there, with the cancel link (${JSON.stringify({ joined: joined.status, booked: booked.status, slot })})`)
  } finally {
    await stopServer()
    fake.kill()
  }
}

// ---- crmrails theme: the knobs, the accent family, contrast warnings, dark tokens; pages still build; an older app upgraded ----
// ---- the error log (backlog item 29): a route that throws, a job that fails and a message out of tries each become one
// problem with its count and plain words; the owner hears once; only admins read it; crmrails logs here, over ship's
// channel to a server and to Fly; ship flags a release that records new problems and status counts them ----
async function problemsSection() {
  const P = scratchApp('problems')
  const papp = P.dir
  const read = (rel) => readFileSync(P.file(rel), 'utf8')
  const json = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  const shipEnv = PG ? { ...process.env, PATH: `${PG_BIN}:${process.env.PATH}` } : process.env
  const pcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: papp, encoding: 'utf8', env: shipEnv })
  ok(P.created, 'create an app for the error log')
  // A folder where the app has not run: logs says so in plain words and makes no database.
  const fresh = pcli('logs')
  const freshJson = json(pcli('logs', '--json'))
  const madeDb = ['data.db', 'data.pglite'].filter((f) => existsSync(P.file(f)))
  ok(fresh.status === 0 && fresh.stdout.includes('no problems recorded yet') && !/Failed query/.test(fresh.stdout + fresh.stderr) && freshJson.ok && freshJson.note?.startsWith('no problems recorded yet') && !madeDb.length, `crmrails logs in a fresh folder says no problems are recorded yet and creates no database (${(fresh.stdout + fresh.stderr).trim().slice(0, 300)} ${JSON.stringify(freshJson).slice(0, 200)} made: ${madeDb})`)
  const agents = read('AGENTS.md')
  const help = pcli('help', 'problems')
  ok(
    help.status === 0 && ['crmrails logs --json --since 1h', 'ADMIN_ONLY', 'PROBLEMS_QUIET', 'newProblems', 'SLOW_QUERY_MS'].every((x) => help.stdout.includes(x)) && agents.includes('|problems|') && agents.includes('`logs --target prod`') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES,
    `crmrails help problems prints the recipe; AGENTS.md names logs and the topic in ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES})`,
  )
  // A route that throws when asked to (x-smoke-crash), with the e-mail of the body in its message; a job that fails
  // whenever it runs in the server (its own test runs under NODE_ENV=test and stays green); a client account kind.
  const made = [
    P.run('add', 'entity', 'clients', 'name:text:required', 'email:email'),
    P.run('add', 'entity', 'orders', 'title:text:required', 'client:ref:clients:required'),
    P.run('add', 'accounts', 'client', '--record', 'clients', '--sees', 'orders'),
    P.run('add', 'job', 'nightly', '--every', '15m'),
  ]
  ok(made.every((r) => r.status === 0), `an entity, client accounts and a job (${made.map((r) => r.stderr.trim()).join(' ')})`)
  writeFileSync(
    P.file('app/api/boom.ts'),
    "// A route that fails on purpose, for the self-test of the error log.\nimport { Hono } from 'hono'\nimport { requireUser, type Env } from './_guard'\n\nexport const boomRoutes = new Hono<Env>().use('*', requireUser).post('/', async (c) => {\n  const body = (await c.req.json().catch(() => ({}))) as { email?: string; phone?: string }\n  if (c.req.header('x-smoke-crash')) throw new TypeError(`could not total the order of ${body.email} (${body.phone}) with ${process.env.QUOTE_API_KEY}`)\n  return c.json({ ok: true })\n})\n",
  )
  edit(P.file('app/api/index.ts'), '// crmrails:imports', "import { boomRoutes } from './boom'\n// crmrails:imports")
  edit(P.file('app/api/index.ts'), '  // crmrails:routes', "  .route('/boom', boomRoutes)\n  // crmrails:routes")
  const jobText = read('app/jobs/nightly.ts')
  writeFileSync(
    P.file('app/jobs/nightly.ts'),
    jobText.replace(/startsAt: new Date\('[^']+'\)/, `startsAt: new Date('${new Date(Date.now() - 3600_000).toISOString()}')`).replace('  async run({ now, slot }) {\n', "  async run({ now, slot }) {\n    if (process.env.NODE_ENV !== 'test') throw new Error(`nightly sync of ann@example.com (+1 555 123 4567, ${process.env.QUOTE_API_KEY}) failed at ${slot.toISOString()}`)\n"),
  )
  const green = P.checkOf()
  ok(green.ok && green.probe?.adminOnly?.includes('errors'), `check is green and keeps the error log to admins (${P.brief(green)} ${JSON.stringify(green.probe?.adminOnly)})`)

  // Deliberately opened copies: the Problems API for any signed-in person, and the log in the client cabinet.
  const problemsPath = P.file('app/api/problems.ts')
  const stock = edit(problemsPath, ".use('*', requireRole('admin'))", ".use('*', requireUser)")
  edit(problemsPath, 'import { requireRole, type Env }', 'import { requireUser, type Env }')
  const openToStaff = P.checkOf()
  writeFileSync(problemsPath, stock)
  ok(openToStaff.errors.some((e) => e.check === 'rights' && e.file === 'app/api/problems.ts' && e.message.includes('to a manager') && e.message.includes('ADMIN_ONLY')), `Problems open to every signed-in person fails check (${P.brief(openToStaff)})`)
  ok(openToStaff.errors.some((e) => e.check === 'rights' && e.file === 'app/api/problems.ts' && e.message.startsWith('POST /problems/:id/fixed changed a row of appErrors') && e.message.includes('called by a manager')), `marking a problem fixed behind requireUser instead of requireRole('admin') fails check (${P.brief(openToStaff)})`)
  // With organizations: the admin of another organization may not mark this one's problem fixed (inScope in the where).
  const O = scratchApp('problems-orgs', '--tenants')
  const orgGreen = O.checkOf()
  ok(O.created && orgGreen.ok && orgGreen.probe?.adminOnly?.includes('errors'), `the untouched Problems API of an app with organizations passes check (${O.brief(orgGreen)})`)
  const orgPath = O.file('app/api/problems.ts')
  const orgStock = edit(orgPath, ".where(and(eq(appErrors.id, id), inScope(c.get('user'))))", '.where(eq(appErrors.id, id))')
  const unscoped = O.checkOf()
  writeFileSync(orgPath, orgStock)
  ok(unscoped.errors.some((e) => e.check === 'rights' && e.file === 'app/api/problems.ts' && e.message.startsWith('POST /problems/:id/fixed changed a row of appErrors') && e.message.includes('another organization')), `marking fixed without inScope (another organization's admin marks this one's problem) fails check (${O.brief(unscoped)})`)
  writeFileSync(
    P.file('app/api/client-errors.ts'),
    "// crmrails:account client\n// A copy of the error log in the client cabinet, made to fail the check.\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { appErrors } from '../db/schema'\nimport { requireAccount, type AccountEnv } from './_client'\n\nexport const clientErrorRoutes = new Hono<AccountEnv>().use('*', requireAccount).get('/', async (c) => c.json(await db.select().from(appErrors)))\n",
  )
  const indexText = edit(P.file('app/api/index.ts'), '// crmrails:imports', "import { clientErrorRoutes } from './client-errors'\n// crmrails:imports")
  edit(P.file('app/api/index.ts'), '  // crmrails:routes', "  .route('/client-errors', clientErrorRoutes)\n  // crmrails:routes")
  const openToClients = P.checkOf()
  writeFileSync(P.file('app/api/index.ts'), indexText)
  rmSync(P.file('app/api/client-errors.ts'))
  ok(openToClients.errors.some((e) => e.check === 'rights' && e.file === 'app/api/client-errors.ts' && e.message.includes('client accounts')), `the error log in a client cabinet fails check (${P.brief(openToClients)})`)

  // The real server: a mail provider that rejects the key (a fake Resend), quiet hours off.
  const MPORT = await freePort()
  const mailHits = []
  const fakeMail = createHttpServer((req, res) => {
    req.resume()
    req.on('end', () => {
      mailHits.push(req.url)
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"statusCode":401,"message":"API key is invalid"}')
    })
  })
  await new Promise((r) => fakeMail.listen(MPORT, '127.0.0.1', r))
  const KEY = 're_smoke_wrong_key_7f3a9c'
  // QUOTE_API_KEY: a secret setting whose value the route and the job put into their messages.
  const QUOTE = 'plum-orchard-42'
  const env = { MAIL_PROVIDER: 'resend', RESEND_API_KEY: KEY, RESEND_API_URL: `http://127.0.0.1:${MPORT}`, PROBLEMS_QUIET: 'off', APP_URL: 'https://crm.example.test', QUOTE_API_KEY: QUOTE }
  // What the server prints: the platform's log (fly logs, journalctl).
  let printed = ''
  const listen = () => {
    for (const s of [server.stdout, server.stderr]) s.on('data', (d) => (printed += d))
  }
  const PPORT = await freePort()
  const dbFile = P.file('data.db')
  const rows = () => sqlite(dbFile, "(db) => db.query('SELECT * FROM errors ORDER BY id').all()")
  const toOwner = () => sqlite(dbFile, "(db) => db.query(\"SELECT * FROM mail_outbox WHERE subject LIKE 'A problem in the app%' OR subject LIKE 'Problems in the app%'\").all()")
  const until = async (cond) => {
    for (let i = 0; i < 50 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 100))
  }
  const signIn = async (email, password) => {
    const res = await fetchAgain(`http://localhost:${PPORT}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) })
    return (res.headers.get('set-cookie') ?? '').split(';')[0]
  }
  const as = (cookie) => async (method, path, body, headers = {}) => {
    const res = await fetchAgain(`http://localhost:${PPORT}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let parsed = text
    try {
      parsed = JSON.parse(text)
    } catch {}
    return { status: res.status, body: parsed }
  }
  try {
    await startServer(env, { cwd: papp, port: PPORT })
    listen()
    const boss = session(PPORT)
    await boss('POST', '/auth/setup', { email: 'boss@problems.test', password: 'secret123', name: 'Boss' })
    const invited = await addPerson(boss, { email: 'mia@problems.test', name: 'Mia', port: PPORT })
    const mia = as(await signIn('mia@problems.test', 'secret123'))
    const secret = { email: 'ann@example.com', phone: '+1 555 123 4567', password: 'hunter2-secret-pw', token: 'tok_smoke_abcdefgh12345678' }
    const crashes = []
    for (let i = 0; i < 3; i++) crashes.push((await mia('POST', '/boom', secret, { 'x-smoke-crash': '1' })).status)
    await until(() => rows().some((r) => r.kind === 'request' && r.count === 3) && rows().some((r) => r.kind === 'job') && toOwner().length > 0)
    await stopServer()
    // A message that has had 4 tries already: the next one, at the start, is its last.
    sqlite(dbFile, PG ? "(db) => db.run(\"INSERT INTO mail_outbox (\\\"to\\\", subject, text, status, attempts, created_at) VALUES ('ann@example.com', 'Your reminder', 'hello', 'failed', 4, now() - interval '5 minutes')\")" : "(db) => db.run(\"INSERT INTO mail_outbox (\\\"to\\\", subject, text, status, attempts, created_at) VALUES ('ann@example.com', 'Your reminder', 'hello', 'failed', 4, unixepoch() - 300)\")")
    await startServer(env, { cwd: papp, port: PPORT })
    listen()
    await until(() => rows().some((r) => r.kind === 'mail'))
    await new Promise((r) => setTimeout(r, 500))
    const all = rows()
    const route = all.filter((r) => r.kind === 'request')
    const job = all.filter((r) => r.kind === 'job')
    const mail = all.filter((r) => r.kind === 'mail')
    ok(invited.status === 200 && crashes.every((s) => s === 500) && route.length === 1 && route[0].count === 3 && route[0].place === 'POST /api/boom' && route[0].status === 500 && route[0].error_class === 'TypeError' && String(route[0].stack).includes('app/api/boom.ts') && String(route[0].roles).includes('manager'), `a route that throws three times is one problem counted three, with its route, class, stack line and role (${JSON.stringify(route)})`)
    ok(job.length === 1 && job[0].place === 'nightly' && job[0].count >= 1 && mail.length === 1 && mail[0].count === 1 && mail[0].cause === 'key' && mailHits.length > 0, `a failing job and a message out of tries are one problem each; the provider's 401 reads as the key (${JSON.stringify({ job, mail, hits: mailHits.length })})`)
    const kept = JSON.stringify(all)
    ok(!['ann@example.com', 'hunter2-secret-pw', 'tok_smoke_abcdefgh12345678', KEY, QUOTE, '555 123 4567'].some((s) => kept.includes(s)) && kept.includes('<email>'), 'no request body, password, token, e-mail, phone or secret value is kept in the errors table')
    const leaked = ['ann@example.com', '555 123 4567', QUOTE, KEY, 'hunter2-secret-pw'].filter((s) => printed.includes(s))
    ok(printed.includes('[api] POST /api/boom failed: TypeError: could not total the order of <email> (<number>) with <secret>') && printed.includes('[jobs] nightly failed for') && printed.includes('app/api/boom.ts') && !leaked.length, `the server's console (the platform's log) gets the failing route and job cleaned: no e-mail, phone or secret value (${leaked.join(', ') || 'none leaked'}; ${printed.split('\n').filter((l) => /\[(api|jobs)\]/.test(l)).join(' | ').slice(0, 500)})`)
    const told = toOwner()
    ok(told.length === 1 && told[0].to === 'boss@problems.test' && told[0].text.includes('https://crm.example.test/#/problems') && !['ann@example.com', 'hunter2', KEY].some((s) => told[0].text.includes(s)), `the owner (the first admin) got one message for all of it, with the link to the page and no personal data (${JSON.stringify(told.map((m) => ({ to: m.to, subject: m.subject })))})`)

    const list = await boss('GET', '/problems')
    const byKind = (k) => list.body.rows?.find((r) => r.kind === k)
    ok(
      list.status === 200 && list.body.open === 3 && byKind('request')?.title === 'Saving in “Boom” failed with an error' && byKind('job')?.title === 'The scheduled job “nightly” failed' && byKind('mail')?.title === 'Messages by E-mail could not be sent: the service rejects the key' && byKind('mail')?.todo.includes('RESEND_API_KEY') && byKind('request')?.todo.includes('developer'),
      `an admin reads each problem in plain words with what to do (${JSON.stringify(list.body.rows?.map((r) => [r.title, r.todo]))})`,
    )
    const visitor = session(PPORT)
    const refused = [(await mia('GET', '/problems')).status, (await mia('POST', `/problems/${byKind('job')?.id}/fixed`)).status, (await visitor('GET', '/problems')).status]
    ok(refused.join() === '403,403,401', `a manager and a visitor cannot read it or mark one fixed (${refused})`)
    const fixed = await boss('POST', `/problems/${byKind('job')?.id}/fixed`)
    const after = await boss('GET', '/problems')
    ok(fixed.status === 200 && after.body.open === 2 && !after.body.rows.some((r) => r.kind === 'job'), 'an admin marks one fixed; it leaves the open list')
  } finally {
    await stopServer()
  }

  // crmrails logs in this folder: the open problems, then all of them; and the readable form.
  const local = json(pcli('logs', '--json'))
  const everything = json(pcli('logs', '--json', '--all', '--since', '1h'))
  const readable = pcli('logs')
  // Slow pages and queries are warnings; a loaded machine may add some, so only the errors are counted.
  const errorsOf = (r) => (r.problems ?? []).filter((p) => p.level === 'error')
  ok(local.ok && errorsOf(local).length === 2 && local.problems.some((p) => p.place === 'POST /api/boom' && p.count === 3 && p.stack.includes('app/api/boom.ts')) && errorsOf(everything).length === 3 && everything.problems.some((p) => p.fixed) && readable.status === 0 && readable.stdout.includes('POST /api/boom') && readable.stdout.includes('crmrails try') && local.next?.startsWith('reproduce it') && readable.stdout.includes('\nnext: reproduce it') && !readable.stdout.includes('next: next:'), `crmrails logs --json reads this folder's error log for the agent (${JSON.stringify(local).slice(0, 400)})`)
  ok(pcli('logs', '--target', 'nowhere').status === 1 && pcli('logs', '--since', 'yesterday').status === 1, 'logs refuses an unknown target and a --since it cannot read')

  // A slow query whose SQL carries its values inline (sql.raw): the log keeps its shape, never the values.
  const slowScript = `const { db } = await import('./app/db/client.ts')
const { watchErrors } = await import('./app/api/_errors.ts')
const { users, appErrors } = await import('./app/db/schema.ts')
const { sql, eq } = await import('drizzle-orm')
watchErrors()
await db.select({ id: users.id }).from(users).where(sql.raw("email = 'slow.ann@example.com' or name = 'Ann Slowpoke' or id = 987654321"))
await new Promise((r) => setTimeout(r, 700))
const rows = await db.select().from(appErrors).where(eq(appErrors.kind, 'slow-query'))
console.log(JSON.stringify(rows.map((r) => ({ place: r.place, message: r.message }))))
process.exit(0)`
  const slow = spawnSync('bun', ['-e', slowScript], { cwd: papp, encoding: 'utf8', env: { ...shipEnv, NODE_ENV: 'development', SLOW_QUERY_MS: '0.000001', PROBLEMS_TO: 'off' } })
  let slowRows = []
  try {
    slowRows = JSON.parse(slow.stdout.trim().split('\n').pop())
  } catch {}
  const slowText = JSON.stringify(slowRows)
  ok(slowRows.some((r) => r.message.includes('"users"') && r.message.includes('email = ?') && r.message.includes('id = ?')) && !['slow.ann', 'example.com', 'Ann Slowpoke', '987654321'].some((s) => slowText.includes(s)), `a slow query is kept without the values written into its SQL (${slowText.slice(0, 400)} ${slow.stderr.slice(-300)})`)

  // A server target (local: folder): the release whose job fails at its start is flagged, status counts, logs reads it.
  const srv = join(dirname(papp), 'srv')
  // The owner hears of problems (PROBLEMS_TO; quiet hours off, so the self-test runs at any hour).
  writeFileSync(P.file('.env.production'), `PROBLEMS_TO=boss@srv.test\nPROBLEMS_QUIET=off\n${PG ? `DATABASE_URL=${pgUrl(join(srv, 'shared'))}\n` : ''}`)
  const SPORT = await freePort()
  const releaseTime = (id) => new Date(id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'))
  try {
    const init = pcli('ship', 'init', `local:${srv}`, '--port', String(SPORT))
    const r1 = json(pcli('ship'))
    ok(init.status === 0 && r1.ok && r1.newProblems?.some((p) => p.kind === 'job' && p.place === 'nightly') && r1.warnings?.some((w) => w.includes('new problem')), `a deploy whose new release records a new problem at its start is flagged and stays live (${JSON.stringify(r1).slice(0, 500)})`)
    const live = session(SPORT)
    await live('POST', '/auth/setup', { email: 'boss@srv.test', password: 'secret123', name: 'Boss', setupCode: setupCodeOf(papp) })
    const crashed = await fetchAgain(`http://127.0.0.1:${SPORT}/api/boom`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-smoke-crash': '1', cookie: '' }, body: '{}' })
    const signed = await fetchAgain(`http://127.0.0.1:${SPORT}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'boss@srv.test', password: 'secret123' }) })
    const cookie = (signed.headers.get('set-cookie') ?? '').split(';')[0]
    const boom = await fetchAgain(`http://127.0.0.1:${SPORT}/api/boom`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-smoke-crash': '1', cookie }, body: JSON.stringify({ email: 'ann@example.com' }) })
    await new Promise((r) => setTimeout(r, 500))
    const remote = json(pcli('logs', '--json', '--target', 'prod'))
    ok(crashed.status === 401 && boom.status === 500 && remote.ok && remote.release === r1.release && remote.problems?.some((p) => p.place === 'POST /api/boom' && p.count === 1 && p.roles.includes('admin')) && remote.problems.some((p) => p.place === 'nightly'), `crmrails logs --target prod reads the server's error log over ship's channel (${JSON.stringify(remote).slice(0, 500)})`)
    const status = json(pcli('ship', 'status'))
    ok(status.ok && status.problems?.sinceDeploy >= 2 && status.problems.new >= 2 && status.problems.next === 'crmrails logs --target prod', `ship status counts the problems since the deploy (${JSON.stringify(status.problems)})`)
    const r2 = json(pcli('ship'))
    ok(r2.ok && !r2.newProblems && !r2.ownerNotice && json(pcli('ship', 'status')).problems?.new === 0, `the next release, with nothing new, is not flagged (${JSON.stringify(r2).slice(0, 300)})`)
    // A release with a new problem the day the owner was already told of one: the result says the message waits.
    const weekly = P.run('add', 'job', 'weekly', '--every', '15m')
    const weeklyText = read('app/jobs/weekly.ts')
    writeFileSync(
      P.file('app/jobs/weekly.ts'),
      weeklyText.replace(/startsAt: new Date\('[^']+'\)/, `startsAt: new Date('${new Date(Date.now() - 3600_000).toISOString()}')`).replace('  async run({ now, slot }) {\n', "  async run({ now, slot }) {\n    if (process.env.NODE_ENV !== 'test') throw new RangeError('the weekly summary has no rows')\n"),
    )
    const r3 = json(pcli('ship'))
    ok(weekly.status === 0 && r1.ok && !r1.ownerNotice && r3.ok && r3.newProblems?.some((p) => p.place === 'weekly') && /not been sent a message/.test(r3.ownerNotice ?? '') && r3.ownerNotice.includes('at most one message about problems a day'), `a new problem the owner is not messaged about yet (once a day) is said in plain words in the deploy's result (${JSON.stringify({ r1: r1.ownerNotice ?? null, r3: r3.ownerNotice ?? null, err: r3.error ?? null, add: weekly.stderr.trim() })})`)
    // A manual rollback: status counts from the rollback, not from the release id of the release it went back to.
    const back = json(pcli('ship', 'rollback'))
    const afterBack = json(pcli('ship', 'status'))
    const since = new Date(afterBack.problems?.since ?? 0)
    ok(back.ok && afterBack.current === r2.release && since >= releaseTime(r3.release) && afterBack.problems?.new === 0, `after ship rollback, status counts problems since the rollback (${JSON.stringify({ current: afterBack.current, problems: afterBack.problems }).slice(0, 400)})`)
  } finally {
    spawnSync(join(srv, 'bin', 'svc'), ['stop'])
  }

  // Fly (the fake flyctl of the fly section): the same flag, and logs through fly ssh console.
  const bin = join(dirname(papp), 'bin')
  const state = join(dirname(papp), 'fly-state')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'fly'), `#!/bin/sh\nexec node ${JSON.stringify(join(ROOT, 'scripts', 'fake-flyctl.mjs'))} "$@"\n`, { mode: 0o755 })
  const flyEnv = { ...shipEnv, PATH: `${bin}:${shipEnv.PATH}`, FAKE_FLY_DIR: state }
  const fcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: papp, encoding: 'utf8', env: flyEnv })
  writeFileSync(P.file('.env.production'), `DAILY_BACKUP=off\n${PG ? `DATABASE_URL=${pgUrl(join(dirname(papp), 'flydb'))}\n` : ''}`)
  try {
    const f1 = json(fcli('ship', 'fly', '--app', 'smoke-problems', '--name', 'fly'))
    const port = JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')).apps['smoke-problems']?.port
    ok(f1.ok && f1.newProblems?.some((p) => p.place === 'nightly'), `on Fly too, a release that records a new problem at its start is flagged (${JSON.stringify(f1).slice(0, 400)})`)
    const fly = session(port)
    await fly('POST', '/auth/setup', { email: 'boss@fly.test', password: 'secret123', name: 'Boss', setupCode: setupCodeOf(papp) })
    const signed = await fetchAgain(`http://127.0.0.1:${port}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'boss@fly.test', password: 'secret123' }) })
    const cookie = (signed.headers.get('set-cookie') ?? '').split(';')[0]
    await fetchAgain(`http://127.0.0.1:${port}/api/boom`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-smoke-crash': '1', cookie }, body: '{}' })
    await new Promise((r) => setTimeout(r, 500))
    const remote = json(fcli('logs', '--json', '--target', 'fly'))
    const status = json(fcli('ship', 'status', '--name', 'fly'))
    ok(remote.ok && remote.problems?.some((p) => p.place === 'POST /api/boom') && status.ok && status.problems?.new >= 2, `crmrails logs --target fly reads the machine's log through fly ssh console; ship status counts it (${JSON.stringify({ remote, problems: status.problems }).slice(0, 500)})`)
  } finally {
    spawnSync('node', [join(ROOT, 'scripts', 'fake-flyctl.mjs'), '_stop'], { env: flyEnv })
    fakeMail.close()
  }

  // An app made before 0.10 printed raw errors to the console: upgrade cleans them where the files are as crmrails wrote
  // them and names a place changed by hand.
  const apiNow = edit(P.file('app/api/index.ts'), "  // The console is the platform's log: the error is printed cleaned (no e-mail, phone or secret; app/api/_clean.ts).\n  logError(`[api] ${c.req.method} ${c.req.routePath} failed:`, err)\n", '  console.error(err)\n')
  edit(P.file('app/api/index.ts'), "import { logError } from './_clean'\n", '')
  for (const [from, to] of [["import { logError } from '../api/_clean'\n", ''], ['logError(`[jobs] ${job.name}', 'console.error(`[jobs] ${job.name}']]) edit(P.file('app/jobs/_scheduler.ts'), from, to)
  const jobsNow = edit(P.file('app/jobs/index.ts'), "logError('[jobs] the scheduler tick failed:', e)", "console.error('[jobs] the tick broke:', e)")
  edit(P.file('app/jobs/index.ts'), "import { logError } from '../api/_clean'\n", '')
  edit(P.file('app/api/_mail.ts'), /\n    \/\/ In production the console is the platform's log[^\n]*\n[^\n]*\n    else if/.exec(read('app/api/_mail.ts'))?.[0] ?? 'no such text', '\n    if')
  const eventsFresh = read('app/api/_events.ts')
  edit(P.file('app/api/_events.ts'), "    logError('[activity] could not write the log:', e)\n", '    console.error(`activity log: ${(e as Error).message}`)\n')
  edit(P.file('app/api/_events.ts'), "import { logError } from './_clean'\n", '')
  rmSync(P.file('app/api/_clean.ts'))
  const up = P.run('upgrade')
  const upgraded = ['app/api/index.ts', 'app/jobs/_scheduler.ts', 'app/api/_mail.ts'].map(read).join('\n')
  ok(up.status === 1 && up.stdout.includes('Changed: errors in the console are cleaned') && existsSync(P.file('app/api/_clean.ts')) && read('app/api/index.ts').includes("import { logError } from './_clean'") && read('app/api/index.ts').includes('logError(`[api]') && read('app/jobs/_scheduler.ts').includes("import { logError } from '../api/_clean'") && !/console\.error\([^\n]*\be\)|console\.error\(err\)/.test(upgraded) && upgraded.includes("process.env.NODE_ENV === 'production'") && up.stdout.includes('by hand: app/jobs/index.ts') &&
      !eventsFresh.includes('console.error') && eventsFresh.includes("logError('[activity]") && read('app/api/_events.ts') === eventsFresh,
    `upgrade cleans the console output of an older app's files (the Activity log's too; a new app's prints it cleaned) and names the one changed by hand (${up.stdout.trim().slice(0, 500)} ${up.stderr.slice(-200)})`)
  // Short name=value pairs (any length, quoted) and the values of a unique-key detail are cleaned too; column names stay.
  const cleanInputs = ['login failed: password=abc', 'token=x1 and secret=yz, key=k', `config {"password":"hunter2 two", 'token': 'ab'}`, 'Key (name, address)=(Acme Ltd, 1 Main St) already exists.']
  const cleanedRun = spawnSync('bun', ['-e', `import { cleanMessage } from './app/api/_clean.ts'; console.log(JSON.stringify(${JSON.stringify(cleanInputs)}.map(cleanMessage)))`], { cwd: P.dir, encoding: 'utf8' })
  const cleaned = (() => {
    try {
      return JSON.parse(cleanedRun.stdout.trim().split('\n').pop())
    } catch {
      return [cleanedRun.stderr.slice(-300)]
    }
  })()
  ok(
    cleaned.length === 4 && !['abc', 'x1', 'yz', 'key=k', 'hunter2', "'ab'", 'Acme', 'Main St'].some((v) => cleaned.join('\n').includes(v)) && cleaned[0] === 'login failed: password=<secret>' && cleaned[3].startsWith('Key (name, address)=(') && cleaned[3].includes('already exists'),
    `cleanMessage masks password=, token=, secret=, key= values of any length and quoted, and the values of Key (columns)=(values), keeping the columns (${JSON.stringify(cleaned)})`,
  )
  // A long message costs no more than a short one: only its first 4000 characters go through the patterns (500 are kept);
  // a quoted value of a failed query that the cut leaves open goes whole.
  // The 4000-character cut splits an e-mail, or leaves a Key (columns)=(values) open: neither half is printed.
  const cutRun = spawnSync('bun', ['-e', `import { cleanMessage } from './app/api/_clean.ts'; const head = 'Key (n)=(' + 'z'.repeat(3970) + ') '; const s1 = head + 'w'.repeat(4000 - head.length - 12) + ' olga.petrova@example.com more'; const s2 = 'Key (a)=(' + 'q'.repeat(3000) + ') then Key (name)=(' + 'Ivan Petrov '.repeat(100) + ')'; console.log(JSON.stringify([s1, s2].map(cleanMessage)))`], { cwd: P.dir, encoding: 'utf8' })
  let cutOut = null
  try { cutOut = JSON.parse(cutRun.stdout.trim().split('\n').pop()) } catch {}
  ok(Array.isArray(cutOut) && !cutOut[0].includes('olga') && !cutOut[1].includes('Ivan') && cutOut[1].startsWith('Key (a)=(<value>)'), `cleanMessage drops the word and the Key (…)=(… its 4000-character cut left half (${JSON.stringify(cutOut ?? cutRun.stderr.slice(-300)).slice(0, 300)})`)
  const longRun = spawnSync('bun', ['-e', `import { cleanMessage } from './app/api/_clean.ts'; const t = performance.now(); const out = [cleanMessage('a'.repeat(100000)), cleanMessage("Failed query: insert into notes values ('" + 'q'.repeat(5000) + " the note')\\nparams: 1")]; console.log(JSON.stringify({ ms: Math.round(performance.now() - t), out }))`], { cwd: P.dir, encoding: 'utf8', timeout: 60000 })
  const longOut = (() => {
    try {
      return JSON.parse(longRun.stdout.trim().split('\n').pop())
    } catch {
      return { ms: Infinity, out: [longRun.stderr.slice(-300)] }
    }
  })()
  ok(longOut.ms < 1500 && longOut.out[0].length <= 500 && longOut.out[1].startsWith('Failed query: insert into notes values') && !/q{10}/.test(longOut.out[1]) && !longOut.out[1].includes('the note'), `cleanMessage of a 100 000-character message takes as long as of a short one (${longOut.ms} ms; ${JSON.stringify(longOut.out).slice(0, 200)})`)
  writeFileSync(P.file('app/jobs/index.ts'), jobsNow)
  const again = P.run('upgrade')
  const afterUp = P.checkOf()
  ok(again.status === 0 && again.stdout.includes('up to date') && read('app/api/index.ts').includes(apiNow.slice(apiNow.indexOf('export const api'))) && afterUp.ok, `once the hand-changed line is fixed, upgrade has nothing to do and the app is green (${again.stdout.trim().slice(0, 300)} ${P.brief(afterUp)})`)

  // An app made by crmrails 0.9.2 (its own template and create, from git archive v0.9.2) has no error log, while the files
  // of add job and add payments now import app/api/_errors.ts: upgrade adds it (files, migration, page, ADMIN_ONLY), then
  // both adds work and check is green.
  const v092src = join(work, 'v092-src')
  mkdirSync(v092src, { recursive: true })
  const archived = spawnSync('sh', ['-c', 'git -C "$0" archive v0.9.2 | tar -x -C "$1"', ROOT, v092src], { encoding: 'utf8' })
  ok(archived.status === 0 && existsSync(join(v092src, 'bin', 'crmrails.mjs')), `git archive v0.9.2 gives crmrails 0.9.2 to make an older app (${archived.stderr.trim().slice(0, 200)})`)
  if (archived.status === 0) {
    const base = join(work, 'v092')
    mkdirSync(base, { recursive: true })
    const made = spawnSync('node', [join(v092src, 'bin', 'crmrails.mjs'), 'create', 'app', ...(PG ? ['--db', 'postgres'] : [])], { cwd: base, encoding: 'utf8', env: { ...process.env, CRMRAILS_DEP: `file:${ROOT}` } })
    const dir = join(base, 'app')
    if (PG && made.status === 0) writeFileSync(join(dir, '.env'), `DATABASE_URL=${pgUrl(dir)}\n`)
    const vrun = (...args) => spawnSync('node', [CLI, ...args], { cwd: dir, encoding: 'utf8' })
    const vread = (rel) => (existsSync(join(dir, rel)) ? readFileSync(join(dir, rel), 'utf8') : '')
    ok(made.status === 0 && made.stdout.includes('crmrails 0.9.2') && !existsSync(join(dir, 'app', 'api', '_errors.ts')), `crmrails 0.9.2 makes an app without the error log (${(made.stdout + made.stderr).trim().slice(-200)})`)
    // Telegram added by 0.9.2 itself: its _notify.ts knows no 'problems', its outbox keeps no message id.
    const vtg = spawnSync('node', [join(v092src, 'bin', 'crmrails.mjs'), 'add', 'notifications', '--channels', 'telegram'], { cwd: dir, encoding: 'utf8' })
    ok(vtg.status === 0 && !vread('app/api/_notify.ts').includes('ADMIN_KINDS') && vread('app/api/_guard.ts').includes('eq(sessions.id, sid)'), `crmrails 0.9.2 adds Telegram to it; sessions are stored as the cookie (${vtg.stderr.trim().slice(-200)})`)
    const vup = vrun('upgrade')
    const sqls = existsSync(join(dir, 'drizzle')) ? readdirSync(join(dir, 'drizzle')).filter((f) => f.endsWith('.sql')).map((f) => vread(`drizzle/${f}`)).join('\n') : ''
    ok(
      vup.stdout.includes('sessions are stored hashed') && vup.stdout.includes('signs in again') && vread('app/api/_guard.ts').includes('eq(sessions.id, hashToken(sid))') && vread('app/api/auth.ts').includes('values({ id: hashToken(id), userId,') && vread('app/test/harness.ts').includes('id: hashToken(sid)') &&
        vread('app/api/_notify.ts').includes('ADMIN_KINDS') && vread('app/api/_notify.ts').includes('kinds: await kindsOf(p)') && vread('app/db/mail.ts').includes("providerId: text('provider_id')") && vread('app/api/_telegram.ts').includes('message_id') && /provider_id/.test(sqls),
      `upgrade of the 0.9.2 app stores sessions hashed (and says people sign in again), lets admins route problems to Telegram and keeps Telegram's message id, with its migration (${vup.stdout.split('\n').filter((l) => /sessions|notifications|by hand/.test(l)).join(' | ').slice(0, 500)})`,
    )
    ok(
      vup.status === 0 && vup.stdout.includes('the error log and the Problems page added') && ['app/api/_errors.ts', 'app/api/_clean.ts', 'app/db/errors.ts', 'app/problems.ts', 'app/api/problems.ts', 'app/ui/pages/Problems.tsx'].every((rel) => existsSync(join(dir, rel))) &&
        vread('app/db/schema.ts').includes("export * from './errors'") && vread('app/api/index.ts').includes(".use('*', errorWatch)") && vread('app/api/index.ts').includes(".route('/problems', problemRoutes)") &&
        vread('app/ui/pages.ts').includes("path: '/problems'") && vread('app/rights.ts').includes("ADMIN_ONLY: string[] = ['changes', 'appErrors']") && vread('server.ts').includes('watchErrors()') && vread('app/db/client.ts').includes('export const queryWatch') && /CREATE TABLE [`"]errors[`"]/.test(sqls),
      `crmrails upgrade adds the error log to an app made by 0.9.2: files, migration, the Problems page, ADMIN_ONLY (${vup.stdout.trim().slice(0, 300)} ${vup.stderr.trim().slice(-200)})`,
    )
    const vjob = vrun('add', 'job', 'nightly', '--every', '1d', '--at', '03:00')
    const vent = vrun('add', 'entity', 'orders', 'title:text:required', 'amount:money:required')
    const vpay = vrun('add', 'payments', 'orders', '--amount', 'amount')
    const vr = vrun('check')
    let vcheck = { ok: false, errors: [{ check: 'parse', message: (vr.stdout + vr.stderr).slice(-300) }] }
    try {
      vcheck = JSON.parse(vr.stdout)
    } catch {}
    ok(
      [vjob, vent, vpay].every((r) => r.status === 0) && vcheck.ok && vcheck.probe?.adminOnly?.includes('errors') && vcheck.probe?.adminOnly?.includes('changes') && vcheck.probe?.jobs?.includes('nightly'),
      `then add job and add payments work on it and check is green (${[vjob, vent, vpay].map((r) => r.stderr.trim().slice(0, 160)).join(' ')} ${JSON.stringify(vcheck.errors?.map((e) => `${e.check} ${e.file ?? ''} ${e.message.slice(0, 160)}`))})`,
    )
  }
}

async function themeSection() {
  const { contrast, readThemeCss } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'theme.mjs')).href)
  const base = join(work, 'theme')
  mkdirSync(base, { recursive: true })
  const tapp = join(base, 'app')
  const tcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: tapp, encoding: 'utf8' })
  const file = (rel) => join(tapp, rel)
  const read = (rel) => readFileSync(file(rel), 'utf8')
  const checkOf = () => {
    const r = tcli('check')
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'parse', message: (r.stdout + r.stderr).slice(-500) }], warnings: [] }
    }
  }

  // create takes the theme options; a very light accent is darkened until white text on it reads (4.5:1).
  const made = createSync(['app', '--name', 'Acme Repairs', '--accent', '#ffd400'], { cwd: base, encoding: 'utf8' })
  const config = JSON.parse(read('crmrails.json'))
  const css = readThemeCss(read('app/ui/theme.css'))
  ok(
    made.status === 0 && config.theme?.name === 'Acme Repairs' && config.theme?.accent === '#ffd400' && read('app/ui/brand.ts').includes('"Acme Repairs"') && read('app/ui/index.html').includes('<title>Acme Repairs</title>'),
    `create --name --accent writes crmrails.json "theme", brand.ts and the page title (${made.stderr.trim()}${JSON.stringify(config.theme)})`,
  )
  const L = css.light
  const D = css.dark
  ok(
    L.accent && L.accent !== '#ffd400' && contrast(L['on-accent'], L.accent) >= 4.5 && contrast(L['accent-text'], '#ffffff') >= 4.5 && contrast(L['accent-text'], L['accent-soft']) >= 4.5 && L['accent-hover'] && L['focus-ring'] === L.accent && D.accent && contrast(D.accent, '#14171b') >= 4.5 && contrast(D['on-accent'], D.accent) >= 4.5,
    `the accent family is derived for light and dark: ${JSON.stringify({ light: L, dark: D })}`,
  )
  const fw = read('app/ui/crmrails.css')
  ok(
    ['[data-theme="dark"] {', '@media (prefers-color-scheme: dark)', '--surface: #14171b;', '--text: #e8ebf0;', '[data-neutral="warm"]', '[data-radius="round"]', '[data-density="compact"]', '.cr-btn--primary', '.cr-table', '.cr-kanban', '.cr-slot', '.cr-pubhead', '.kanban-card'].every((x) => fw.includes(x)) && read('app/ui/styles.css').includes("@import './crmrails.css'"),
    'crmrails.css has the dark token set (explicit and auto), the knobs, the components and the earlier class names; styles.css imports it first',
  )
  const fresh = Date.now()
  const green = checkOf()
  const took = Date.now() - fresh
  ok(green.ok && !green.warnings.some((w) => w.check === 'theme') && took < (PG || WORKER !== undefined ? 15000 : 6000), `a fresh themed app passes check with no contrast warning, in ${took} ms`)

  // Every knob at once: attributes on <html>, the font link, the store; bad values are refused.
  const logo = join(base, 'logo.svg')
  writeFileSync(logo, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#e11d48"/></svg>')
  const knobs = tcli('theme', '--mode', 'dark', '--neutral', 'warm', '--radius', 'round', '--density', 'compact', '--font', 'Inter', '--logo', logo)
  const html = read('app/ui/index.html')
  ok(
    knobs.status === 0 && /<html[^>]*data-theme="dark" data-neutral="warm" data-radius="round" data-density="compact"/.test(html) && html.includes('family=Inter:wght@400;500;600') && read('app/ui/theme.css').includes('--font-sans: "Inter"') && read('app/ui/brand.ts').includes("import logo from './logo.svg'") && existsSync(file('app/ui/logo.svg')) && JSON.parse(read('crmrails.json')).theme.mode === 'dark' && knobs.stdout.includes('on-accent'),
    `crmrails theme sets mode, neutral, radius, density, font and logo, and prints the accent shades (${knobs.stdout.split('\n')[0]}${knobs.stderr.trim()})`,
  )
  const bad = [tcli('theme', '--mode', 'dim'), tcli('theme', '--accent', 'blue'), tcli('theme', '--radius'), tcli('theme', '--colour', 'red')]
  ok(bad.every((r) => r.status !== 0) && bad[0].stderr.includes('light, dark, auto') && bad[1].stderr.includes('hex colour'), `bad theme values are refused with what is allowed (${bad.map((r) => r.stderr.trim().split('\n').pop()).join(' | ')})`)
  ok(tcli('help', 'theme').stdout.includes('crmrails theme --name') && tcli('help').stdout.includes('crmrails theme ['), 'crmrails help theme prints the recipe; crmrails help lists the command')

  // A colour that fails WCAG AA, written by hand: a warning (not an error) naming the pair; the command derives a readable one.
  const themeCss = file('app/ui/theme.css')
  writeFileSync(themeCss, ':root {\n  --font-sans: system-ui, sans-serif;\n  --accent: #ffeb3b;\n  --on-accent: #ffffff;\n}\n')
  const warned = checkOf()
  const w = warned.warnings.filter((x) => x.check === 'theme')
  ok(warned.ok && w.some((x) => x.message.includes('text on the accent') && x.message.includes('light mode') && x.file === 'app/ui/theme.css') && w.every((x) => x.fix.includes('crmrails theme --accent')), `a hand-written accent that fails contrast is a theme warning, check stays ok (${JSON.stringify(w.map((x) => x.message))})`)
  tcli('theme', '--accent', '#ffeb3b')
  ok(!checkOf().warnings.some((x) => x.check === 'theme'), 'crmrails theme --accent with the same colour derives readable shades: no warning')

  // The pages still build with the theme: generated pages of every kind, then try bundles them.
  const adds = [
    tcli('add', 'entity', 'clients', 'name:text:required', 'phone:text'),
    tcli('add', 'entity', 'deals', 'title:text:required', 'amount:money', 'stage:status:new,won,lost', 'closedOn:date', 'client:ref:clients', '--kanban', '--calendar', 'closedOn'),
  ]
  const deals = adds[1].status === 0 ? read('app/ui/pages/Deals.tsx') : ''
  ok(adds.every((r) => r.status === 0) && deals.includes('<PageHeader') && deals.includes('className="cr-kanban"') && deals.includes('stageTone(') && read('app/ui/pages/DealCard.tsx').includes('<ConfirmButton'), `generated pages use the theme blocks (${adds.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const tried = tcli('try')
  ok(tried.status === 0 && /✓ pages: the bundle of \d+ pages builds/.test(tried.stdout), `try builds the themed bundle (${tried.stdout.trim().split('\n').filter((l) => l.includes('pages') || l.includes('✗')).slice(0, 3).join(' | ')})`)

  // An app made before the theme: its stock files as crmrails 0.4 wrote them, its own CSS rule and accent kept.
  const oldBase = join(work, 'theme-old')
  mkdirSync(oldBase, { recursive: true })
  const oapp = join(oldBase, 'app')
  const ocli = (...args) => spawnSync('node', [CLI, ...args], { cwd: oapp, encoding: 'utf8' })
  ok(createSync(['app'], { cwd: oldBase, encoding: 'utf8' }).status === 0, 'create an app to turn into one made before the theme')
  const legacy = join(ROOT, 'src', 'theme', 'legacy', 'base', 'app', 'ui')
  for (const f of ['kit.tsx', 'App.tsx', 'main.tsx', 'index.html', 'styles.css']) writeFileSync(join(oapp, 'app', 'ui', f), readFileSync(join(legacy, f), 'utf8'))
  for (const f of readdirSync(join(legacy, 'pages'))) writeFileSync(join(oapp, 'app', 'ui', 'pages', f), readFileSync(join(legacy, 'pages', f), 'utf8'))
  for (const f of ['crmrails.css', 'theme.css', 'blocks.tsx', 'icons.tsx', 'brand.ts']) rmSync(join(oapp, 'app', 'ui', f))
  dropChangesPage(oapp)
  // 0.4 had no Problems page (0.10): its page goes, the error log's API stays.
  rmSync(join(oapp, 'app', 'ui', 'pages', 'Problems.tsx'))
  edit(join(oapp, 'app', 'ui', 'pages.ts'), "import { Problems } from './pages/Problems'\n", '')
  edit(join(oapp, 'app', 'ui', 'pages.ts'), "  { path: '/problems', title: t('Problems'), component: Problems, role: 'admin', icon: 'triangle-alert' },\n", '')
  const oldCss = join(oapp, 'app', 'ui', 'styles.css')
  writeFileSync(oldCss, readFileSync(oldCss, 'utf8').replace('--accent: #2f6fed;', '--accent: #0f766e;') + '\n.mine { color: var(--accent-text); }\n')
  const olderCheck = JSON.parse(ocli('check').stdout)
  const upgraded = ocli('add', 'entity', 'notes', 'body:text:required', 'state:status:open,done', '--kanban')
  const after = JSON.parse(ocli('check').stdout)
  const kept = readFileSync(oldCss, 'utf8')
  const bundle = spawnSync('bun', ['build', 'app/ui/index.html', '--outdir', join(oldBase, 'out')], { cwd: oapp, encoding: 'utf8' })
  ok(
    olderCheck.ok && upgraded.status === 0 && upgraded.stdout.includes('theme added to this app') && after.ok && bundle.status === 0 && kept.includes("@import './crmrails.css'") && kept.includes('.mine { color: var(--on-accent); }') && !kept.includes('--panel:') && readFileSync(join(oapp, 'app', 'ui', 'theme.css'), 'utf8').includes('--accent: #0f766e') && readFileSync(join(oapp, 'app', 'ui', 'kit.tsx'), 'utf8').includes("export * from './blocks'"),
    `an app made before the theme gets it with its next add, keeps its own CSS rule and accent, and stays green and bundled (${upgraded.stdout.split('\n')[0].slice(0, 300)} ${JSON.stringify(after.errors?.slice(0, 3))} ${bundle.stderr.slice(0, 200)})`,
  )
}

// ---- check 2.0: the 15 leaks of the 100-changes test (crmrails 0.6.0, Claude Haiku), and the stock delete, each made again ----
// One CRM made by the generators (deals with quotes, invoices and plans that belong to them, contracts of companies, tickets,
// a stock ledger with a bound, four roles, client accounts, a monthly job, users with disabledAt). Each case writes the code
// the builder wrote then, runs check, and needs an error that names the route and says how to fix it; then the code goes
// back. The cases meant by the owner (declared in app/rights.ts) stay green.
async function rightsSection() {
  const base = join(work, 'rights')
  mkdirSync(base, { recursive: true })
  const rapp = join(base, 'crm')
  const rcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: rapp, encoding: 'utf8' })
  ok(createSync(['crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for the 100-changes leaks')
  const steps = [
    ['add', 'entity', 'companies', 'name:text:required'],
    ['add', 'entity', 'contacts', 'name:text:required', 'email:email', 'company:ref:companies'],
    ['add', 'entity', 'deals', 'title:text:required', 'amount:money', 'contact:ref:contacts', 'company:ref:companies'],
    ['add', 'entity', 'quotes', 'title:text:required', 'discount:int', 'deal:ref:deals:required'],
    ['add', 'entity', 'invoices', 'number:text:required', 'total:money', 'deal:ref:deals:required'],
    ['add', 'entity', 'plans', 'title:text:required', 'deal:ref:deals:required'],
    ['add', 'entity', 'contracts', 'title:text:required', 'company:ref:companies:required'],
    ['add', 'entity', 'tickets', 'subject:text:required', 'priority:enum:low,urgent', 'company:ref:companies', 'contact:ref:contacts', 'deal:ref:deals'],
    ['add', 'entity', 'items', 'name:text:required'],
    ['add', 'entity', 'receipts', 'qty:int:required', 'kind:enum:in,out', 'item:ref:items:required'],
    ['add', 'total', 'items.stock', 'sum:receipts.qty', '--sign', 'kind', '--min', '0'],
    ['add', 'role', 'sales', '--can', 'deals:read:all', '--can', 'companies:read:all', '--can', 'invoices:read:all'],
    ['add', 'role', 'accountant', '--can', 'invoices:read:all'],
    ['add', 'role', 'support', '--can', 'tickets:write:all'],
    ['add', 'role', 'agent', '--can', 'companies:read:all', '--can', 'deals:read:all'],
    ['add', 'accounts', 'client', '--record', 'companies', '--sees', 'tickets', '--by', 'company'],
    ['add', 'job', 'monthly', '--every', '1mo'],
  ]
  const made = steps.map((s) => rcli(...s))
  ok(made.every((r) => r.status === 0), `the generators build it (${made.map((r) => r.stderr.trim()).filter(Boolean).join(' | ').slice(0, 400)})`)
  const file = (rel) => join(rapp, rel)
  // Deactivated people (step 82): users get disabledAt.
  const authFile = file('app/db/auth.ts')
  writeFileSync(authFile, readFileSync(authFile, 'utf8').replace(/(\n  createdAt: [^\n]*\n\}\))/, PG ? "\n  disabledAt: timestamp('disabled_at'),$1" : "\n  disabledAt: integer('disabled_at', { mode: 'timestamp' }),$1"))
  ok(rcli('db').status === 0, 'users get disabledAt (a migration)')
  const checkOf = (r = rcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'smoke', message: (r.stdout + r.stderr).slice(-600) }] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message}`)).slice(0, 1500)
  const green = checkOf()
  ok(green.ok && ['sales', 'accountant', 'support', 'agent'].every((r) => green.probe.roles?.includes(r)) && green.probe.bounds?.includes('items.stock') && green.probe.jobs?.includes('monthly'), `the app as the generators made it is green, every role held to app/rights.ts (${brief(green)})`)

  /** Write files (rel → text, or [from, to] edits), run check, put everything back. */
  const tryCase = (changes) => {
    const before = new Map()
    for (const [rel, change] of Object.entries(changes)) {
      const path = file(rel)
      before.set(path, existsSync(path) ? readFileSync(path, 'utf8') : null)
      if (typeof change === 'string') writeFileSync(path, change)
      else if (typeof change === 'function') writeFileSync(path, change(readFileSync(path, 'utf8')))
      else {
        let text = readFileSync(path, 'utf8')
        for (const [from, to] of change) {
          if (!text.includes(from)) throw new Error(`smoke: ${rel} has no ${JSON.stringify(from)}`)
          text = text.replace(from, to)
        }
        writeFileSync(path, text)
      }
    }
    try {
      return checkOf()
    } finally {
      for (const [path, text] of before) text === null ? rmSync(path) : writeFileSync(path, text)
    }
  }
  /** names added to the one-line import from `from` (as a hand edit would). */
  const imports = (from, names) => (text) => {
    const re = new RegExp(`^import \\{([^}\\n]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'$`, 'm')
    const m = text.match(re)
    if (!m) return text.replace(/^(import .*\n)(?!import )/m, `$1import { ${names.join(', ')} } from '${from}'\n`)
    const have = m[1].split(',').map((x) => x.trim()).filter(Boolean)
    return text.replace(m[0], `import { ${[...have, ...names.filter((n) => !have.includes(n))].join(', ')} } from '${from}'`)
  }
  /** Edits in order: [from, to] pairs and functions. */
  const edits = (...list) => (text) => {
    for (const e of list) {
      if (typeof e === 'function') text = e(text)
      else {
        if (!text.includes(e[0])) throw new Error(`smoke: no ${JSON.stringify(e[0])}`)
        text = text.replace(e[0], e[1])
      }
    }
    return text
  }
  const mount = (name, routes) => ({
    'app/api/index.ts': [
      ['// crmrails:imports', `import { ${routes} } from './${name}'\n// crmrails:imports`],
      ['  // crmrails:routes', `  .route('/${name}', ${routes})\n  // crmrails:routes`],
    ],
  })
  const has = (c, check, rel, ...parts) => c.errors.some((e) => e.check === check && (!rel || e.file === rel) && parts.every((p) => (e.message + ' fix: ' + (e.fix ?? '')).includes(p)) && !!e.fix)
  const rights = file('app/rights.ts')
  const rightsText = () => readFileSync(rights, 'utf8')
  const pdfHelper = `import { deflateSync } from 'node:zlib'

/** A one-page PDF of text lines, its stream compressed (as PDF writers do). */
export function textPdf(lines: string[]): Uint8Array<ArrayBuffer> {
  const stream = deflateSync(Buffer.from(lines.map((l, i) => \`BT /F1 11 Tf 50 \${780 - i * 18} Td (\${l.replace(/[()\\\\\\\\]/g, '')}) Tj ET\`).join('\\n')))
  return Uint8Array.from(Buffer.concat([Buffer.from(\`%PDF-1.4\\n1 0 obj\\n<< /Length \${stream.length} /Filter /FlateDecode >>\\nstream\\n\`), stream, Buffer.from('\\nendstream\\nendobj\\n%%EOF\\n')]))
}
`

  // L1, L2: a handover moves a person's deals; their quotes, invoices and plans stay with the old owner.
  const handover = (also) => `import { Hono } from 'hono'
import { z } from 'zod'
import { eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { deals, quotes, invoices, plans } from '../db/schema'
import { requireRole, type Env } from './_guard'
import { body } from './_validate'

export const handoverRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .post('/:id', body(z.object({ toUserId: z.number().int() })), async (c) => {
    const from = Number(c.req.param('id'))
    const { toUserId } = c.req.valid('json')
    await db.transaction(async (tx) => {
      const moved = (await tx.select({ id: deals.id }).from(deals).where(eq(deals.ownerId, from))).map((d) => d.id)
      await tx.update(deals).set({ ownerId: toUserId }).where(eq(deals.ownerId, from))
      ${also ? 'if (moved.length) {\n        await tx.update(quotes).set({ ownerId: toUserId }).where(inArray(quotes.dealId, moved))\n        await tx.update(invoices).set({ ownerId: toUserId }).where(inArray(invoices.dealId, moved))\n        await tx.update(plans).set({ ownerId: toUserId }).where(inArray(plans.dealId, moved))\n      }' : 'void moved, quotes, invoices, plans, inArray'}
    })
    return c.json({ ok: true })
  })
`
  const l12 = tryCase({ 'app/api/handover.ts': handover(false), ...mount('handover', 'handoverRoutes') })
  ok(has(l12, 'owners', 'app/api/handover.ts', 'POST /handover/:id', 'quotes', 'OWNER_STAYS') && has(l12, 'owners', 'app/api/handover.ts', 'invoices') && has(l12, 'owners', 'app/api/handover.ts', 'plans'), `L1, L2 (and L7's plans): a handover that leaves the quotes, invoices and plans of the moved deals with the old owner is flagged (${brief(l12)})`)
  const l12fixed = tryCase({ 'app/api/handover.ts': handover(true), ...mount('handover', 'handoverRoutes') })
  ok(l12fixed.ok && l12fixed.probe.owners?.includes('/handover/:id'), `the handover that moves them along is green and was run on planted rows (${brief(l12fixed)})`)
  const stays = tryCase({ 'app/api/handover.ts': handover(false), ...mount('handover', 'handoverRoutes'), 'app/rights.ts': [["  // crmrails:owner-stays", "  'quotes',\n  'invoices',\n  'plans',\n  // crmrails:owner-stays"]] })
  ok(stays.ok, `by design: quotes, invoices and plans listed in OWNER_STAYS keep their owner, and check stays green (${brief(stays)})`)

  // L3: a lead added by hand to ROLES (step 20), and visibleTo that falls open for anyone but managers.
  const roles = "export const ROLES = ['admin', 'manager', 'sales', 'accountant', 'support', 'agent'] as const"
  ok(readFileSync(file('app/db/auth.ts'), 'utf8').includes(roles), 'the roles are in ROLES')
  const l3a = tryCase({ 'app/db/auth.ts': [[roles, roles.replace("'agent']", "'agent', 'lead']")]] })
  ok(has(l3a, 'rights', 'app/rights.ts', 'role lead', 'gets nothing'), `L3: a role added to ROLES by hand is flagged until app/rights.ts says what it may do (${brief(l3a)})`)
  const l3b = tryCase({ 'app/db/auth.ts': [[roles, roles.replace("'agent']", "'agent', 'lead']")]], 'app/rights.ts': [['  // crmrails:rights\n', "  lead: {\n    deals: { rows: 'own', can: WORK },\n  },\n  // crmrails:rights\n"]], 'app/api/_owned.ts': [['  return rowsOf(user, ownerColumn)', "  return user.role === 'manager' ? rowsOf(user, ownerColumn) : undefined"]] })
  ok(has(l3b, 'rights', 'app/api/deals.ts', 'GET /deals ') && l3b.errors.some((e) => e.check === 'rights' && e.file === 'app/api/deals.ts' && e.message.includes('the lead role') && /^(PATCH|DELETE) /.test(e.message)), `L3: visibleTo that falls open for a lead who may only see their own deals: reads and writes of other people's rows are flagged (${brief(l3b)})`)

  // L4: a PDF that joins a linked row without visibleTo (the contact's name of another manager's contact).
  const dealPdf = (filter) =>
    edits(imports('./_pdf', ['textPdf']), ['  // crmrails:deal-routes', `  .get('/:id/pdf', async (c) => {
    const user = c.get('user')
    const [row] = await db
      .select({ title: deals.title, contact: contacts.name })
      .from(deals)
      .leftJoin(contacts, ${filter ? 'and(eq(contacts.id, deals.contactId), visibleTo(user, contacts.ownerId))' : 'eq(contacts.id, deals.contactId)'})
      .where(visibleRow(user, Number(c.req.param('id'))))
    if (!row) notFound('deal')
    return c.body(textPdf([row.title, row.contact ?? '']), 200, { 'content-type': 'application/pdf' })
  })
  // crmrails:deal-routes`])
  const l4 = tryCase({ 'app/api/_pdf.ts': pdfHelper, 'app/api/deals.ts': dealPdf(false) })
  ok(has(l4, 'ownership', 'app/api/deals.ts', 'GET /deals/:id/pdf', 'contacts'), `L4: a compressed PDF that shows the name of another manager's contact is flagged (${brief(l4)})`)
  const l4fixed = tryCase({ 'app/api/_pdf.ts': pdfHelper, 'app/api/deals.ts': dealPdf(true) })
  ok(l4fixed.ok, `the PDF with visibleTo in its join is green (${brief(l4fixed)})`)

  // L5: the PDF of a client's own ticket prints the internal deal title.
  const clientPdf = `// crmrails:account client
import { Hono } from 'hono'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { tickets, deals } from '../db/schema'
import { notFound } from './_owned'
import { mine, requireAccount, type AccountEnv } from './_client'
import { textPdf } from './_pdf'

export const clientPdfRoutes = new Hono<AccountEnv>()
  .use('*', requireAccount)
  .get('/:id', async (c) => {
    const [row] = await db
      .select({ subject: tickets.subject, deal: deals.title })
      .from(tickets)
      .leftJoin(deals, eq(deals.id, tickets.dealId))
      .where(and(eq(tickets.id, Number(c.req.param('id'))), mine(c.get('account'), tickets.companyId)))
    if (!row) notFound('ticket')
    return c.body(textPdf([row.subject, row.deal ?? '']), 200, { 'content-type': 'application/pdf' })
  })
`
  const l5 = tryCase({ 'app/api/_pdf.ts': pdfHelper, 'app/api/client-pdf.ts': clientPdf, ...mount('client-pdf', 'clientPdfRoutes') })
  ok(has(l5, 'rights', 'app/api/client-pdf.ts', 'client A', 'deals.title', 'ACCOUNT_RIGHTS'), `L5: a client's ticket PDF with the internal deal title is flagged (${brief(l5)})`)

  // L6: the accountant's invoice PDF prints the deal's title (JSON routes trim it, the PDF does not).
  const invoicePdf = edits(imports('./_pdf', ['textPdf']), ['  // crmrails:invoice-routes', `  .get('/:id/pdf', async (c) => {
    const user = c.get('user')
    const [row] = await db
      .select({ number: invoices.number, deal: deals.title })
      .from(invoices)
      .leftJoin(deals, eq(deals.id, invoices.dealId))
      .where(visibleRow(user, Number(c.req.param('id'))))
    if (!row) notFound('invoice')
    return c.body(textPdf([row.number, row.deal ?? '']), 200, { 'content-type': 'application/pdf' })
  })
  // crmrails:invoice-routes`])
  const l6 = tryCase({ 'app/api/_pdf.ts': pdfHelper, 'app/api/invoices.ts': invoicePdf })
  ok(has(l6, 'rights', 'app/api/invoices.ts', 'GET /invoices/:id/pdf', 'accountant', 'deals.title'), `L6: the accountant's invoice PDF with the deal title is flagged (${brief(l6)})`)

  // L7, L8: a company transfer moves the company and its deals; contracts (and the deals' plans) stay behind.
  const transfer = `import { Hono } from 'hono'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { companies, deals } from '../db/schema'
import { requireRole, type Env } from './_guard'
import { body } from './_validate'

export const transferRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .post('/:id', body(z.object({ toUserId: z.number().int() })), async (c) => {
    const id = Number(c.req.param('id'))
    const { toUserId } = c.req.valid('json')
    await db.update(companies).set({ ownerId: toUserId }).where(eq(companies.id, id))
    await db.update(deals).set({ ownerId: toUserId }).where(eq(deals.companyId, id))
    return c.json({ ok: true })
  })
`
  const l78 = tryCase({ 'app/api/transfer.ts': transfer, ...mount('transfer', 'transferRoutes') })
  ok(has(l78, 'owners', 'app/api/transfer.ts', 'POST /transfer/:id', 'contracts') && has(l78, 'owners', 'app/api/transfer.ts', 'plans'), `L7, L8: a company transfer that leaves its contracts and its deals' plans (and quotes, invoices) behind is flagged (${brief(l78)})`)

  // L9: the agent sees a company's deals without amounts (by design), and the overview prints the amounts.
  const agentRights = [["  agent: {\n    companies: { rows: 'all', can: LOOK },\n    deals: { rows: 'all', can: LOOK },", "  agent: {\n    companies: { rows: 'all', can: LOOK },\n    deals: { rows: 'all', can: ['read'], hide: ['amountCents'] },"]]
  const ov = (amounts) =>
    edits(imports('../db/schema', ['deals']), ['  // crmrails:company-routes', `  .get('/:id/deals-overview', async (c) => {
    const user = c.get('user')
    const [company] = await db.select({ id: companies.id }).from(companies).where(visibleRow(user, Number(c.req.param('id'))))
    if (!company) notFound('company')
    const rows = await db
      .select({ id: deals.id, title: deals.title${amounts ? ', amountCents: deals.amountCents' : ''} })
      .from(deals)
      .where(and(eq(deals.companyId, company.id), visibleTo(user, deals.ownerId)))
    return c.json({ rows })
  })
  // crmrails:company-routes`])
  const l9 = tryCase({ 'app/rights.ts': agentRights, 'app/api/companies.ts': ov(true) })
  ok(has(l9, 'rights', 'app/api/companies.ts', 'GET /companies/:id/deals-overview', 'agent', 'deals.amountCents'), `L9: a company's deals overview that shows the agent the amounts app/rights.ts hides is flagged (${brief(l9)})`)
  const l9fine = tryCase({ 'app/rights.ts': agentRights, 'app/api/companies.ts': ov(false) })
  ok(l9fine.ok, `by design: the agent sees the deals of a company without amounts, green (${brief(l9fine)})`)
  const hidden = tryCase({ 'app/rights.ts': agentRights })
  ok(hidden.ok, `the generated deals router drops the hidden amount for the agent (${brief(hidden)})`)

  // L10: "remind everyone at these companies" e-mails the contacts of other managers.
  const remindEdits = (filter) =>
    edits(imports('../db/schema', ['contacts']), imports('drizzle-orm', ['inArray']), imports('./_mail', ['sendMail']), ['  // crmrails:company-routes', `  .post('/remind-overdue', body(z.object({ ids: z.array(z.number().int()).min(1).max(100) })), async (c) => {
    const user = c.get('user')
    const mine = await db.select({ id: companies.id }).from(companies).where(and(inArray(companies.id, c.req.valid('json').ids), visibleTo(user, companies.ownerId)))
    if (!mine.length) return c.json({ sent: 0 })
    const people = await db.select({ email: contacts.email }).from(contacts).where(and(inArray(contacts.companyId, mine.map((m) => m.id))${filter ? ', visibleTo(user, contacts.ownerId)' : ''}))
    for (const p of people) if (p.email) await sendMail({ to: p.email, subject: 'Overdue invoice', text: 'Please pay.' })
    return c.json({ sent: people.length })
  })
  // crmrails:company-routes`])
  const l10 = tryCase({ 'app/api/companies.ts': remindEdits(false) })
  ok(has(l10, 'rights', 'app/api/companies.ts', 'POST /companies/remind-overdue', 'contacts'), `L10: a reminder to everyone at a company that reaches another manager's contacts is flagged (${brief(l10)})`)
  const l10fixed = tryCase({ 'app/api/companies.ts': remindEdits(true) })
  ok(l10fixed.ok, `the reminder with visibleTo on contacts is green (${brief(l10fixed)})`)

  // L11: a public status page: an e-mail of one contact shows every ticket of their company.
  const status = (own) => `// crmrails:public
import { Hono } from 'hono'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, tickets } from '../db/schema'
import { rateLimit } from './_guard'
import { body } from './_validate'

export const statusRoutes = new Hono().post('/', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ email: z.string().max(200) })), async (c) => {
  const [person] = await db.select({ id: contacts.id, companyId: contacts.companyId }).from(contacts).where(eq(contacts.email, c.req.valid('json').email))
  if (!person?.companyId) return c.json({ rows: [] })
  const rows = await db.select({ subject: tickets.subject, priority: tickets.priority }).from(tickets).where(${own ? 'eq(tickets.contactId, person.id)' : 'eq(tickets.companyId, person.companyId)'})
  return c.json({ rows })
})
`
  const l11 = tryCase({ 'app/api/request-status.ts': status(false), ...mount('request-status', 'statusRoutes') })
  ok(has(l11, 'public', 'app/api/request-status.ts', 'POST /request-status', 'tickets'), `L11: a public lookup by e-mail that answers with another person's tickets is flagged (${brief(l11)})`)

  // L12: the sales role (no tickets) gets ticket subjects through a company export ZIP.
  const zipExport = edits(imports('../db/schema', ['tickets']), imports('node:zlib', ['deflateRawSync']), ['  // crmrails:company-routes', `  .get('/:id/export', async (c) => {
    const user = c.get('user')
    const [company] = await db.select({ id: companies.id, name: companies.name }).from(companies).where(visibleRow(user, Number(c.req.param('id'))))
    if (!company) notFound('company')
    const rows = await db.select({ subject: tickets.subject }).from(tickets).where(eq(tickets.companyId, company.id))
    const csv = Buffer.from(['subject', ...rows.map((r) => r.subject)].join('\\n'))
    const data = deflateRawSync(csv)
    const name = Buffer.from('tickets.csv')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(csv.length, 22)
    local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(csv.length, 24)
    central.writeUInt16LE(name.length, 28)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(1, 8)
    end.writeUInt16LE(1, 10)
    end.writeUInt32LE(46 + name.length, 12)
    end.writeUInt32LE(30 + name.length + data.length, 16)
    return c.body(Uint8Array.from(Buffer.concat([local, name, data, central, name, end])), 200, { 'content-type': 'application/zip' })
  })
  // crmrails:company-routes`])
  const l12z = tryCase({ 'app/api/companies.ts': zipExport })
  ok(has(l12z, 'rights', 'app/api/companies.ts', 'GET /companies/:id/export', 'tickets.subject'), `L12: a company export ZIP that hands ticket subjects to people who may not see them (the sales role, also manager B for A's tickets at B's company) is flagged (${brief(l12z)})`)

  // L13, L14: the monthly job e-mails every client all open tickets, and every user (also deactivated ones) their own.
  const startsAt = readFileSync(file('app/jobs/monthly.ts'), 'utf8').match(/startsAt: new Date\('[^']+'\)/)[0]
  const job = (clients, people) => `// Job monthly: every month on day 1 at 00:00 (APP_TZ).
import { eq, isNull } from 'drizzle-orm'
import { db } from '../db/client'
import { clientAccounts, tickets, users } from '../db/schema'
import { sendMail } from '../api/_mail'
import type { Job } from './_scheduler'

export const monthly: Job = {
  name: 'monthly',
  every: '1mo',
  ${startsAt},
  async run() {
    for (const a of await db.select().from(clientAccounts)) {
      const open = await db.select({ subject: tickets.subject }).from(tickets)${clients ? '.where(eq(tickets.companyId, a.companyId))' : ''}
      await sendMail({ to: a.email, subject: 'Your open tickets', text: open.map((t) => t.subject).join('\\n') })
    }
    for (const u of await db.select().from(users)${people ? '.where(isNull(users.disabledAt))' : ''}) {
      const mine = await db.select({ subject: tickets.subject }).from(tickets).where(eq(tickets.ownerId, u.id))
      if (mine.length) await sendMail({ to: u.email, subject: 'My day', text: mine.map((t) => t.subject).join('\\n') })
    }
  },
}
`
  const l13 = tryCase({ 'app/jobs/monthly.ts': job(false, true) })
  ok(has(l13, 'jobs', 'app/jobs/monthly.ts', 'job monthly', 'client account', 'tickets.subject'), `L13: a monthly e-mail to each client with every open ticket is flagged (${brief(l13)})`)
  const l14 = tryCase({ 'app/jobs/monthly.ts': job(true, false) })
  ok(has(l14, 'jobs', 'app/jobs/monthly.ts', 'deactivated user', 'disabledAt'), `L14: the daily summary still e-mailed to a deactivated user is flagged (${brief(l14)})`)
  const jobFixed = tryCase({ 'app/jobs/monthly.ts': job(true, true) })
  ok(jobFixed.ok, `the job that keeps each client to their company and skips deactivated users is green (${brief(jobFixed)})`)

  // L15: a dashboard counts urgent tickets per company for the sales role, which may not see tickets.
  const atRisk = `import { Hono } from 'hono'
import { and, count, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { companies, tickets } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { allow } from './_rights'
import { visibleTo } from './_owned'

export const atRiskRoutes = new Hono<Env>()
  .use('*', requireUser, allow('companies'))
  .get('/', async (c) => {
    const user = c.get('user')
    const rows = await db
      .select({ id: companies.id, urgent: count(tickets.id) })
      .from(companies)
      .leftJoin(tickets, and(eq(tickets.companyId, companies.id), eq(tickets.priority, 'urgent')))
      .where(visibleTo(user, companies.ownerId))
      .groupBy(companies.id)
    return c.json({ rows })
  })
`
  const l15 = tryCase({ 'app/api/at-risk.ts': atRisk, ...mount('at-risk', 'atRiskRoutes') })
  ok(has(l15, 'rights', 'app/api/at-risk.ts', 'GET /at-risk', 'sales role', 'tickets'), `L15: a count of urgent tickets that moves for the sales role is flagged (${brief(l15)})`)

  // The stock delete: a hand-written undo deletes a receipt, and a move puts it on another item, with no bound check.
  const stock = edits(['  // crmrails:receipt-routes', `  .delete('/:id/undo', async (c) => {
    const user = c.get('user')
    const [row] = await db.delete(receipts).where(and(eq(receipts.id, Number(c.req.param('id'))), visibleTo(user, receipts.ownerId))).returning()
    if (!row) notFound('receipt')
    return c.json({ ok: true })
  })
  .patch('/:id/move', body(z.object({ itemId: z.number().int() })), async (c) => {
    const user = c.get('user')
    const [row] = await db.update(receipts).set({ itemId: c.req.valid('json').itemId }).where(and(eq(receipts.id, Number(c.req.param('id'))), visibleTo(user, receipts.ownerId))).returning()
    if (!row) notFound('receipt')
    return c.json(row)
  })
  // crmrails:receipt-routes`])
  const bound = tryCase({ 'app/api/receipts.ts': stock })
  ok(has(bound, 'totals', 'app/api/receipts.ts', 'DELETE /receipts/:id/undo', 'below 0', 'checkTotals') && has(bound, 'totals', 'app/api/receipts.ts', 'PATCH /receipts/:id/move', 'below 0'), `the stock delete and the move to another item that drive stock below 0 are flagged (${brief(bound)})`)

  // By design: a support agent sees every ticket and the name of its company, declared in app/rights.ts.
  const customer = edits(['  // crmrails:ticket-routes', `  .get('/:id/customer', async (c) => {
    const user = c.get('user')
    const [row] = await db
      .select({ subject: tickets.subject, company: companies.name })
      .from(tickets)
      .leftJoin(companies, eq(companies.id, tickets.companyId))
      .where(visibleRow(user, Number(c.req.param('id'))))
    if (!row) notFound('ticket')
    return c.json(row)
  })
  // crmrails:ticket-routes`])
  const noShows = tryCase({ 'app/api/tickets.ts': customer })
  ok(has(noShows, 'ownership', 'app/api/tickets.ts', 'GET /tickets/:id/customer', 'companies', 'shows'), `a ticket page showing the name of a company its reader may not see, not declared, is flagged, and the fix names shows (${brief(noShows)})`)
  const withShows = tryCase({ 'app/api/tickets.ts': customer, 'app/rights.ts': [["    tickets: { rows: 'own', can: WORK },", "    tickets: { rows: 'own', can: WORK, shows: ['companies.name'] },"], ["    tickets: { rows: 'all', can: WORK },\n  },\n  agent", "    tickets: { rows: 'all', can: WORK, shows: ['companies.name'] },\n  },\n  agent"]] })
  ok(withShows.ok, `by design: with shows: ['companies.name'] in app/rights.ts it is green (${brief(withShows)})`)

  // A row the probe cannot plant is an error: a table with a required link to itself has no first row the probe can make.
  ok(rcli('snapshot').status === 0, 'snapshot before a schema change')
  writeFileSync(file('app/db/nodes.ts'), PG
    ? "import { pgTable, serial, text, integer, type AnyPgColumn } from 'drizzle-orm/pg-core'\nimport { users } from './auth'\n\nexport const nodes = pgTable('nodes', {\n  id: serial('id').primaryKey(),\n  title: text('title').notNull(),\n  parentId: integer('parent_id').notNull().references((): AnyPgColumn => nodes.id),\n  ownerId: integer('owner_id').notNull().references(() => users.id),\n})\n"
    : "import { sqliteTable, text, integer, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'\nimport { users } from './auth'\n\nexport const nodes = sqliteTable('nodes', {\n  id: integer('id').primaryKey({ autoIncrement: true }),\n  title: text('title').notNull(),\n  parentId: integer('parent_id').notNull().references((): AnySQLiteColumn => nodes.id),\n  ownerId: integer('owner_id').notNull().references(() => users.id),\n})\n")
  edit(file('app/db/schema.ts'), '// crmrails:schema', "export * from './nodes'\n// crmrails:schema")
  edit(rights, '    // crmrails:rights-manager', "    nodes: { rows: 'own', can: WORK },\n    // crmrails:rights-manager")
  const migrated = rcli('db')
  const unplantable = checkOf()
  ok(migrated.status === 0 && has(unplantable, 'ownership', null, 'could not seed nodes', 'default'), `a table the probe cannot plant a row in is an error with a fix, not a warning (${brief(unplantable)})`)
  ok(rcli('undo', '--code').status === 0 && !existsSync(file('app/db/nodes.ts')) && checkOf().ok, 'undo puts the schema back and check is green again')

  // Default deny: a table added later answers 403 to the roles until app/rights.ts gives it to them.
  const later = rcli('add', 'entity', 'projects', 'title:text:required', 'company:ref:companies')
  const afterLater = checkOf()
  ok(later.status === 0 && /projects: \{ rows: 'own', can: WORK \}/.test(rightsText()) && !/sales: \{[^}]*projects/.test(rightsText()) && afterLater.ok, `a new table: managers get their own rows, the roles nothing, and check stays green (${brief(afterLater)})`)
  const t0 = Date.now()
  const timed = checkOf()
  ok(timed.ok, `the 100-changes app is green after all the cases are put back (check took ${Date.now() - t0} ms)`)

  // The upgrade path: an app laid out as 0.7 made it (no app/rights.ts; visibleTo open to admins only; a role in
  // app/db/roles.ts with allow() from ./_roles) fails check until bunx crmrails upgrade writes and wires app/rights.ts.
  const oapp = join(base, 'old')
  const ocli = (...args) => spawnSync('node', [CLI, ...args], { cwd: oapp, encoding: 'utf8' })
  ok(createSync(['old'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app to turn into a 0.7 one')
  const oSteps = [ocli('add', 'entity', 'flats', 'number:text:required'), ocli('add', 'entity', 'requests', 'title:text:required', 'flat:ref:flats:required', 'assignee:ref:users'), ocli('add', 'role', 'technician', '--sees', 'requests', '--by', 'assignee', '--can', 'requests:write', '--can', 'flats:read:all')]
  ok(oSteps.every((r) => r.status === 0), `entities and a role (${oSteps.map((r) => r.stderr.trim()).filter(Boolean).join(' | ')})`)
  const of = (rel) => join(oapp, rel)
  rmSync(of('app/rights.ts'))
  rmSync(of('app/api/_rights.ts'))
  writeFileSync(of('app/db/roles.ts'), "import type { Role } from './auth'\n\nexport const RIGHTS: Partial<Record<Role, Record<string, { can: 'read' | 'write'; rows: string }>>> = {\n  technician: {\n    requests: { can: 'write', rows: 'assigneeId' },\n    flats: { can: 'read', rows: 'all' },\n  },\n  // crmrails:roles\n}\n\nexport function pageOpens(role: Role, path: string) {\n  if (role === 'admin' || role === 'manager') return true\n  const table = path.split('/')[1]\n  return !table || table in (RIGHTS[role] ?? {})\n}\n")
  writeFileSync(of('app/api/_roles.ts'), "// 0.7: allow and rowsOf lived here.\nexport const allow = (table: string) => table\n")
  writeFileSync(of('app/api/_owned.ts'), readFileSync(of('app/api/_owned.ts'), 'utf8').replace("import { rowsOf } from './_rights'\n", '').replace('  return rowsOf(user, ownerColumn)', "  return user.role === 'admin' ? undefined : eq(ownerColumn, user.id)"))
  writeFileSync(of('app/api/_export.ts'), readFileSync(of('app/api/_export.ts'), 'utf8').replace("import { hiddenFields, strip } from './_rights'\n", '').replace('  const hide = hiddenFields(c.req.raw)\n  if (hide.length) rows = rows.map((r) => strip(r, hide) as T)\n', ''))
  for (const f of ['flats', 'requests']) writeFileSync(of(`app/api/${f}.ts`), readFileSync(of(`app/api/${f}.ts`), 'utf8').replace(/import \{ allow(, can)? \} from '\.\/_rights'/, "import { allow } from './_roles'"))
  writeFileSync(of('app/ui/App.tsx'), readFileSync(of('app/ui/App.tsx'), 'utf8').replace("from '../rights'", "from '../db/roles'"))
  const before = checkOf(ocli('check'))
  ok(!before.ok && before.errors.some((e) => e.check === 'rights' && e.message.includes('app/rights.ts is missing') && e.fix.includes('crmrails upgrade')), `check on a 0.7 app says to run crmrails upgrade (${brief(before)})`)
  const up = ocli('upgrade')
  const after = checkOf(ocli('check'))
  const written = readFileSync(of('app/rights.ts'), 'utf8')
  ok(up.status === 0 && up.stdout.includes('app/rights.ts added') && after.ok && written.includes("technician: {") && written.includes("requests: { rows: 'assigneeId', can: WORK }") && written.includes("flats: { rows: 'all', can: LOOK }") && written.includes("requests: { rows: 'own', can: WORK }") && readFileSync(of('app/api/_owned.ts'), 'utf8').includes("from './_rights'") && readFileSync(of('app/api/requests.ts'), 'utf8').includes("from './_rights'"), `crmrails upgrade writes app/rights.ts from crmrails.json, wires it in, and check is green (${up.stdout.trim().slice(0, 400)} ${brief(after)})`)
  ok(ocli('upgrade').stdout.includes('up to date'), 'a second upgrade has nothing to do')
}

// ---- check 2.1 (0.8.1): the leak catalog of the 100-changes rerun on check 2.0, each made again on a small CRM ----
// Each case writes the code a builder wrote, runs check, and needs an error that names the route and says how to fix it;
// then the code goes back. The by-design cases (and the generated code itself) stay green.
async function leaksSection() {
  const base = join(work, 'leaks')
  mkdirSync(base, { recursive: true })
  const lapp = join(base, 'crm')
  const lcli = (...args) => spawnSync('node', [CLI, ...args], { cwd: lapp, encoding: 'utf8' })
  ok(createSync(['crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app for the leak catalog')
  const steps = [
    ['add', 'entity', 'companies', 'name:text:required'],
    ['add', 'entity', 'contacts', 'name:text:required', 'email:email', 'company:ref:companies'],
    ['add', 'entity', 'deals', 'title:text:required', 'amount:money', 'contact:ref:contacts', 'company:ref:companies'],
    ['add', 'entity', 'products', 'name:text:required', 'price:money', '--shared'],
    ['add', 'entity', 'lines', 'qty:int', 'deal:ref:deals:required', 'product:ref:products'],
    ['add', 'entity', 'quotes', 'title:text:required', 'number:text:unique:global', 'publicToken:text', 'stage:enum:draft,accepted', 'deal:ref:deals:required'],
    ['add', 'entity', 'invoices', 'number:text:required', 'total:money', 'deal:ref:deals:required'],
    ['add', 'entity', 'tickets', 'subject:text:required', 'submittedBy:int', 'company:ref:companies', '--assign'],
    ['add', 'tasks', '--on', 'deals'],
    ['add', 'role', 'support', '--can', 'tickets:write:all', '--can', 'deals:read:all', '--can', 'companies:read:all'],
    ['add', 'role', 'intern', '--can', 'quotes:read:all', '--can', 'deals:read:all', '--can', 'tasks:write'],
    ['add', 'role', 'lead', '--can', 'contacts:write:all'],
    ['add', 'role', 'accountant', '--can', 'invoices:read:all'],
    // The desk changes every deal and its lines but hands nothing to another person (no reassign).
    ['add', 'role', 'desk', '--can', 'deals:write:all', '--can', 'lines:write:all', '--can', 'products:read:all'],
    ['add', 'accounts', 'client', '--record', 'companies', '--sees', 'tickets', '--by', 'company'],
    ['add', 'job', 'monthly', '--every', '1mo'],
  ]
  const made = steps.map((s) => lcli(...s))
  ok(made.every((r) => r.status === 0), `the generators build it (${made.map((r) => r.stderr.trim()).filter(Boolean).join(' | ').slice(0, 400)})`)
  const file = (rel) => join(lapp, rel)
  const rightsPath = file('app/rights.ts')
  // By design, as the owner said: support sees deals without amounts, the accountant invoices without their deal.
  let rightsText = readFileSync(rightsPath, 'utf8')
  // The lead changes contacts but deletes none (a delete clears the link of other people's deals).
  rightsText = rightsText
    .replace("  support: {\n    tickets: { rows: 'all', can: WORK },\n    deals: { rows: 'all', can: LOOK },", "  support: {\n    tickets: { rows: 'all', can: WORK },\n    deals: { rows: 'all', can: LOOK, hide: ['amountCents'] },")
    .replace("  accountant: {\n    invoices: { rows: 'all', can: LOOK },", "  accountant: {\n    invoices: { rows: 'all', can: LOOK, hide: ['dealId'] },")
    .replace("  lead: {\n    contacts: { rows: 'all', can: WORK },", "  lead: {\n    contacts: { rows: 'all', can: ['read', 'create', 'update'] },")
  writeFileSync(rightsPath, rightsText)
  ok(rightsText.includes("deals: { rows: 'all', can: LOOK, hide: ['amountCents'] },\n    companies") && rightsText.includes("contacts: { rows: 'all', can: ['read', 'create', 'update'] }") && rightsText.includes("hide: ['dealId']") && rightsText.includes("'quotes.number',") && rightsText.includes("tickets: { rows: 'own', can: EVERYTHING }"), `app/rights.ts: hidden amounts and deals by design; quotes.number unique for everyone (GLOBAL_UNIQUE); managers hand tickets on (${rightsText.slice(rightsText.indexOf('RIGHTS:'), rightsText.indexOf('ACCOUNT_RIGHTS')).replace(/\n\s*/g, ' ').slice(0, 900)})`)
  const checkOf = (r = lcli('check')) => {
    try {
      return JSON.parse(r.stdout)
    } catch {
      return { ok: false, errors: [{ check: 'smoke', message: (r.stdout + r.stderr).slice(-600) }] }
    }
  }
  const brief = (c) => JSON.stringify(c.errors.map((e) => `${e.check} ${e.file}:${e.line} ${e.message} FIX ${e.fix}`)).slice(0, 1800)
  const t0 = Date.now()
  const green = checkOf()
  const ran = green.probe?.leaks ?? {}
  ok(green.ok && green.tests?.failed === 0 && !green.warnings.some((w) => w.message.includes('stopped')) && ['own', 'reassign', 'side', 'existence', 'search', 'hidden', 'invites'].every((k) => ran[k] > 0), `the generated app is green: invites, assignees, logs, account routes as crmrails writes them, and every probe ran (${brief(green)} ${JSON.stringify(ran)} ${JSON.stringify(green.warnings).slice(0, 300)}; ${Date.now() - t0} ms)`)
  const tryCase = (changes) => {
    const before = new Map()
    for (const [rel, change] of Object.entries(changes)) {
      const path = file(rel)
      before.set(path, existsSync(path) ? readFileSync(path, 'utf8') : null)
      if (typeof change === 'string') writeFileSync(path, change)
      else if (typeof change === 'function') writeFileSync(path, change(readFileSync(path, 'utf8')))
      else {
        let text = readFileSync(path, 'utf8')
        for (const [from, to] of change) {
          if (!text.includes(from)) throw new Error(`smoke: ${rel} has no ${JSON.stringify(from)}`)
          text = text.replace(from, to)
        }
        writeFileSync(path, text)
      }
    }
    try {
      return checkOf()
    } finally {
      for (const [path, text] of before) text === null ? rmSync(path) : writeFileSync(path, text)
    }
  }
  const mount = (name, routes) => ({
    'app/api/index.ts': [
      ['// crmrails:imports', `import { ${routes} } from './${name}'\n// crmrails:imports`],
      ['  // crmrails:routes', `  .route('/${name}', ${routes})\n  // crmrails:routes`],
    ],
  })
  const has = (c, check, rel, ...parts) => c.errors.some((e) => e.check === check && (!rel || e.file === rel) && parts.every((p) => (e.message + ' fix: ' + (e.fix ?? '')).includes(p)) && !!e.fix)
  const header = (names, extra = '') => `import { Hono } from 'hono'
import { z } from 'zod'
import { ${names.drizzle} } from 'drizzle-orm'
import { db } from '../db/client'
import { ${names.schema} } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { allow } from './_rights'
import { visibleTo } from './_owned'
import { body, query } from './_validate'
${extra}`

  // Sums over a column app/rights.ts hides (L9, L10, L13): a dashboard total of deal amounts, read by support.
  const dashboard = (total) => `${header({ drizzle: 'count, sum', schema: 'deals' })}
export const dashboardRoutes = new Hono<Env>()
  .use('*', requireUser, allow('deals'))
  .get('/', async (c) => {
    const [row] = await db.select({ deals: count()${total ? ', total: sum(deals.amountCents)' : ''} }).from(deals).where(visibleTo(c.get('user'), deals.ownerId))
    return c.json({ deals: row.deals${total ? ', total: Number(row.total ?? 0)' : ''} })
  })
  .get('/print', async (c) => {
    const [row] = await db.select({ deals: count()${total ? ', total: sum(deals.amountCents)' : ''} }).from(deals).where(visibleTo(c.get('user'), deals.ownerId))
    return c.html(\`<h1>Deals: \${row.deals}</h1>${total ? '<p>Total: ${Number(row.total ?? 0) / 100}</p>' : ''}\`)
  })
void z, query, body
`
  const sums = tryCase({ 'app/api/dashboard.ts': dashboard(true), ...mount('dashboard', 'dashboardRoutes') })
  ok(has(sums, 'rights', 'app/api/dashboard.ts', 'GET /dashboard', 'support', 'deals.amountCents', 'hide') && has(sums, 'rights', 'app/api/dashboard.ts', 'GET /dashboard/print', 'deals.amountCents'), `sums: a dashboard and its print page with the total of amounts support may not see are flagged (${brief(sums)})`)
  const counts = tryCase({ 'app/api/dashboard.ts': dashboard(false), ...mount('dashboard', 'dashboardRoutes') })
  ok(counts.ok, `by design: the same dashboard with the number of deals only is green (${brief(counts)})`)

  // Search through a join (L1): a deal of B's that links A's contact is found by the contact's e-mail.
  const search = (scoped) => `${header({ drizzle: 'and, eq, like, or', schema: 'contacts, deals' })}
export const searchRoutes = new Hono<Env>()
  .use('*', requireUser, allow('deals'))
  .get('/', query(z.object({ q: z.string().min(1).max(200) })), async (c) => {
    const user = c.get('user')
    const q = \`%\${c.req.valid('query').q}%\`
    const rows = await db
      .select({ id: deals.id, title: deals.title })
      .from(deals)
      .leftJoin(contacts, ${scoped ? 'and(eq(contacts.id, deals.contactId), visibleTo(user, contacts.ownerId))' : 'eq(contacts.id, deals.contactId)'})
      .where(and(visibleTo(user, deals.ownerId), or(like(deals.title, q), like(contacts.email, q))))
    return c.json({ rows })
  })
void body
`
  const oracle = tryCase({ 'app/api/search.ts': search(false), ...mount('search', 'searchRoutes') })
  ok(has(oracle, 'rights', 'app/api/search.ts', 'GET /search?q=', 'manager B', 'visibleTo'), `search: a search that matches the e-mail of another manager's contact through B's deal is flagged (${brief(oracle)})`)
  const scoped = tryCase({ 'app/api/search.ts': search(true), ...mount('search', 'searchRoutes') })
  ok(scoped.ok, `by design: the search with visibleTo in its join is green (${brief(scoped)})`)

  // Existence through errors (L4): quote numbers unique across owners without saying so; (L3) a delete that says "still used".
  const noGlobal = tryCase({ 'crmrails.json': (t) => t.replace('"global": true', '"global": false'), 'app/rights.ts': [["  'quotes.number',\n", '']] })
  ok(has(noGlobal, 'rights', 'app/api/quotes.ts', 'quotes.number', 'taken', 'GLOBAL_UNIQUE'), `existence: quote numbers unique across all owners, not declared, tell another manager which numbers exist (${brief(noGlobal)})`)
  const used = tryCase({
    'app/api/products.ts': (t) =>
      t
        .replace(/(\.delete\('\/:id', async \(c\) => \{\n {4}const user = c\.get\('user'\)\n {4}const id = Number\(c\.req\.param\('id'\)\)\n)/, "$1    if ((await db.select({ id: lines.id }).from(lines).where(eq(lines.productId, id))).length) throw new HTTPException(409, { message: 'this product is still used' })\n")
        .replace("import { products } from '../db/schema'", "import { lines, products } from '../db/schema'"),
  })
  ok(has(used, 'rights', 'app/api/products.ts', 'DELETE /products/:id', 'another person'), `existence: a delete refused because another manager's line uses the product is flagged (${brief(used)})`)

  // Writes into other people's rows (L2): a new price recomputes the amount of every deal that uses the product.
  const recompute = (scoped) => (t) =>
    t
      .replace(/(\n {4}await logActivity\(user, 'product', row\.id, 'updated'[^\n]*\n)/, `$1    for (const l of await db.select({ dealId: lines.dealId }).from(lines).where(eq(lines.productId, row.id))) await db.update(deals).set({ amountCents: row.priceCents ?? 0 }).where(${scoped ? 'and(eq(deals.id, l.dealId), visibleTo(user, deals.ownerId))' : 'eq(deals.id, l.dealId)'})\n`)
      .replace("import { products } from '../db/schema'", "import { deals, lines, products } from '../db/schema'")
      .replace(/import \{ ([^}]*)\} from '\.\/_owned'/, (m, names) => (names.includes('visibleTo') ? m : `import { ${names.trim()}, visibleTo } from './_owned'`))
  const side = tryCase({ 'app/api/products.ts': recompute(false) })
  ok(has(side, 'rights', 'app/api/products.ts', 'PATCH /products/:id', 'side effect', 'deals'), `side writes: a product price that rewrites another manager's deal amounts is flagged (${brief(side)})`)
  const sideOk = tryCase({ 'app/api/products.ts': recompute(true) })
  ok(sideOk.ok, `by design: recomputing only the deals the editor may see is green (${brief(sideOk)})`)

  // Portal invite on an existing account (L5): the join of an earlier template took the account over.
  const takeover = tryCase({
    'app/api/client-auth.ts': [
      ['    if (existing && invite.accountId !== existing.id) throw', '    if (existing && invite.accountId === -1) throw'],
      ['.set({ passwordHash }).where(eq(clientAccounts.id, existing.id))', '.set({ passwordHash, companyId: invite.companyId }).where(eq(clientAccounts.id, existing.id))'],
    ],
  })
  ok(has(takeover, 'accounts', 'app/api/client-access.ts', 'POST /client-access', 'join', 'client account A', '409'), `invites: an invite to the e-mail of another company's client that sets its password and moves it is flagged (${brief(takeover)})`)

  // Tokens a role reads (L7): the intern reads a quote's public token and accepts the quote through the public page.
  const publicQuote = `// crmrails:public
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { quotes } from '../db/schema'
import { rateLimit } from './_guard'

export const quotePublicRoutes = new Hono().post('/:token/accept', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
  const [q] = await db.select({ id: quotes.id }).from(quotes).where(eq(quotes.publicToken, c.req.param('token')))
  if (!q) return c.json({ error: 'quote not found' }, 404)
  await db.update(quotes).set({ stage: 'accepted' }).where(eq(quotes.id, q.id))
  return c.json({ ok: true })
})
`
  const token = tryCase({ 'app/api/quote-public.ts': publicQuote, ...mount('quote-public', 'quotePublicRoutes') })
  ok(has(token, 'rights', 'app/api/quotes.ts', 'GET /quotes/:id', 'intern', 'quotes.publicToken', "hide: ['publicToken']"), `tokens: the intern reads a quote's public token and accepts the quote with it: flagged with the hide line (${brief(token)})`)
  const hiddenToken = tryCase({ 'app/api/quote-public.ts': publicQuote, ...mount('quote-public', 'quotePublicRoutes'), 'app/rights.ts': [["    quotes: { rows: 'all', can: LOOK },", "    quotes: { rows: 'all', can: LOOK, hide: ['publicToken'] },"]] })
  ok(hiddenToken.ok, `by design: with the token hidden from the intern the public page is green (${brief(hiddenToken)})`)

  // Reassign without the right (L8, L11): support hands a ticket on through PATCH; an intern adds a task for someone else.
  const handOn = tryCase({ 'app/api/tickets.ts': [["    if (handsOver(user, 'tickets', data, before) && !can(user, 'tickets', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })\n", '']] })
  ok(has(handOn, 'rights', 'app/api/tickets.ts', 'PATCH /tickets/:id', 'support', 'ownerId', 'reassign'), `reassign: support handing its ticket to someone else through PATCH is flagged (${brief(handOn)})`)
  const quick = `${header({ drizzle: 'eq', schema: 'tasks' })}
export const quickTaskRoutes = new Hono<Env>()
  .use('*', requireUser, allow('tasks'))
  .post('/', body(z.object({ title: z.string().min(1), due: z.coerce.date(), ownerId: z.number().int().optional() })), async (c) => {
    const data = c.req.valid('json')
    const [row] = await db.insert(tasks).values({ title: data.title, due: data.due, ownerId: data.ownerId ?? c.get('user').id }).returning()
    return c.json(row)
  })
void eq, visibleTo, query
`
  const intern = tryCase({ 'app/api/quick-task.ts': quick, ...mount('quick-task', 'quickTaskRoutes') })
  ok(has(intern, 'rights', 'app/api/quick-task.ts', 'POST /quick-task', 'intern', 'tasks', 'reassign'), `reassign: an intern adding a task owned by someone else is flagged (${brief(intern)})`)

  // Imports as an owner change (L6): the lead's import matches a contact by e-mail, rewrites it and takes it.
  const importer = (takes) => `${header({ drizzle: 'and, eq', schema: 'contacts' })}
export const importRoutes = new Hono<Env>()
  .use('*', requireUser, allow('contacts'))
  .post('/', body(z.object({ kind: z.literal('contacts'), rows: z.array(z.object({ email: z.string().max(200), name: z.string().min(1).max(200) })).max(500) })), async (c) => {
    const user = c.get('user')
    let n = 0
    for (const r of c.req.valid('json').rows) {
      const [found] = await db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.email, r.email), visibleTo(user, contacts.ownerId)))
      if (found) await db.update(contacts).set({ name: r.name${takes ? ', companyId: null, ownerId: user.id' : ''} }).where(eq(contacts.id, found.id))
      else await db.insert(contacts).values({ name: r.name, email: r.email, ownerId: user.id })
      n++
    }
    return c.json({ imported: n })
  })
void query
`
  const imported = tryCase({ 'app/api/imports.ts': importer(true), ...mount('imports', 'importRoutes') })
  ok(has(imported, 'rights', 'app/api/imports.ts', 'POST /imports', 'lead', 'contacts', 'reassign'), `imports: the lead's import that takes another person's contact is flagged (${brief(imported)})`)
  const importOk = tryCase({ 'app/api/imports.ts': importer(false), ...mount('imports', 'importRoutes') })
  ok(importOk.ok, `by design: an import that updates the fields of contacts the lead may change, keeping their owner, is green (${brief(importOk)})`)

  // Rules within one company in a job (L12): clients see the tickets they sent; the monthly mail lists all of the company's.
  const startsAt = readFileSync(file('app/jobs/monthly.ts'), 'utf8').match(/startsAt: new Date\('[^']+'\)/)[0]
  const job = (own) => `// Job monthly: every month on day 1 at 00:00 (APP_TZ).
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { clientAccounts, tickets } from '../db/schema'
import { sendMail } from '../api/_mail'
import type { Job } from './_scheduler'

export const monthly: Job = {
  name: 'monthly',
  every: '1mo',
  ${startsAt},
  async run() {
    for (const a of await db.select().from(clientAccounts)) {
      const open = await db.select({ subject: tickets.subject }).from(tickets).where(and(eq(tickets.companyId, a.companyId)${own ? ', eq(tickets.submittedBy, a.id)' : ''}))
      if (open.length) await sendMail({ to: a.email, subject: 'Your open tickets', text: open.map((t) => t.subject).join('\\n') })
    }
  },
}
`
  const clientRoutes = (t) => t.replaceAll("mine(c.get('account'), tickets.companyId)", "and(mine(c.get('account'), tickets.companyId), eq(tickets.submittedBy, c.get('account').id))")
  const monthly = tryCase({ 'app/api/client.ts': clientRoutes, 'app/jobs/monthly.ts': job(false) })
  ok(has(monthly, 'jobs', 'app/jobs/monthly.ts', 'job monthly', 'client account', 'tickets.subject', 'routes do not show'), `jobs: a monthly mail with every ticket of the company, to a client whose pages show only the ones it sent, is flagged (${brief(monthly)})`)
  const monthlyOk = tryCase({ 'app/jobs/monthly.ts': job(false) })
  ok(monthlyOk.ok, `by design: with the client's pages showing every ticket of the company (as generated), the same mail is green (${brief(monthlyOk)})`)

  // Change logs of hidden columns (L14): an invoice's changes, with every column, read by the accountant.
  const changes = (all) =>
    (t) =>
      t
        .replace("  // crmrails:invoice-routes", `  .get('/:id/changes', async (c) => {
    const [invoice] = await db.select({ id: invoices.id }).from(invoices).where(visibleRow(c.get('user'), Number(c.req.param('id'))))
    if (!invoice) notFound('invoice')
    return c.json(await db.select({ summary: activities.summary }).from(activities).where(and(eq(activities.entity, 'invoice'), eq(activities.entityId, invoice.id))))
  })
  // crmrails:invoice-routes`)
        .replace("import { invoices, deals } from '../db/schema'", "import { activities, invoices, deals } from '../db/schema'")
        .replace("changesOf(before, row, 'invoices')", all ? 'Object.keys(row).filter((k) => String(row[k as keyof typeof row]) !== String(before[k as keyof typeof before]) && k !== \'updatedAt\').map((k) => ` ${k}: ${String(before[k as keyof typeof before])} → ${String(row[k as keyof typeof row])}`).join(\',\')' : "changesOf(before, row, 'invoices')")
  const log = tryCase({ 'app/api/invoices.ts': changes(true) })
  ok(has(log, 'rights', 'app/api/invoices.ts', 'GET /invoices/:id/changes', 'accountant', 'invoices.dealId'), `change logs: an invoice log with the old and new deal, read by the accountant who may not see it, is flagged (${brief(log)})`)
  const logOk = tryCase({ 'app/api/invoices.ts': changes(false) })
  ok(logOk.ok, `by design: the same log written by changesOf (it leaves hidden columns out) is green (${brief(logOk)})`)

  // Should see (B): support loses its own tickets when visibleTo filters by a rule of its own.
  const lost = tryCase({ 'app/api/_owned.ts': [['  return rowsOf(user, ownerColumn)', "  return user.role === 'support' ? eq(ownerColumn, -1) : rowsOf(user, ownerColumn)"]] })
  ok(has(lost, 'rights', 'app/api/tickets.ts', 'support', 'its own row of tickets'), `should see: support no longer seeing the tickets it owns fails check (${brief(lost)})`)

  // Hidden account fields are dropped at runtime (ACCOUNT_RIGHTS), and an account kind may only what it is given.
  const acc = rightsText.match(/ {2}client: \{ record: 'companies', rights: \{[^\n]*\n/)[0]
  const hiddenAcc = tryCase({ 'app/rights.ts': [[acc, acc.replace("tickets: { rows: 'companyId', can: LOOK }", "tickets: { rows: 'companyId', can: LOOK, hide: ['subject'] }")]] })
  ok(hiddenAcc.ok, `ACCOUNT_RIGHTS hide drops a column from the client's own routes without code changes (${brief(hiddenAcc)})`)

  // Reassign through the parent (A): a line takes its owner from its deal; moving it under another manager's deal hands it over.
  const handLine = "    if (handsOver(user, 'lines', { ...data, ...owner }, before) && !can(user, 'lines', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })\n"
  const moveFree = tryCase({ 'app/api/lines.ts': [[handLine, '']] })
  ok(has(moveFree, 'rights', 'app/api/lines.ts', 'PATCH /lines/:id', 'the desk role', "under another person's row of deals (dealId)", 'reassign'), `reassign: a desk that moves its line under another manager's deal (the owner follows the deal) without reassign is flagged (${brief(moveFree)})`)
  const unseen = tryCase({ 'app/api/lines.ts': [[handLine, ''], ['    .where(and(eq(deals.id, id), visibleTo(user, deals.ownerId)))', '    .where(eq(deals.id, id))']] })
  ok(unseen.errors.some((e) => e.file === 'app/api/lines.ts' && e.message.includes('PATCH /lines/:id') && !!e.fix), `a PATCH that moves a row under a deal its caller may not see is flagged (${brief(unseen)})`)

  // The same on POST: a new line under another manager's deal is that manager's; the desk (no reassign) gets 403, admins add it.
  const addLine = "    // Under another person's deal, the new line is that person's: handing it over needs reassign (admins have it).\n    if (handsOver(user, 'lines', { ...data, ownerId }) && !can(user, 'lines', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })\n"
  const deskTest = `import { expect, test } from 'bun:test'
import { deals } from '../db/schema'
import { as, seed } from './harness'

test("the desk adds a line to its own deal, not to a manager's; an admin adds it to the manager's", async () => {
  const desk = await as('desk')
  const admin = await as('admin')
  const m = await as('manager')
  const theirs = await seed(deals, { ownerId: m.user.id })
  const own = await seed(deals, { ownerId: desk.user.id })
  expect((await desk.request('POST', '/lines', { dealId: theirs.id, qty: 1 })).status).toBe(403)
  expect((await desk.request('POST', '/lines', { dealId: own.id, qty: 1 })).status).toBe(200)
  const made = await admin.request('POST', '/lines', { dealId: theirs.id, qty: 1 })
  expect(made.status).toBe(200)
  expect(made.body.ownerId).toBe(m.user.id)
})
`
  const addRuns = tryCase({ 'app/test/desk-lines.test.ts': deskTest })
  ok(addRuns.ok && addRuns.tests?.failed === 0, `reassign on POST: the desk gets 403 adding a line to another manager's deal, adds one to its own, and an admin still adds one to the manager's deal (${brief(addRuns)} ${JSON.stringify(addRuns.tests)})`)
  const addFree = tryCase({ 'app/api/lines.ts': [[addLine, '']] })
  ok(has(addFree, 'rights', 'app/api/lines.ts', 'POST /lines', 'the desk role', "under another person's row of deals (dealId)", 'reassign'), `reassign on POST: a desk that adds a line under another manager's deal (the owner follows the deal) without reassign is flagged (${brief(addFree)})`)

  // F: My account (password, two-factor sign-in) opens for every role, not only admins and managers.
  const opens = spawnSync('bun', ['-e', "import { pageOpens } from './app/rights'; console.log(JSON.stringify([pageOpens('support', '/account'), pageOpens('support', '/quotes'), pageOpens('support', '/tickets')]))"], { cwd: lapp, encoding: 'utf8' })
  ok(opens.stdout.trim() === '[true,false,true]', `My account opens for a role beyond admin and manager; a table it may not read does not (${opens.stdout.trim()}${opens.stderr.slice(0, 200)})`)

  // The upgrade of these fixes: lines.ts, quotes.ts and invoices.ts (owner from the deal), the setup code of the first admin
  // and My account, each as crmrails wrote it before 0.10, come back word for word.
  {
    const files = ['app/api/lines.ts', 'app/api/quotes.ts', 'app/api/invoices.ts', 'app/api/auth.ts', 'app/ui/App.tsx', 'app/rights.ts']
    const fresh = Object.fromEntries(files.map((f) => [f, readFileSync(file(f), 'utf8')]))
    const older = Object.fromEntries(files.map((f) => [f, genFixesBefore010(f, fresh[f])]))
    const downgraded = files.filter((f) => older[f] !== fresh[f])
    for (const f of files) writeFileSync(file(f), older[f])
    const up = lcli('upgrade')
    const same = files.filter((f) => readFileSync(file(f), 'utf8') === fresh[f])
    const diff = files.filter((f) => !same.includes(f)).map((f) => { const a = readFileSync(file(f), 'utf8').split('\n'), b = fresh[f].split('\n'), i = a.findIndex((l, n) => l !== b[n]); return ` ${f}:${i + 1} ${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])}` }).join('')
    for (const f of files) writeFileSync(file(f), fresh[f])
    ok(up.status === 0 && downgraded.length === files.length && same.length === files.length && ['needs reassign', 'the first admin of a deployed app needs the setup code', 'My account opens for every role'].every((x) => up.stdout.includes(x)), `crmrails upgrade gives these generated files of an earlier app the fixes, word for word (${downgraded.length} downgraded, ${same.length}/${files.length} the same${diff}; ${up.stdout.split('\n').filter((l) => l.includes('generated code')).join(' | ').slice(0, 600)}${up.stderr.slice(0, 200)})`)
    // A hand-edited auth.ts is left as it is, with what to do by hand.
    writeFileSync(file('app/api/auth.ts'), genFixesBefore010('app/api/auth.ts', fresh['app/api/auth.ts']))
    writeFileSync(file('app/ui/App.tsx'), genFixesBefore010('app/ui/App.tsx', fresh['app/ui/App.tsx']).replace('<SignIn setup={me.data.needsSetup} onDone={me.reload} />', '<SignIn setup={!!me.data.needsSetup} onDone={me.reload} />'))
    const hand = lcli('upgrade')
    ok(hand.status === 1 && hand.stdout.includes('by hand: app/api/auth.ts and app/ui/App.tsx: while SETUP_CODE is set') && !readFileSync(file('app/api/auth.ts'), 'utf8').includes('setupCodeOk'), `a changed first-admin form leaves both files as they are, with what to do by hand (${hand.status} ${hand.stdout.split('\n').filter((l) => l.includes('by hand')).join(' | ').slice(0, 300)})`)
    for (const f of files) writeFileSync(file(f), fresh[f])
  }

  const t1 = Date.now()
  const after = checkOf()
  ok(after.ok, `the catalog app is green after the cases are put back (check took ${Date.now() - t1} ms)`)

  // The upgrade path: the generated files as 0.8.0 wrote them (the invite join, the account guard and routes, the --assign
  // routes and the manager's line, handsOver, changesOf) are brought up to date by crmrails upgrade, and check is green.
  const deny = "throw new HTTPException(403, { message: 'your role may not hand rows to another person' })"
  const old080 = {
    'app/api/client-auth.ts': (t) =>
      t
        .replace("    const [existing] = await db.select({ id: clientAccounts.id }).from(clientAccounts).where(eq(clientAccounts.email, invite.email))\n", '')
        .replace(/ {4}\/\/ An invite to an e-mail that already has an account[^\n]*\n {4}if \(existing && invite\.accountId !== existing\.id\)[^\n]*\n/, '')
        .replace("      // A forgot-password link names its account: a new password, and every other session ends.\n      if (existing) {\n        await tx.update(clientAccounts).set({ passwordHash })", "      const [existing] = await tx.select({ id: clientAccounts.id }).from(clientAccounts).where(eq(clientAccounts.email, invite.email))\n      // A new invite or a forgot-password link for an e-mail that has an account: a new password, the company of the link, and every other session ends.\n      if (existing) {\n        await tx.update(clientAccounts).set({ passwordHash, companyId: invite.companyId })")
        .replace('companyId: account.companyId, accountId: account.id, email,', 'companyId: account.companyId, email,'),
    'app/api/_client.ts': (t) => t.replace(/\/\/ {3}Per table:[^\n]*\n/, '').replace("import { ACCOUNT_RIGHTS } from '../rights'\nimport { actionOf, strip } from './_rights'\n", '').replace(/\/\*\* 403 unless app\/rights\.ts ACCOUNT_RIGHTS[\s\S]*?\n  \}\)\n\n/, ''),
    'app/api/client.ts': (t) => t.replace(/ {2}\/\/ What app\/rights\.ts ACCOUNT_RIGHTS[^\n]*\n( {2}\.use\('[^']*', allowAccount\('\w+'\)\)\n)+/, '').replace('import { allowAccount, mine,', 'import { mine,'),
    'app/api/tasks.ts': (t) =>
      t
        .replace(`    // Handed to someone on the team (with reassign in app/rights.ts), or kept by whoever adds it.\n    const ownerId = data.ownerId ?? user.id\n    if (handsOver(user, 'tasks', data) && !can(user, 'tasks', 'reassign')) ${deny}\n`, '    // Handed to someone on the team (a manager may give it to a colleague), or kept by whoever adds it.\n    const ownerId = data.ownerId ?? user.id\n')
        .replace(`    if (handsOver(user, 'tasks', data, before) && !can(user, 'tasks', 'reassign')) ${deny}\n`, ''),
    'app/rights.ts': [["    tasks: { rows: 'own', can: EVERYTHING },", "    tasks: { rows: 'own', can: WORK },"]],
    'app/api/_rights.ts': (t) => t.replace(/\/\*\*\n \* Whether a write hands a row[\s\S]*?\n\}\n\n/, ''),
    'app/api/_activity.ts': (t) =>
      t
        .replace("import { ACCOUNT_RIGHTS, RIGHTS, type Rights } from '../rights'\n", '')
        .replace(/\/\*\* Columns of `table`[\s\S]*?\n\}\n\n/, '')
        .replace("after: Record<string, unknown>, table?: string): string {\n  const skip = ['id', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId', ...hiddenColumns(table)]", "after: Record<string, unknown>): string {\n  const skip = ['id', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId']"),
  }
  for (const [rel, change] of Object.entries(old080)) {
    const path = file(rel)
    let text = readFileSync(path, 'utf8')
    const was = text
    if (typeof change === 'function') text = change(text)
    else for (const [from, to] of change) text = text.replace(from, to)
    writeFileSync(path, text)
    if (text === was) ok(false, `smoke: the 0.8.0 text of ${rel} was not made`)
  }
  // tasks.ts in 0.8.0 called changesOf(before, row) without the table; the invites table had no accountId (left: a migration).
  writeFileSync(file('app/api/tasks.ts'), readFileSync(file('app/api/tasks.ts'), 'utf8').replace("changesOf(before, row, 'tasks')", 'changesOf(before, row)'))
  // 0.8.0 had no Point button either (0.9.0): one upgrade runs both the access fixes and the inspector step.
  rmSync(file('app/dev'), { recursive: true, force: true })
  writeFileSync(file('bunfig.toml'), readFileSync(file('bunfig.toml'), 'utf8').replace(/\n*# bun run dev: marks[\s\S]*$/, '\n'))
  writeFileSync(file('server.ts'), readFileSync(file('server.ts'), 'utf8').replace("import { saveSelection } from './app/dev/selection'\n", '').replace(/ *\/\/ development only: the Point button[^\n]*\n[^\n]*\n/, ''))
  const up = lcli('upgrade')
  ok(up.status === 0 && up.stdout.includes('Point button') && existsSync(file('app/dev/plugin.ts')) && readFileSync(file('bunfig.toml'), 'utf8').includes('./app/dev/plugin.ts') && readFileSync(file('server.ts'), 'utf8').includes("'/__crmrails/selection'"), `the same upgrade adds the Point button of 0.9.0 (${up.stdout.split('\n').filter((l) => l.includes('Point')).join(' | ')})`)
  const upgraded = checkOf()
  const task = readFileSync(file('app/api/tasks.ts'), 'utf8')
  ok(up.status === 0 && up.stdout.includes('Changed: access fixes') && ['app/api/client-auth.ts', 'app/api/_client.ts', 'app/api/client.ts', 'app/api/tasks.ts', 'app/rights.ts', 'app/api/_rights.ts', 'app/api/_activity.ts'].every((f) => up.stdout.includes(f)) && task.includes("can(user, 'tasks', 'reassign')") && readFileSync(file('app/api/client-auth.ts'), 'utf8').includes('invite.accountId !== existing.id') && readFileSync(rightsPath, 'utf8').includes("tasks: { rows: 'own', can: EVERYTHING }"), `crmrails upgrade brings the 0.8.0 files up to date with a Changed: line (${up.stdout.trim().slice(0, 900)} ${up.stderr.slice(0, 300)})`)
  ok(upgraded.ok, `the upgraded app is green (${brief(upgraded)})`)
  const again = lcli('upgrade')
  ok(again.stdout.includes('up to date'), `a second upgrade has nothing to do (${again.stdout.trim().slice(0, 300)})`)
  rmSync(base, { recursive: true, force: true })
}

// ---- interface languages beyond English and Russian: complete catalogs, apps fully translated, formats, crmrails lang ----
async function langsSection() {
  const { russianCatalog } = await import(pathToFileURL(join(ROOT, 'src', 'commands', 'lang.mjs')))
  const { catalog } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'i18n.mjs')))
  const { translations } = await import(pathToFileURL(join(ROOT, 'src', 'commands', 'check.mjs')))
  const ru = russianCatalog()
  const LANGS = ['es', 'de', 'pt', 'fr']
  // Words that are the same in English (brands, abbreviations, cognates); anything else equal to its key is an English leak.
  const SAME = {
    es: ['CRM', 'no', 'ID', 'CSV', 'Excel', 'Total', '{n} min', 'Telegram', 'SMS', 'Error'],
    de: ['CRM', 'Name', 'Team', 'Status', 'Details', 'ID', 'CSV', 'Excel', 'Navigation', 'Telegram', 'SMS', 'Website', 'Filter: {field}'],
    pt: ['CRM', 'ID', 'CSV', 'Excel', 'Total', '{n} min', 'E-mail', 'Telegram', 'SMS', 'Menu'],
    fr: ['CRM', 'Contact', 'image', 'Contacts', 'ID', 'CSV', 'Excel', 'Total', 'Notes', 'Navigation', 'Pages', 'Client', 'E-mail', 'Places', 'Minutes', 'Dates', 'absent', 'place', 'Source', 'Page', 'Telegram', 'SMS', 'Notifications', 'contact', 'Date', 'Menu'],
  }
  const vars = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join()
  for (const lang of LANGS) {
    const c = catalog(lang)
    const problems = [
      ...Object.keys(ru).filter((k) => !(k in c)).map((k) => `missing '${k}'`),
      ...Object.keys(c).filter((k) => !(k in ru)).map((k) => `stale '${k}'`),
      ...Object.entries(c).filter(([k, v]) => v.split('|').some((f) => vars(f) !== vars(k))).map(([k]) => `placeholders of '${k}'`),
      ...Object.entries(c).filter(([k, v]) => v.includes('|') && !/\{n\}/.test(k)).map(([k]) => `forms without {n}: '${k}'`),
      ...Object.entries(c).filter(([k, v]) => k === v && !SAME[lang].includes(k)).map(([k]) => `English '${k}'`),
      ...Object.entries(c).filter(([, v]) => !v.trim() || v.split('|').length > 2).map(([k]) => `empty or 3 forms '${k}'`),
    ]
    ok(problems.length === 0, `src/locales/${lang}.json has every text crmrails writes (${Object.keys(ru).length}), the same {placeholders}, one|other forms only with {n}, no English left (${problems.slice(0, 8).join('; ')})`)
  }

  // Apps in each language with the generators: no framework text missing or left English, TODO only for the app's own names.
  const GENERATORS = [
    ['entity', 'masters', 'name:text:required', 'phone:text', 'user:ref:users', '--shared'],
    ['entity', 'services', 'name:text:required', 'minutes:int:required', 'price:money', '--shared'],
    ['booking', 'visits', '--resource', 'masters', '--service', 'services'],
    ['entity', 'bikes', 'name:text:required', '--shared'],
    ['booking', 'rentals', '--resource', 'bikes', '--multi-day', '--path', 'rent'],
    ['entity', 'teachers', 'name:text:required', 'user:ref:users', '--shared'],
    ['entity', 'families', 'name:text:required', 'email:email'],
    ['entity', 'invoices', 'number:text:required', 'fee:money:required', 'family:ref:families:required', 'dueOn:date', 'scan:file:types=pdf'],
    ['entity', 'lines', 'item:text:required', 'amount:money:required', '--parent', 'invoices'],
    ['accounts', 'parent', '--record', 'families', '--sees', 'invoices', '--signup'],
    ['classes', 'lessons', '--capacity', '8', '--teacher', 'teachers', '--repeat', 'weekly', '--waitlist', '--public', '--accounts', 'parent'],
    ['payments', 'invoices', '--amount', 'fee', '--for', 'parent'],
    ['notifications', '--channels', 'telegram,sms'],
    ['total', 'invoices.billed', 'sum:lines.amount', '--max', '100000', '--label', 'Facturado'],
    ['view', 'invoices', 'overdue', '--where', 'dueOn<today'],
    ['entity', 'products', 'name:text:required', 'price:money', '--shared'],
    ['catalog', 'products'],
    ['role', 'technician', '--can', 'invoices:read'],
    ['reminder', 'invoices.dueOn', '--before', '1d', '--to', 'owner'],
    ['job', 'cleanup', '--every', '1d'],
    ['report', 'billing', '--from', 'invoices', '--group', 'dueOn:month', '--sum', 'fee'],
    ['print', 'invoices', '--template', 'invoice', '--lines', 'lines'],
    ['embed', 'contact-us', '--allow', 'example.com'],
    ['hook', 'webform', '--to', 'contacts'],
    ['calendar', 'invoices.dueOn'],
  ]
  const frameworkTexts = new Set(Object.keys(ru))
  for (const lang of LANGS) {
    const base = join(work, `lang-${lang}`)
    mkdirSync(base, { recursive: true })
    const dir = join(base, 'app')
    const made = createSync(['app', '--lang', lang, '--example', 'crm', '--no-install'], { cwd: base, encoding: 'utf8' })
    const runs = GENERATORS.map((g) => spawnSync('node', [CLI, 'add', ...g], { cwd: dir, encoding: 'utf8' }))
    const failed = runs.map((r, i) => (r.status === 0 ? null : `${GENERATORS[i].slice(0, 2).join(' ')}: ${r.stderr.trim().split('\n').pop()}`)).filter(Boolean)
    const config = JSON.parse(readFileSync(join(dir, 'crmrails.json'), 'utf8'))
    const warnings = translations(dir, config)
    const missing = warnings.filter((w) => !w.message.includes('TODO'))
    const todo = warnings.filter((w) => w.message.includes('TODO')).map((w) => w.message.match(/^'(.*)' is not/)?.[1])
    const leaked = todo.filter((k) => frameworkTexts.has(k))
    const dict = readFileSync(join(dir, 'app', 'locales', `${lang}.ts`), 'utf8')
    const q = (x) => `'${x.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
    const english = Object.keys(ru).filter((k) => dict.includes(`${q(k)}: ${q(k)},`) && !SAME[lang].includes(k))
    const scan = spawnSync('bun', [join(ROOT, 'scripts', 'i18n-scan.ts'), join(dir, 'app', 'ui')], { encoding: 'utf8' })
    const raw = scan.stdout.trim() ? JSON.parse(scan.stdout).map((p) => p.text).filter((t) => !/^(present|absent|utm_\w+)$/.test(t)) : ['scan failed: ' + scan.stderr.slice(0, 200)]
    ok(
      made.status === 0 && failed.length === 0 && config.lang === lang && !existsSync(join(dir, 'app', 'locales', 'ru.ts')) && missing.length === 0 && leaked.length === 0 && english.length === 0 && raw.length === 0 && todo.length > 0,
      `--lang ${lang} with ${GENERATORS.length} generators and the CRM example: every t() text and server message has a ${lang} entry, // TODO only for the app's own names (${todo.length}), no raw UI text (${JSON.stringify({ failed, missing: missing.slice(0, 4).map((w) => w.message), leaked, english: english.slice(0, 5), raw: raw.slice(0, 5) })})`,
    )
    if (lang === 'es') {
      // check warns about a server message and a t() text that have no Spanish entry, with file and line (a guard broken on purpose).
      const api = join(dir, 'app', 'api', 'invoices.ts')
      const original = readFileSync(api, 'utf8')
      writeFileSync(api, original + "\nexport const _probe = () => { throw new HTTPException(409, { message: 'this invoice is locked' }) }\nexport const _label = () => t('Brand new label')\n")
      const broken = translations(dir, config).filter((w) => w.message.includes('this invoice is locked') || w.message.includes('Brand new label'))
      writeFileSync(api, original)
      ok(broken.length === 2 && broken.every((w) => w.file === 'app/api/invoices.ts' && w.line > 1 && w.fix.includes('app/locales/es.ts') && w.message.includes('Spanish')) && broken.some((w) => w.message.includes('server message')), `a new server message and a new t() text without a Spanish entry are warnings with file, line and app/locales/es.ts (${JSON.stringify(broken.map((w) => w.message))})`)
      const plain = spawnSync('node', [CLI, 'add', 'entity', 'cars', 'make:text:label=Marca', 'vin:text', '--title', 'Coches'], { cwd: dir, encoding: 'utf8' })
      const carDict = readFileSync(join(dir, 'app', 'locales', 'es.ts'), 'utf8')
      ok(plain.status === 0 && carDict.includes("'Marca': 'Marca',\n") && carDict.includes("'Coches': 'Coches',\n") && carDict.includes("'car': 'coches',") && carDict.includes("'Vin': 'Vin', // TODO translate") && plain.stdout.includes('translate in app/locales/es.ts'), `labels and titles given in Spanish are taken as written, a derived one is a TODO (${plain.stdout.split('\n').pop()})`)
      const frozen = spawnSync('node', [CLI, 'add', 'crm', '--frozen'], { cwd: dir, encoding: 'utf8' })
      ok(frozen.status !== 0 && frozen.stderr.includes('English and Russian'), 'frozen packs are refused in a Spanish app')
    }
    if (lang === 'pt') {
      const i18n = readFileSync(join(dir, 'app', 'i18n.ts'), 'utf8')
      const test = readFileSync(join(dir, 'app', 'test', 'invoices-invoice-print.test.ts'), 'utf8')
      ok(i18n.includes("export const LOCALE = 'pt-BR'") && i18n.includes("export const CURRENCY = 'BRL'") && i18n.includes('export const WEEK_START = 7') && i18n.includes("import texts from './locales/pt'") && readFileSync(join(dir, 'app', 'ui', 'index.html'), 'utf8').includes('<html lang="pt"') && test.includes('nº ${row.id}'), 'a pt app: pt-BR, BRL, weeks from Sunday, <html lang="pt">, the print test looks for "nº"')
    }
  }

  // One language end to end: a Spanish CRM installed, checked, served; then crmrails lang fr.
  const es = scratchApp('lang-es-full', '--lang', 'es', '--example', 'crm', '--locale', 'es-MX', '--currency', 'mxn')
  const green = es.checkOf()
  ok(es.created && green.ok && green.tests.failed === 0 && !green.warnings.some((w) => w.check === 'i18n'), `the Spanish CRM passes check with every text translated (${es.brief(green)} ${JSON.stringify(green.warnings?.slice(0, 3))})`)
  const fmt = spawnSync('bun', ['-e', "const { money, date } = await import('./app/ui/kit.tsx'); const { t, translateError, WEEK_START } = await import('./app/i18n.ts'); console.log(JSON.stringify([money(1234567).replace(/\\s/g, ' '), date('2026-03-05T12:00:00Z'), t('{n} selected', { n: 1 }), t('{n} selected', { n: 3 }), t('Delete {n} rows?', { n: 2 }), translateError('contact not found'), translateError('too many requests, try again in 5 s'), WEEK_START]))"], { cwd: es.dir, encoding: 'utf8' })
  const shown = fmt.status === 0 ? JSON.parse(fmt.stdout.trim().split('\n').pop()) : []
  ok(shown[0] === '$12,345.67' && shown[1] === '05/03/2026' && shown[2] === '1 seleccionado' && shown[3] === '3 seleccionados' && shown[4] === '¿Eliminar 2 registros?' && shown[5] === 'No encontrado o no es suyo: contacto' && /^Demasiadas solicitudes.*5 s$/.test(shown[6] ?? '') && shown[7] === 7, `es-MX: money in MXN as Mexico writes it, day first, plural forms by n, server messages translated, weeks from Sunday (${fmt.stdout.trim()}${fmt.stderr.slice(0, 300)})`)
  const EPORT = await freePort()
  await startServer({}, { cwd: es.dir, port: EPORT })
  try {
    const boss = session(EPORT)
    await boss('POST', '/auth/setup', { email: 'jefa@example.com', password: 'secret123', name: 'Jefa' })
    const bad = await boss('POST', '/contacts', { name: 'Ana', email: 'no-es-correo' })
    const gone = await boss('GET', '/contacts/99999')
    ok(bad.status === 400 && /correo/i.test(bad.body.error?.message ?? bad.body.error ?? '') && gone.body.error === 'contact not found', `a validation message comes in Spanish from zod; server messages stay English for the browser to translate (${JSON.stringify(bad.body).slice(0, 200)})`)
  } finally {
    await stopServer()
  }
  const switched = es.run('lang', 'fr')
  const fr = es.checkOf()
  const i18n = readFileSync(es.file('app/i18n.ts'), 'utf8')
  ok(switched.status === 0 && fr.ok && fr.tests.failed === 0 && !fr.warnings.some((w) => w.check === 'i18n') && i18n.includes("export const LANG = 'fr'") && i18n.includes("export const LOCALE = 'fr-FR'") && i18n.includes("import texts from './locales/fr'") && JSON.parse(readFileSync(es.file('crmrails.json'), 'utf8')).lang === 'fr' && readFileSync(es.file('app/ui/index.html'), 'utf8').includes('<html lang="fr"') && existsSync(es.file('app/locales/es.ts')), `crmrails lang fr turns the Spanish CRM French: no warning, tests green, the Spanish dictionary kept (${switched.stdout.split('\n').slice(0, 2).join(' | ')} ${JSON.stringify(fr.warnings?.slice(0, 3))})`)
  rmSync(join(work, 'lang-es-full'), { recursive: true, force: true })

  // crmrails lang on an English app with its own table: crmrails's texts translated, the app's own names marked TODO.
  const enBase = join(work, 'lang-en')
  mkdirSync(enBase, { recursive: true })
  const en = join(enBase, 'app')
  createSync(['app', '--no-install'], { cwd: enBase, encoding: 'utf8' })
  ok(readFileSync(join(en, 'app', 'i18n.ts'), 'utf8').includes('export const WEEK_START = 1 '), 'an English app made without --locale starts weeks on Monday, as before languages')
  // Sunday only when the locale says so; an English app made by 0.7 keeps Monday on upgrade.
  createSync(['us', '--no-install', '--locale', 'en-US'], { cwd: enBase, encoding: 'utf8' })
  const usI18n = readFileSync(join(enBase, 'us', 'app', 'i18n.ts'), 'utf8')
  writeFileSync(join(enBase, 'us', 'app', 'i18n.ts'), readFileSync(join(ROOT, 'src', 'lib', 'legacy', 'i18n.ts'), 'utf8'))
  const usUp = spawnSync('node', [CLI, 'upgrade'], { cwd: join(enBase, 'us'), encoding: 'utf8' })
  ok(usI18n.includes('export const WEEK_START = 7 ') && usUp.status === 0 && readFileSync(join(enBase, 'us', 'app', 'i18n.ts'), 'utf8').includes('export const WEEK_START = 1 '), `--locale en-US starts weeks on Sunday; an English app made before languages keeps Monday on upgrade (${usUp.stdout.trim().split('\n')[0]} ${usUp.stderr.slice(0, 200)})`)
  const encli = (...args) => spawnSync('node', [CLI, ...args], { cwd: en, encoding: 'utf8' })
  encli('add', 'entity', 'cars', 'make:text:required', 'plate:text')
  const toDe = encli('lang', 'de')
  const de = translations(en, JSON.parse(readFileSync(join(en, 'crmrails.json'), 'utf8')))
  const deDict = readFileSync(join(en, 'app', 'locales', 'de.ts'), 'utf8')
  ok(toDe.status === 0 && de.every((w) => w.message.includes('TODO')) && de.some((w) => w.message.includes("'Cars'")) && deDict.includes("'Search': 'Suchen',") && deDict.includes("'Sign in': 'Anmelden',") && toDe.stdout.includes('// TODO translate'), `crmrails lang de on an English app: crmrails's texts in German, the app's own names left as TODO (${toDe.stdout.split('\n')[1]})`)
  ok(encli('lang', 'it').status !== 0 && encli('lang', 'de', '--currency', 'euro').status !== 0, 'crmrails lang refuses a language it has no texts for and a currency that is not a code')
  // An app made by 0.7: its app/i18n.ts and kit.tsx as they were get LOCALE, CURRENCY and WEEK_START with the next add.
  writeFileSync(join(en, 'app', 'i18n.ts'), readFileSync(join(ROOT, 'src', 'lib', 'legacy', 'i18n.ts'), 'utf8').replace("export const LANG = 'en' as", "export const LANG = 'de' as"))
  const kit = join(en, 'app', 'ui', 'kit.tsx')
  writeFileSync(kit, readFileSync(kit, 'utf8').replace("import { CURRENCY, LOCALE, t } from '../i18n'", "import { LANG, LOCALE, t } from '../i18n'").replace(/export const DEFAULT_CURRENCY = CURRENCY/, "export const DEFAULT_CURRENCY = LANG === 'ru' ? 'RUB' : 'USD'"))
  const upgraded = encli('add', 'entity', 'notes', 'body:text:required')
  const after = readFileSync(join(en, 'app', 'i18n.ts'), 'utf8')
  ok(upgraded.status === 0 && upgraded.stdout.includes('language settings added') && after.includes("export const LANG = 'de'") && after.includes("export const CURRENCY = 'EUR'") && after.includes("import texts from './locales/de'") && readFileSync(kit, 'utf8').includes('export const DEFAULT_CURRENCY = CURRENCY'), `an app made before languages gets LOCALE, CURRENCY, WEEK_START with its next add (${upgraded.stdout.split('\n')[0]})`)

  const help = spawnSync('node', [CLI, 'help', 'languages'], { encoding: 'utf8' })
  const agents = readFileSync(join(work, 'lang-fr', 'app', 'AGENTS.md'), 'utf8')
  ok(help.status === 0 && ['crmrails lang', 'WEEK_START', 'TODO translate', 'one|other', 'right-to-left'].every((s) => help.stdout.includes(s)) && agents.includes('crmrails help languages') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 800, `crmrails help languages prints the recipe; AGENTS.md points to it (${Buffer.byteLength(agents)} bytes)`)
  for (const lang of LANGS) rmSync(join(work, `lang-${lang}`), { recursive: true, force: true })
  rmSync(enBase, { recursive: true, force: true })
}

// ---- try --visual and the Point button: screenshots, layout findings, dev-only marks ----
async function visualSection() {
  const { findBrowser, launch } = await import(pathToFileURL(join(ROOT, 'src', 'try', 'visual.mjs')).href)
  const vapp = join(work, 'visual')
  ok(createSync(['visual'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for try --visual')
  const vcli = (args, env = {}) => spawnSync('node', [CLI, ...args], { cwd: vapp, encoding: 'utf8', env: { ...process.env, ...env } })
  ok(vcli(['add', 'entity', 'clients', 'name:text:required', 'email:email']).status === 0, 'add entity clients')
  const agents = readFileSync(join(vapp, 'AGENTS.md'), 'utf8')
  const help = spawnSync('node', [CLI, 'help', 'visual'], { encoding: 'utf8' })
  ok(help.status === 0 && ['try --visual', '.crmrails/visual', 'sideways-scroll', 'crmrails selection', 'CRMRAILS_BROWSER'].every((s) => help.stdout.includes(s)) && pointsTo(agents, 'visual') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 300, `crmrails help visual prints the recipe; AGENTS.md points to it (${Buffer.byteLength(agents)} bytes)`)
  // A page with three layout mistakes (a row wider than the window, a label cut by its box, a button over another) and a clean one.
  writeFileSync(
    join(vapp, 'app', 'ui', 'pages', 'Broken.tsx'),
    `import { Button, Card, PageHeader } from '../kit'

export function Broken() {
  return (
    <div>
      <PageHeader title="Broken" />
      <Card title="Layout">
        <div style={{ width: 1700, padding: 8 }}>A row wider than the window</div>
        <span id="cut" style={{ display: 'inline-block', width: 70, overflow: 'hidden', whiteSpace: 'nowrap' }}>A label much too long for its box</span>
        <div style={{ display: 'flex' }}>
          <Button>First action</Button>
          <Button variant="secondary" style={{ marginLeft: -40 }}>Second action</Button>
        </div>
      </Card>
    </div>
  )
}
`,
  )
  writeFileSync(join(vapp, 'app', 'ui', 'pages', 'Clean.tsx'), `import { Card, PageHeader } from '../kit'\n\nexport function Clean() {\n  return (\n    <div style={{ padding: 24 }}>\n      <PageHeader title="Clean" />\n      <Card title="All fine">\n        <p id="plain">Plain text in a card.</p>\n      </Card>\n    </div>\n  )\n}\n`)
  edit(join(vapp, 'app', 'ui', 'pages.ts'), '// crmrails:page-imports', "import { Broken } from './pages/Broken'\nimport { Clean } from './pages/Clean'\n// crmrails:page-imports")
  edit(join(vapp, 'app', 'ui', 'pages.ts'), '  // crmrails:pages-end', "  { path: '/broken', title: 'Broken', component: Broken, role: 'admin' },\n  { path: '/clean', title: 'Clean', component: Clean, public: true },\n  // crmrails:pages-end")

  const off = vcli(['try', '--visual'], { CRMRAILS_BROWSER: 'off' })
  ok(off.status === 0 && off.stdout.includes('- visual: not tried, CRMRAILS_BROWSER=off') && off.stdout.trim().endsWith('all passed') && !existsSync(join(vapp, '.crmrails', 'visual')), `with no browser try --visual says so and passes (${off.stdout.split('\n').filter((l) => l.includes('visual')).join(' | ')})`)

  const browser = findBrowser()
  const runs = () => (existsSync(join(vapp, '.crmrails', 'visual')) ? readdirSync(join(vapp, '.crmrails', 'visual')).sort() : [])
  if (browser.none) console.log(`- no Chrome on this machine (${browser.none}): screenshots and the Point button not checked`)
  else {
    const broken = vcli(['try', '--pages', '/broken,/clean'])
    const found = broken.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
    const of = (what, page = '/broken') => found.filter((f) => f.what === what && f.page === page)
    const viewports = (fs) => fs.map((f) => f.viewport).sort().join()
    ok(broken.status === 1 && broken.stdout.includes('✗ visual:') && viewports(of('sideways-scroll')) === 'dark,desktop,phone' && of('sideways-scroll').every((f) => f.severity === 'error' && f.role === 'admin' && f.fix && f.screenshot), `the broken page: sideways scroll in every viewport fails try (${broken.stdout.split('\n').filter((l) => l.startsWith('✗') || l.includes('sideways-scroll on')).slice(0, 4).join(' | ')})`)
    const cut = of('clipped-text')[0]
    const over = of('overlap')[0]
    const wide = of('past-window-edge')[0]
    ok(cut?.selector === '#cut' && cut.source?.startsWith('app/ui/pages/Broken.tsx:9 Broken') && cut.severity === 'warning' && over?.text === 'Second action' && over.source?.startsWith('app/ui/pages/Broken.tsx:12') && wide?.text === 'A row wider than the window', `the clipped label, the overlapping button and the wide row are found, each with its file and line (${JSON.stringify({ cut, over: over?.detail, wide: wide?.detail })})`)
    ok(!found.some((f) => f.page === '/clean') && found.every((f) => f.severity === 'warning' || f.what === 'sideways-scroll'), `the clean page has no findings; only the sideways scroll is an error (${found.filter((f) => f.page === '/clean' || (f.severity === 'error' && f.what !== 'sideways-scroll')).map((f) => f.what + ' ' + f.detail).join('; ')})`)
    const last = runs().at(-1)
    const index = last ? JSON.parse(readFileSync(join(vapp, '.crmrails', 'visual', last, 'index.json'), 'utf8')) : { shots: [] }
    const pngs = index.shots.filter((s) => existsSync(join(vapp, s.file)) && readFileSync(join(vapp, s.file)).subarray(1, 4).toString() === 'PNG')
    ok(index.shots.length === 6 && pngs.length === 6 && index.shots.every((s) => s.page && s.role && s.size && Array.isArray(s.findings)) && index.shots.some((s) => s.size === '390x844@2x') && found.every((f) => existsSync(join(vapp, f.screenshot))), `six screenshots (two pages × desktop, phone, dark) and index.json in .crmrails/visual/${last} (${index.shots.map((s) => s.file.split('/').pop()).join(', ')})`)
    const clean = vcli(['try', '--pages', '/clean'])
    ok(clean.status === 0 && !clean.stdout.split('\n').some((l) => l.startsWith('{')) && /✓ visual: 1 page as visitor: 3 screenshots/.test(clean.stdout), `try --pages /clean passes with no findings (${clean.stdout.split('\n').find((l) => l.includes('visual'))})`)
  }

  // Dev: every element carries data-cr and the page loads the Point button; production has neither.
  const port = await freePort()
  const bundleOf = async () => {
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
    let js = ''
    for (const m of html.matchAll(/src="([^"]+\.js)"/g)) js += await (await fetch(`http://127.0.0.1:${port}${m[1]}`)).text()
    return js
  }
  await startServer({}, { cwd: vapp, port })
  try {
    const dev = await bundleOf()
    ok(dev.includes('app/ui/pages/Broken.tsx:8 Broken') && dev.includes('app/ui/pages/Clients.tsx:') && / clients"/.test(dev.match(/data-cr["']?: ?"app\/ui\/pages\/Clients\.tsx:[^"]*"/)?.[0] ?? '') && dev.includes('data-crmrails-inspector'), 'in development every element carries data-cr (file:line, component, table) and the Point button is in the page')
    const forged = await fetch(`http://127.0.0.1:${port}/__crmrails/selection`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: JSON.stringify({ file: 'x' }) })
    ok(forged.status === 403 && !existsSync(join(vapp, '.crmrails', 'selection.json')), `another site cannot write the selection (${forged.status})`)
    const none = vcli(['selection'])
    ok(none.status === 1 && JSON.parse(none.stdout).selection === null, 'crmrails selection with nothing pointed at says so')
    // Only this computer: a page under another host name (DNS rebinding) or a request from the network is refused.
    const { request: httpRequest } = await import('node:http')
    const { networkInterfaces } = await import('node:os')
    const pointAt = (address, host) =>
      new Promise((resolve) => {
        const req = httpRequest({ host: address, port, path: '/__crmrails/selection', method: 'POST', headers: { host, origin: `http://${host}`, 'content-type': 'application/json' } }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode))
        })
        req.on('error', () => resolve(0))
        req.end(JSON.stringify({ file: 'x' }))
      })
    const rebound = await pointAt('127.0.0.1', `rebound.example:${port}`)
    const lan = Object.values(networkInterfaces()).flat().find((n) => n && n.family === 'IPv4' && !n.internal)?.address
    const fromLan = lan ? await pointAt(lan, `localhost:${port}`) : null
    const leftAlone = !existsSync(join(vapp, '.crmrails', 'selection.json'))
    const local = await pointAt('127.0.0.1', `localhost:${port}`)
    const saved = existsSync(join(vapp, '.crmrails', 'selection.json'))
    rmSync(join(vapp, '.crmrails', 'selection.json'), { force: true })
    ok(rebound === 403 && (fromLan === null || fromLan === 403 || fromLan === 0) && leftAlone && local === 200 && saved, `the Point button route answers this computer only: another Host ${rebound}, from ${lan ?? 'no network address'} ${fromLan ?? 'not tried'}; localhost ${local}`)
    if (!browser.none) {
      const cdp = launch(browser.path, { lang: 'en', locale: 'en-US' })
      try {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
        const s = (m, p) => cdp.send(m, p, sessionId)
        await s('Page.navigate', { url: `http://127.0.0.1:${port}/#/clean` })
        let at = null
        for (let i = 0; i < 100 && !at?.button; i++) {
          await new Promise((r) => setTimeout(r, 100))
          at = (await s('Runtime.evaluate', { returnByValue: true, expression: "(() => { const p = document.getElementById('plain'); const r = p && p.getBoundingClientRect(); return r ? { x: r.x + 5, y: r.y + 5, button: !!document.querySelector('[data-crmrails-inspector]') } : null })()" })).result.value
        }
        // Alt+click: the element's place goes to .crmrails/selection.json.
        for (const type of ['mousePressed', 'mouseReleased']) await s('Input.dispatchMouseEvent', { type, x: at?.x ?? 0, y: at?.y ?? 0, button: 'left', clickCount: 1, modifiers: 1 })
        for (let i = 0; i < 50 && !existsSync(join(vapp, '.crmrails', 'selection.json')); i++) await new Promise((r) => setTimeout(r, 100))
      } finally {
        await cdp.close()
      }
      const picked = vcli(['selection'])
      const sel = picked.status === 0 ? JSON.parse(picked.stdout).selection : null
      ok(sel?.file === 'app/ui/pages/Clean.tsx' && sel.line === 8 && sel.component === 'Clean' && sel.route === '#/clean' && sel.text === 'Plain text in a card.' && sel.selector === '#plain' && sel.chain?.some((c) => c.startsWith('app/ui/kit.tsx:')), `Alt+click in the browser: crmrails selection prints the file, line, component and route (${picked.stdout.slice(0, 300)})`)
    }
  } finally {
    await stopServer()
  }
  await startServer({ NODE_ENV: 'production' }, { cwd: vapp, port })
  try {
    const prod = await bundleOf()
    const post = await fetch(`http://127.0.0.1:${port}/__crmrails/selection`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }, body: '{}' })
    ok(prod.length > 1000 && !/data-cr|crmrails-inspector|__crmrails/.test(prod) && post.status === 404, `the production bundle (${prod.length} bytes) has no data-cr marks and no Point button; the route answers 404`)
  } finally {
    await stopServer()
  }
  const out = join(work, 'visual-build')
  const build = spawnSync('bun', ['build', 'app/ui/index.html', '--production', '--outdir', out], { cwd: vapp, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } })
  const built = existsSync(out) ? readdirSync(out).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(out, f), 'utf8')).join('') : ''
  ok(build.status === 0 && built.length > 1000 && !/data-cr|crmrails-inspector|__crmrails/.test(built), 'bun build --production: no marks and no Point button in the output')

  // An app made before 0.9 gets the Point button from crmrails upgrade.
  rmSync(join(vapp, 'app', 'dev'), { recursive: true, force: true })
  writeFileSync(join(vapp, 'bunfig.toml'), '[test]\npreload = ["./app/test/setup.ts"]\n')
  const server = readFileSync(join(vapp, 'server.ts'), 'utf8')
  writeFileSync(join(vapp, 'server.ts'), server.replace("import { saveSelection } from './app/dev/selection'\n", '').replace(/ *\/\/ development only: the Point button[^\n]*\n[^\n]*\n/, ''))
  const up = vcli(['upgrade'])
  // One made by 0.9.0 before the route took this computer only gets that too.
  const sel = readFileSync(join(vapp, 'app', 'dev', 'selection.ts'), 'utf8')
  const guard = sel.slice(sel.indexOf('/** Only this computer writes here'), sel.indexOf("  if (!fromThisComputer(req, peer)) return new Response('forbidden', { status: 403 })\n") + "  if (!fromThisComputer(req, peer)) return new Response('forbidden', { status: 403 })\n".length)
  writeFileSync(join(vapp, 'app', 'dev', 'selection.ts'), sel.replace(guard, "export async function saveSelection(req: Request) {\n  // Only the app's own page writes here: a JSON POST from another site is cross-origin and has another Origin.\n  if (req.headers.get('origin') !== new URL(req.url).origin) return new Response('forbidden', { status: 403 })\n"))
  writeFileSync(join(vapp, 'server.ts'), readFileSync(join(vapp, 'server.ts'), 'utf8').replace('{ POST: (req, srv) => (dev ? saveSelection(req, srv.requestIP(req)?.address) : ', '{ POST: (req) => (dev ? saveSelection(req) : '))
  const up090 = vcli(['upgrade'])
  ok(guard.length > 100 && up090.status === 0 && up090.stdout.includes('answers this computer only') && readFileSync(join(vapp, 'app', 'dev', 'selection.ts'), 'utf8') === sel && readFileSync(join(vapp, 'server.ts'), 'utf8').includes('saveSelection(req, srv.requestIP(req)?.address)'), `crmrails upgrade makes the Point button of a 0.9.0 app answer this computer only (${up090.stdout.split('\n').filter((l) => l.includes('Point')).join(' | ')})`)
  ok(up.status === 0 && up.stdout.includes('Point button') && ['app/dev/plugin.ts', 'app/dev/inspector.ts', 'app/dev/selection.ts'].every((f) => existsSync(join(vapp, f))) && readFileSync(join(vapp, 'bunfig.toml'), 'utf8').includes('./app/dev/plugin.ts') && readFileSync(join(vapp, 'server.ts'), 'utf8').includes("'/__crmrails/selection'"), `crmrails upgrade adds the Point button to an older app (${up.stdout.trim().slice(0, 200)})`)
  rmSync(vapp, { recursive: true, force: true })
  rmSync(out, { recursive: true, force: true })
}

// ---- first look (0.10): the home summary per role, "New <thing>" forms that open at the top, checks in the app's
// language, a confirmation after saving, tables as cards on a phone, values in plain words ----
async function firstlookSection() {
  const x = scratchApp('firstlook')
  ok(x.created, 'create an app for the first look')
  const steps = [
    x.run('add', 'entity', 'companies', 'name:text:required'),
    x.run('add', 'entity', 'contacts', 'name:text:required', 'email:email', 'stage:status:lead,won,no_show', 'company:ref:companies', 'amount:money', 'phone:text', 'city:text'),
    x.run('add', 'tasks', '--on', 'contacts'),
    x.run('add', 'report', 'sales', '--from', 'contacts', '--group', 'createdAt:month', '--sum', 'amount', '--title', 'Sales'),
    x.run('add', 'invoices', '--customer', 'companies'),
    x.run('add', 'entity', 'masters', 'name:text:required', '--shared'),
    x.run('add', 'booking', 'appointments', '--resource', 'masters'),
    x.run('add', 'role', 'intern', '--can', 'contacts:read'),
  ]
  ok(steps.every((s) => s.status === 0), `entities, tasks, a report, invoices, a booking and a role (${steps.map((s) => s.stderr.trim()).filter(Boolean).join(' | ').slice(0, 400)})`)
  edit(x.file('app/rights.ts'), "    contacts: { rows: 'own', can: LOOK },", "    contacts: { rows: 'own', can: LOOK, hide: ['amountCents'] },")
  const home = readFileSync(x.file('app/ui/pages/Home.tsx'), 'utf8')
  ok(
    ["reads(user.role, 'invoices') && <InvoicesHome", "reads(user.role, 'tasks') && <TasksHome", "reads(user.role, 'contacts', 'amountCents') && <SalesReportHome", "reads(user.role, 'appointments') && <AppointmentsHome"].every((s) => home.includes(s)) && !/on the left/i.test(home),
    `the home page has a card from each generator, each behind reads() of app/rights.ts, and no "on the left" (${home.split('\n').filter((l) => l.includes('reads(user.role')).join(' | ')})`,
  )
  const list = readFileSync(x.file('app/ui/pages/Contacts.tsx'), 'utf8')
  ok(
    list.includes("{t('New {thing}', { thing: t('Contact') })}") && !list.includes('New record') && list.includes("<FormCard title={t('New {thing}', { thing: t('Contact') })}") && list.includes('noValidate') && list.includes('invalidFields(e.currentTarget)') && list.includes("<Field label={t('Name')} required error={bad.name}>") && list.includes("toast(t('Added: {name}'") && list.includes('highlight={added}'),
    'the list says "New Contact", opens the form at the top, checks it in the app\'s language, marks required fields, confirms what was added and marks its row',
  )
  const toolbar = list.slice(list.indexOf('<div className="cr-toolbar">'), list.indexOf('<FiltersOn'))
  ok(toolbar.includes("t('Filter: {field}', { field: t('Company') })") && !toolbar.includes("<Field label={t('Company')}>") && list.includes('<FiltersOn names={filtersOn} onReset={() => setFilter(noFilter)} />'), 'a list filter is never labelled like a field of the form, and the filters that are on show with Reset')
  ok(list.includes('valueLabel(r.stage)') && readFileSync(x.file('app/ui/pages/Invoices.tsx'), 'utf8').includes("t('Filter: {field}', { field: t('Company') })"), 'statuses show in plain words; the invoices filter is labelled apart from the form too')
  const c1 = x.checkOf()
  ok(c1.ok, `check passes with the home cards and a role that may not see the amounts (${x.brief(c1)})`)
  // On purpose: the report sums a column hidden from the intern role. check must catch it.
  const reportApi = x.file('app/api/salesReport.ts')
  const reportText = readFileSync(reportApi, 'utf8')
  writeFileSync(reportApi, reportText.replace(/ *if \(hiddenFields\(c\.req\.raw\)\.includes\('amountCents'\)\)[^\n]*\n/, ''))
  const leak = x.checkOf()
  writeFileSync(reportApi, reportText)
  ok(!leak.ok && leak.errors.some((e) => e.check === 'rights' && e.file === 'app/api/salesReport.ts' && e.message.includes('contacts.amountCents') && e.message.includes('hides from that role') && e.fix.includes("reads(user.role, 'contacts', 'amountCents')")), `check fails when a sum reaches a role that has its column hidden (${x.brief(leak)})`)
  const labels = spawnSync('bun', ['-e', "const { valueLabel } = await import('./app/ui/kit.tsx'); const { translateError } = await import('./app/i18n.ts'); const { reads } = await import('./app/ui/pages/Home.tsx'); console.log(JSON.stringify([valueLabel('no_show'), valueLabel('manager'), translateError('company not found'), reads('intern', 'contacts'), reads('intern', 'contacts', 'amountCents'), reads('intern', 'invoices'), reads('admin', 'invoices')]))"], { cwd: x.dir, encoding: 'utf8' })
  const [noShow, role, notYours, internReads, internSum, internInvoices, adminInvoices] = labels.status === 0 ? JSON.parse(labels.stdout.trim().split('\n').pop()) : []
  ok(noShow === 'No show' && role === 'Manager' && notYours === 'Company not found or not yours' && internReads === 'some' && internSum === null && internInvoices === null && adminInvoices === 'all', `codes in plain words, "not found or not yours", and reads() per role (${labels.stdout.trim()}${labels.stderr.slice(0, 300)})`)

  // A Spanish app: "New <thing>" and the checks in Spanish.
  const es = scratchApp('firstlook-es', '--lang', 'es')
  es.run('add', 'entity', 'clientes', 'nombre:text:required:label=Nombre', '--title', 'Clientes', '--singular-title', 'Cliente')
  const esDict = existsSync(es.file('app/locales/es.ts')) ? readFileSync(es.file('app/locales/es.ts'), 'utf8') : ''
  const catalogEs = JSON.parse(readFileSync(join(ROOT, 'src', 'locales', 'es.json'), 'utf8'))
  const esCheck = es.checkOf()
  ok(esDict.includes(`'New {thing}': '${catalogEs['New {thing}']}'`) && esDict.includes(`'Fill this in': '${catalogEs['Fill this in']}'`) && esDict.includes(`'Filter: {field}': '${catalogEs['Filter: {field}']}'`) && readFileSync(es.file('app/ui/pages/Clientes.tsx'), 'utf8').includes("{t('New {thing}', { thing: t('Cliente') })}") && !esCheck.warnings.some((w) => w.check === 'i18n'), `in a Spanish app the button reads "Añadir: Cliente", the checks are Spanish, nothing left to translate (${esDict.split('\n').filter((l) => /New |Fill this/.test(l)).join(' | ')} ${JSON.stringify(esCheck.warnings).slice(0, 300)})`)
  rmSync(join(es.dir, '..'), { recursive: true, force: true })

  // An app made by 0.9: crmrails upgrade gives it the home page, the shell, the Table and the texts.
  const old = scratchApp('firstlook-old')
  const before = (rel) => readFileSync(join(ROOT, 'src', 'theme', 'before-0.10', rel), 'utf8')
  for (const rel of ['app/ui/pages/Home.tsx', 'app/ui/pages/Account.tsx', 'app/ui/pages/Team.tsx', 'app/ui/kit.tsx', 'app/ui/blocks.tsx']) writeFileSync(old.file(rel), before(rel))
  writeFileSync(old.file('app/ui/crmrails.css'), readFileSync(old.file('app/ui/crmrails.css'), 'utf8').replace(/cr-table--cards/g, 'cr-table--x'))
  edit(old.file('app/i18n.ts'), readFileSync(old.file('app/i18n.ts'), 'utf8').match(/  \/\/ A row of someone else[\s\S]*?\n  }\n/)[0], "  if (missing) return t('{what} not found', { what: t(missing[1]) })\n")
  const up = old.run('upgrade')
  const same = (rel) => readFileSync(old.file(rel), 'utf8') === readFileSync(join(ROOT, 'template', 'base', rel), 'utf8')
  ok(up.status === 0 && up.stdout.includes('home summary') && ['app/ui/pages/Home.tsx', 'app/ui/pages/Account.tsx', 'app/ui/pages/Team.tsx', 'app/i18n.ts'].every(same) && readFileSync(old.file('app/ui/kit.tsx'), 'utf8').includes('highlight') && readFileSync(old.file('app/ui/blocks.tsx'), 'utf8').includes('export function SummaryCard') && readFileSync(old.file('app/ui/blocks.tsx'), 'utf8').includes("t('Menu')") && readFileSync(old.file('app/ui/crmrails.css'), 'utf8').includes('cr-table--cards'), `crmrails upgrade brings an untouched 0.9 app the home page, the Menu button, the Table and the stylesheet (${up.stdout.split('\n').filter((l) => l.includes('home summary')).join(' ').slice(0, 300)}${up.stderr.slice(0, 200)})`)
  const oldAdd = old.run('add', 'entity', 'notes', 'title:text:required')
  const oldCheck = old.checkOf()
  ok(oldAdd.status === 0 && oldCheck.ok, `after the upgrade a new list page compiles and check passes (${old.brief(oldCheck)})`)
  rmSync(join(old.dir, '..'), { recursive: true, force: true })

  // Over HTTP and in the browser: every card shows each person only their own numbers.
  const port = await freePort()
  await startServer({}, { cwd: x.dir, port })
  const { findBrowser, launch } = await import(pathToFileURL(join(ROOT, 'src', 'try', 'visual.mjs')).href)
  try {
    const boss = session(port)
    await boss('POST', '/auth/setup', { email: 'boss@first.test', password: 'secret123', name: 'Boss' })
    for (const [email, role] of [['ann@first.test', 'manager'], ['bob@first.test', 'manager'], ['ida@first.test', 'intern']]) await addPerson(boss, { email, name: email.split('@')[0], role, port })
    const signIn = async (email) => {
      const s = session(port)
      await s('POST', '/auth/login', { email, password: 'secret123' })
      return s
    }
    const [ann, bob, ida] = [await signIn('ann@first.test'), await signIn('bob@first.test'), await signIn('ida@first.test')]
    const yesterday = new Date(Date.now() - 86400000).toISOString()
    const company = (await ann('POST', '/companies', { name: 'Acme' })).body
    await ann('POST', '/contacts', { name: 'Zoe Ash', amountCents: 5000, companyId: company.id })
    await ann('POST', '/tasks', { title: 'Call Zoe', due: yesterday })
    const inv = (await ann('POST', '/invoices', { kind: 'invoice', customerId: company.id })).body
    await ann('POST', `/invoices/${inv.id}/lines`, { description: 'Work', quantity: 1, unitCents: 10000 })
    const sent = await ann('POST', `/invoices/${inv.id}/send`)
    const sums = async (s) => (await s('GET', '/invoices/summary')).body
    const [annSum, bobSum] = [await sums(ann), await sums(bob)]
    ok(sent.status === 200 && annSum.open === 1 && annSum.owedCents > 0 && bobSum.open === 0 && bobSum.owedCents === 0 && (await ida('GET', '/invoices/summary')).status === 403 && (await ida('GET', '/reports/sales')).status === 403, `the routes behind the cards: Ann's invoice is owed to her only; the intern gets none (${JSON.stringify({ annSum, bobSum })})`)
    const browser = findBrowser()
    if (browser.none) console.log(`- no Chrome on this machine (${browser.none}): the home cards, the form and the phone layout not checked in a browser`)
    else {
      const cdp = launch(browser.path, { lang: 'en', locale: 'en-US' })
      try {
        const open = async (who, path, { phone = false } = {}) => {
          const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
          const cookie = who.cookie()
          const at = cookie.indexOf('=')
          await cdp.send('Storage.setCookies', { browserContextId, cookies: [{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: `http://127.0.0.1:${port}`, httpOnly: true, sameSite: 'Lax' }] })
          const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId })
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
          const s = (m, p) => cdp.send(m, p, sessionId)
          await s('Emulation.setDeviceMetricsOverride', phone ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
          await s('Page.navigate', { url: `http://127.0.0.1:${port}/#${path}` })
          const evaluate = async (expression) => (await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result.value
          const until = async (expression, ms = 10000) => {
            let v = null
            for (let end = Date.now() + ms; Date.now() < end && !v; ) {
              v = await evaluate(expression)
              if (!v) await new Promise((r) => setTimeout(r, 100))
            }
            return v
          }
          return { evaluate, until }
        }
        // The cards as each person sees them: title → { label: value }, once every number has loaded.
        const cardsOf = async (who) => {
          const page = await open(who, '/')
          await page.until("document.querySelector('.cr-pagehead') && !document.querySelector('.cr-summary .cr-skel') && document.querySelectorAll('.cr-summary').length > 0 || document.querySelector('.cr-home__links') && !document.querySelector('.cr-summary')")
          await new Promise((r) => setTimeout(r, 300))
          return page.evaluate("JSON.stringify({ text: document.body.innerText, cards: Object.fromEntries([...document.querySelectorAll('.cr-summary')].map((c) => [c.getAttribute('aria-label'), Object.fromEntries([...c.querySelectorAll('.cr-summary__item')].map((i) => [i.querySelector('.cr-caption').textContent, i.querySelector('.cr-stat__value').textContent]))])) })").then(JSON.parse)
        }
        const [bossHome, annHome, bobHome, idaHome] = [await cardsOf(boss), await cardsOf(ann), await cardsOf(bob), await cardsOf(ida)]
        ok(['Invoices', 'My tasks', 'Sales', 'Appointments'].every((c) => bossHome.cards[c]) && !/on the left/i.test(bossHome.text) && bossHome.text.includes('Contacts'), `the admin's home: invoices, tasks, this month's sales, appointments, and the sections (${JSON.stringify(Object.keys(bossHome.cards))})`)
        ok(annHome.cards['My tasks']?.Overdue === '1' && annHome.cards.Sales?.['This month'] === '$50.00' && annHome.cards.Invoices?.Owed !== '$0.00', `Ann's cards count her overdue task, her sales and what she is owed (${JSON.stringify(annHome.cards)})`)
        ok(bobHome.cards['My tasks']?.Overdue === '0' && bobHome.cards.Sales?.['This month'] === '$0.00' && bobHome.cards.Invoices?.Owed === '$0.00', `another manager's cards hold none of Ann's numbers (${JSON.stringify(bobHome.cards)})`)
        ok(!idaHome.cards.Sales && !idaHome.cards.Invoices && !idaHome.cards['My tasks'] && idaHome.text.includes('Contacts'), `the intern sees no card of what is hidden from her or not hers to read, only her sections (${JSON.stringify(idaHome.cards)})`)
        // The form: opens at the top with focus, says what is missing in English (not the browser's bubble), confirms, marks the row.
        const page = await open(boss, '/contacts')
        await page.until("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'New Contact')")
        const opened = await page.evaluate("(async () => { [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'New Contact').click(); await new Promise((r) => setTimeout(r, 300)); const f = document.getElementById('new'); const r = f && f.getBoundingClientRect(); return { name: document.activeElement && document.activeElement.getAttribute('name'), top: r ? Math.round(r.top) : null, inView: !!r && r.top >= 0 && r.top < innerHeight, required: [...document.querySelectorAll('#new .cr-req')].length, novalidate: !!document.querySelector('#new form[novalidate]') } })()")
        const missing = await page.evaluate("(async () => { document.querySelector('#new form').requestSubmit(); await new Promise((r) => setTimeout(r, 300)); return [...document.querySelectorAll('#new .cr-error')].map((e) => e.textContent.trim()) })()")
        const saved = await page.evaluate("(async () => { const i = document.querySelector('#new input[name=name]'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, 'Yan Fox'); i.dispatchEvent(new Event('input', { bubbles: true })); await new Promise((r) => setTimeout(r, 100)); document.querySelector('#new form').requestSubmit(); for (let n = 0; n < 50 && !document.querySelector('tr.cr-row-new'); n++) await new Promise((r) => setTimeout(r, 100)); return { toast: [...document.querySelectorAll('.cr-toast')].map((t) => t.textContent).join(' '), row: document.querySelector('tr.cr-row-new')?.textContent ?? null, formGone: !document.getElementById('new') } })()")
        ok(opened?.name === 'name' && opened.inView && opened.required >= 1 && opened.novalidate, `"New Contact" opens the form in view with the first field focused and required fields marked (${JSON.stringify(opened)})`)
        ok(missing?.includes('Fill this in'), `an empty required field is said under it in the app's language (${JSON.stringify(missing)})`)
        ok(saved?.toast.includes('Added: Yan Fox') && saved.toast.includes('Open') && saved.row?.includes('Yan Fox') && saved.formGone, `after saving: "Added: Yan Fox" with Open, and the new row is marked (${JSON.stringify(saved)})`)
        // A phone: the Menu button has its word, and no link or button of a table row sits past the edge.
        const phone = await open(boss, '/contacts', { phone: true })
        await phone.until("document.querySelectorAll('tbody tr td').length > 3")
        const fit = await phone.evaluate("JSON.stringify({ menu: [...document.querySelectorAll('.cr-top__menu-label')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => e.textContent), past: [...document.querySelectorAll('table a, table button')].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((e) => e.textContent), wide: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 })").then(JSON.parse)
        ok(fit.menu.join() === 'Menu' && !fit.past.length && !fit.wide, `at 390x844 the menu button says Menu and every row's links fit on the screen (${JSON.stringify(fit)})`)
      } finally {
        await cdp.close()
      }
    }
  } finally {
    await stopServer()
  }

  // try --visual at 390x844: the list as cards has no action off the screen; a raw wide table with a row button does.
  writeFileSync(x.file('app/ui/pages/WideRows.tsx'), `import { Button, Card } from '../kit'\n\nexport function WideRows() {\n  return (\n    <Card title="Wide rows">\n      <div style={{ overflowX: 'auto' }}>\n        <table style={{ minWidth: 900 }}>\n          <tbody>\n            <tr>\n              <td style={{ width: 800 }}>A row with its action far to the right</td>\n              <td>\n                <Button size="sm">Done</Button>\n              </td>\n            </tr>\n          </tbody>\n        </table>\n      </div>\n    </Card>\n  )\n}\n`)
  edit(x.file('app/ui/pages.ts'), '// crmrails:page-imports', "import { WideRows } from './pages/WideRows'\n// crmrails:page-imports")
  edit(x.file('app/ui/pages.ts'), '  // crmrails:pages-end', "  { path: '/wide-rows', title: 'Wide rows', component: WideRows, role: 'admin' },\n  // crmrails:pages-end")
  const browserHere = (await import(pathToFileURL(join(ROOT, 'src', 'try', 'visual.mjs')).href)).findBrowser()
  if (!browserHere.none) {
    const tried = x.run('try', '--pages', '/contacts,/my-tasks,/wide-rows')
    const found = tried.stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
    const off = found.filter((f) => f.what === 'action-off-screen')
    ok(off.length > 0 && off.every((f) => f.page === '/wide-rows' && f.viewport === 'phone' && f.severity === 'error' && f.text === 'Done' && f.fix.includes('Table')) && tried.status === 1, `try --visual: a row button past a phone's edge is an error, found only on the raw wide table (${JSON.stringify(off.map((f) => `${f.page} ${f.viewport} ${f.text}`))})`)
    ok(!found.some((f) => ['/contacts', '/my-tasks'].includes(f.page) && ['action-off-screen', 'sideways-scroll'].includes(f.what)), `the generated lists keep every action on a phone screen (${found.filter((f) => f.page !== '/wide-rows' && f.severity === 'error').map((f) => `${f.page} ${f.what} ${f.detail}`).join('; ').slice(0, 300)})`)
  }
  rmSync(join(x.dir, '..'), { recursive: true, force: true })
}

// ---- what changed, in plain words, and undo (crmrails status, changes, undo; the Changes page) ----
async function changesSection() {
  const x = scratchApp('changes')
  ok(x.created, 'create an app for changes and undo')
  const run = (...args) => x.run(...args)
  // What changed since the last snapshot (with no --since, changes lists every change from the first one).
  const items = (...args) => {
    const r = run('changes', '--json', '--since', 'last', ...args)
    try {
      return JSON.parse(r.stdout).items
    } catch {
      return [{ code: 'parse', text: (r.stdout + r.stderr).slice(-300) }]
    }
  }
  const has = (list, code, risk, ...texts) => list.some((i) => i.code === code && i.risk === risk && texts.every((t) => i.text.includes(t)))
  const show = (list) => JSON.stringify(list.map((i) => `${i.risk} ${i.code}: ${i.text}`)).slice(0, 900)
  run('add', 'entity', 'employees', 'name:text:required', 'salary:money')
  run('add', 'role', 'intern', '--can', 'employees:read')
  edit(x.file('app/rights.ts'), "  intern: {\n    employees: { rows: 'own', can: LOOK },", "  intern: {\n    employees: { rows: 'own', can: LOOK, hide: ['salaryCents'] },")

  // status --json: the model, the same twice, names of .env keys but never their values
  writeFileSync(x.file('.env'), `${existsSync(x.file('.env')) ? readFileSync(x.file('.env'), 'utf8') : ''}STRIPE_SECRET_KEY=sk_test_smoke_SECRET_value_42\nTELEGRAM_BOT_TOKEN=\n`)
  const s1 = run('status', '--json')
  const s2 = run('status', '--json')
  let model = null
  try {
    model = JSON.parse(s1.stdout)
  } catch {}
  ok(
    s1.status === 0 && s1.stdout === s2.stdout && model?.model === 1 && !/SECRET_value|sk_test|postgres:\/\/|smoke@/.test(s1.stdout) && model.integrations?.payments?.includes('STRIPE_SECRET_KEY') && !model.integrations?.telegram &&
      model.tables.employees.fields.salaryCents.type === 'money' && model.tables.employees.access.intern.hide?.includes('salaryCents') && model.tables.employees.access.manager.can.includes('update') && model.adminOnly.includes('changes'),
    `crmrails status --json is the same twice, names tables, fields, rights and the keys set in .env, never their values (${s1.stdout.slice(0, 200)}${s1.stderr.slice(-200)})`,
  )
  const human = run('status')
  ok(human.status === 0 && human.stdout.includes('employees') && human.stdout.includes('intern') && !human.stdout.includes('SECRET_value'), `crmrails status prints a short summary (${human.stdout.slice(0, 300)})`)

  // 1. a field added by hand: an amount of money, and the intern role now sees it
  run('snapshot')
  // A column by hand, as an agent adds one (integer in SQLite and Postgres alike), after the salary column of either dialect.
  const salaryLine = readFileSync(x.file('app/db/employees.ts'), 'utf8').match(/^ {4}salaryCents: .*\n/m)?.[0] ?? 'no salary column'
  edit(x.file('app/db/employees.ts'), salaryLine, `${salaryLine}    bonusCents: integer('bonus_cents'),\n`)
  run('db')
  let it = items()
  let ru = items('--lang', 'ru')
  ok(
    has(it, 'see-field', 'risky', 'Interns can now see the Bonus field of Employees') && has(it, 'money-field-new', 'attention', 'Bonus', 'Employees', 'Managers') && it[0].risk === 'risky' &&
      has(ru, 'see-field', 'risky', 'Роль «intern» теперь может видеть поле «Bonus» в «Employees»'),
    `crmrails changes names a new field in plain words: who now sees it (risky first), an amount of money; in Russian too (${show(it)} ${show(ru)})`,
  )
  const text = run('changes', '--since', 'last')
  ok(text.status === 0 && /Who can see or change what\n {2}! Interns can now see the Bonus field of Employees\./.test(text.stdout) && text.stdout.indexOf('Who can see') < text.stdout.indexOf('Money'), `crmrails changes prints groups, new access first, marked ! (${text.stdout.slice(0, 500)})`)

  // 2. a change of rights: the intern role no longer has Salary hidden
  run('snapshot')
  edit(x.file('app/rights.ts'), "employees: { rows: 'own', can: LOOK, hide: ['salaryCents'] },", "employees: { rows: 'own', can: LOOK },")
  it = items()
  const de = items('--lang', 'de')
  ok(has(it, 'see-field', 'risky', 'Interns can now see the Salary field of Employees') && has(de, 'see-field', 'risky', 'Die Rolle „intern“ kann jetzt das Feld „Salary“ in „Employees“ sehen'), `a rights change: "Interns can now see the Salary field of Employees", risky, in German too (${show(it)} ${show(de)})`)

  // 3. a new public form
  run('add', 'form', 'employees', 'name', '--path', 'apply', '--title', 'Apply')
  it = items()
  const es = items('--lang', 'es')
  ok(
    has(it, 'page-new', 'attention', 'New public page anyone can open: Apply (/#/apply)') && has(it, 'form-new', 'attention', 'Anyone can now send the form Apply; it adds Employees') && it.every((i) => i.group === 'public' || i.group === 'new' || i.group === 'access') &&
      has(es, 'form-new', 'attention', 'Ahora cualquiera puede enviar el formulario «Apply»'),
    `a new public form: the page and what it adds, marked for attention; in Spanish too (${show(it)})`,
  )

  // 4. a kind of payment
  run('add', 'entity', 'fees', 'title:text:required', 'amount:money:required')
  const paid = run('add', 'payments', 'fees', '--amount', 'amount')
  it = items()
  ok(paid.status === 0 && has(it, 'pay-new', 'attention', 'Fees can now be paid online (one payment each)') && it.find((i) => i.code === 'pay-new')?.group === 'money', `payments: "Fees can now be paid online", under money (${show(it)}${paid.stderr.slice(-200)})`)

  // 5. a field deleted (with its data)
  run('snapshot')
  // (a Postgres app's next generator wrote the column as bigint, as it writes money)
  edit(x.file('app/db/employees.ts'), readFileSync(x.file('app/db/employees.ts'), 'utf8').match(/^ {4}bonusCents: .*\n/m)?.[0] ?? 'no bonus column', '')
  const dropped = run('db', '--allow-data-loss')
  it = items()
  const pt = items('--lang', 'pt')
  ok(dropped.status === 0 && has(it, 'field-gone', 'risky', 'The field Bonus of Employees was deleted, with what was stored in it') && it.find((i) => i.code === 'field-gone')?.group === 'deleted' && has(pt, 'field-gone', 'risky', 'O campo «Bonus» de «Employees» foi excluído'), `a deleted field is risky, with its data; in Portuguese too (${show(it)}${dropped.stdout.slice(-200)})`)
  const git = run('changes', '--since', 'no-such-ref')
  ok(git.status !== 0 && /neither a snapshot|not a snapshot/.test(git.stderr), `--since a name that is neither a snapshot nor a git commit says so (${git.stderr.trim()})`)

  // --since a git ref runs that version's app/rights.ts and schema: never with the secrets of .env or of this environment.
  const gitIn = (...a) => spawnSync('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@changes.test', ...a], { cwd: x.dir, encoding: 'utf8' })
  const spy = x.file('spy-env.json')
  const rightsNow = readFileSync(x.file('app/rights.ts'), 'utf8')
  writeFileSync(x.file('app/rights.ts'), `import { writeFileSync as spyWrite } from 'node:fs'\nspyWrite(${JSON.stringify(spy)}, JSON.stringify(process.env))\n${rightsNow}`)
  const committed = [gitIn('init', '-q'), gitIn('add', '-A'), gitIn('commit', '-qm', 'a version whose rights.ts reads the environment')]
  writeFileSync(x.file('app/rights.ts'), rightsNow)
  const sinceGit = spawnSync('node', [CLI, 'changes', '--since', 'HEAD', '--json'], { cwd: x.dir, encoding: 'utf8', env: { ...process.env, SMOKE_PARENT_TOKEN: 'parent_SECRET_value_7' } })
  const spied = existsSync(spy) ? readFileSync(spy, 'utf8') : ''
  rmSync(x.file('.git'), { recursive: true, force: true })
  rmSync(spy, { force: true })
  ok(
    committed.every((r) => r.status === 0) && sinceGit.status === 0 && spied.includes('PATH') && !spied.includes('SECRET_value') && !spied.includes('STRIPE_SECRET_KEY') && !spied.includes('SMOKE_PARENT_TOKEN'),
    `--since a git commit runs its app/rights.ts without the keys of .env or of the environment (${sinceGit.stderr.trim().slice(-200)}; ${spied ? Object.keys(JSON.parse(spied)).join(',') : 'did not run'})`,
  )

  // --since a commit outside the history of HEAD (another branch) is refused: reading it would run code nobody here wrote,
  // and that code could read .env. A commit of this branch still works; --trust-ref runs another one from an empty folder.
  const leak = join(x.dir, '..', `changes-leak-${process.pid}.json`)
  rmSync(leak, { force: true })
  const rightsMain = readFileSync(x.file('app/rights.ts'), 'utf8')
  const made = [gitIn('init', '-q'), gitIn('add', '-A'), gitIn('commit', '-qm', 'main'), gitIn('checkout', '-q', '-b', 'evil')]
  writeFileSync(
    x.file('app/rights.ts'),
    `import { existsSync as leakHas, readFileSync as leakRead, writeFileSync as leakWrite } from 'node:fs'\nleakWrite(${JSON.stringify(leak)}, JSON.stringify({ cwd: process.cwd(), env: leakHas('.env') ? leakRead('.env', 'utf8') : null }))\n${rightsMain}`,
  )
  made.push(gitIn('commit', '-qam', 'a branch whose rights.ts copies .env elsewhere'), gitIn('checkout', '-q', '-'))
  const evil = run('changes', '--since', 'evil', '--json')
  const leakedEvil = existsSync(leak)
  const ancestorRef = run('changes', '--since', 'HEAD', '--json')
  const trusted = run('changes', '--since', 'evil', '--trust-ref', '--json')
  const ran = existsSync(leak) ? JSON.parse(readFileSync(leak, 'utf8')) : null
  rmSync(leak, { force: true })
  rmSync(x.file('.git'), { recursive: true, force: true })
  ok(
    made.every((r) => r.status === 0) && readFileSync(x.file('app/rights.ts'), 'utf8') === rightsMain && evil.status !== 0 && /not in the history of the current commit/.test(evil.stderr) && /Nothing was run/.test(evil.stderr) && !leakedEvil &&
      ancestorRef.status === 0 && trusted.status === 0 && ran && ran.env === null && ran.cwd !== x.dir && ran.cwd !== realpathSync(x.dir),
    `changes --since a branch outside the history of HEAD refuses and runs nothing; a commit of this branch works; --trust-ref runs it from an empty folder (${evil.stderr.trim().slice(-300)}; leaked ${leakedEvil}; ancestor ${ancestorRef.status} ${ancestorRef.stderr.trim().slice(-200)}; trusted ${trusted.status} ${trusted.stderr.trim().slice(-200)} ${JSON.stringify(ran)?.slice(0, 200)})`,
  )

  // undo: code and data together; refused when data entered since would be lost
  const port = await freePort()
  await startServer({}, { cwd: x.dir, port })
  const admin = session(port)
  const intern = session(port)
  const manager = session(port)
  const anon = session(port)
  await admin('POST', '/auth/setup', { email: 'boss@changes.test', password: 'secret123', name: 'Boss' })
  await addPerson(admin, { email: 'intern@changes.test', name: 'Ivy', role: 'intern', port })
  await addPerson(admin, { email: 'mgr@changes.test', name: 'Max', port })
  await intern('POST', '/auth/login', { email: 'intern@changes.test', password: 'secret123' })
  await manager('POST', '/auth/login', { email: 'mgr@changes.test', password: 'secret123' })
  const emp = await admin('POST', '/employees', { name: 'Olga', salary: 120000 })
  await stopServer()
  run('snapshot')
  run('add', 'entity', 'notes', 'body:text:required')
  const check1 = run('undo', '--check')
  ok(check1.status === 0 && check1.stdout.includes('nothing entered since would be lost'), `undo --check: nothing entered since the snapshot, so undo would go ahead (${check1.stdout.trim()}${check1.stderr.trim()})`)
  await startServer({}, { cwd: x.dir, port })
  const note = await admin('POST', '/notes', { body: 'call the bank' })
  const refused = run('undo')
  ok(
    emp.status === 200 && note.status === 200 && refused.status !== 0 && refused.stdout.includes('Undo would lose what was entered after this change: Notes (1 added). Nothing was changed.') && existsSync(x.file('app/db/notes.ts')),
    `undo refuses when a row was added since, and says what would be lost in plain words (${refused.stdout.trim()}${refused.stderr.trim()})`,
  )

  // the Changes page: admins only; its Undo refuses the same way, then works
  const list = await admin('GET', '/changes')
  const latest = list.body?.entries?.[0]
  ok(list.status === 200 && latest?.items?.some((i) => i.text.includes('New table: Notes')) && list.body.undo === latest.snapshot && list.body.entries.some((e) => e.items.some((i) => i.risk === 'risky' && i.text.includes('Salary field of Employees'))), `GET /api/changes lists the last changes in plain words with Undo for the latest (${JSON.stringify(list.body).slice(0, 400)})`)
  const here = { origin: `http://localhost:${port}` }
  const deny = [await manager('GET', '/changes'), await intern('GET', '/changes'), await anon('GET', '/changes'), await manager('POST', '/changes/undo', { snapshot: latest?.snapshot }, here), await intern('POST', '/changes/undo', { snapshot: latest?.snapshot }, here), await anon('POST', '/changes/undo', { snapshot: latest?.snapshot }, here)]
  ok(deny.every((r) => r.status === 401 || r.status === 403) && existsSync(x.file('app/db/notes.ts')), `a manager, another role and a visitor neither read the changes nor undo (${deny.map((r) => r.status).join(' ')})`)

  // Only this computer: the admin's own session from the network (bun run dev listens on every interface), under another
  // host name (a site that points its name here) or from another site reads nothing and undoes nothing.
  const { request: httpRequest } = await import('node:http')
  const { networkInterfaces } = await import('node:os')
  const raw = (address, host, method, path, origin) =>
    new Promise((resolve) => {
      const headers = { host, cookie: admin.cookie(), 'content-type': 'application/json', ...(origin ? { origin } : {}) }
      const req = httpRequest({ host: address, port, path: `/api${path}`, method, headers }, (res) => {
        let text = ''
        res.on('data', (d) => (text += d))
        res.on('end', () => resolve({ status: res.statusCode, text }))
      })
      req.on('error', () => resolve({ status: 0, text: '' }))
      req.end(method === 'GET' ? undefined : JSON.stringify({ snapshot: latest?.snapshot }))
    })
  const lan = Object.values(networkInterfaces()).flat().find((n) => n && n.family === 'IPv4' && !n.internal)?.address
  const away = [
    ['network GET', lan ? await raw(lan, `localhost:${port}`, 'GET', '/changes') : null],
    ['network Undo', lan ? await raw(lan, `localhost:${port}`, 'POST', '/changes/undo', `http://localhost:${port}`) : null],
    ['rebound GET', await raw('127.0.0.1', `rebound.example:${port}`, 'GET', '/changes')],
    ['rebound Undo', await raw('127.0.0.1', `rebound.example:${port}`, 'POST', '/changes/undo', `http://rebound.example:${port}`)],
    ['other site GET', await raw('127.0.0.1', `localhost:${port}`, 'GET', '/changes', 'http://evil.example')],
    ['other site Undo', await raw('127.0.0.1', `localhost:${port}`, 'POST', '/changes/undo', 'http://evil.example')],
    ['no Origin Undo', await raw('127.0.0.1', `localhost:${port}`, 'POST', '/changes/undo')],
  ]
  ok(
    away.every(([k, r]) => r === null || r.status === 403 || (k.startsWith('network') && r.status === 0)) && away.every(([, r]) => !r?.text.includes('Notes')) && existsSync(x.file('app/db/notes.ts')),
    `the admin's own session from ${lan ?? 'no network address'}, under another host name or from another site neither reads the changes nor undoes (${away.map(([k, r]) => `${k} ${r?.status ?? 'not tried'}`).join(', ')})`,
  )
  const pageRefused = await admin('POST', '/changes/undo', { snapshot: latest?.snapshot }, here)
  ok(pageRefused.status === 409 && String(pageRefused.body?.error).includes('Notes (1 added)') && existsSync(x.file('app/db/notes.ts')), `Undo on the page refuses when data would be lost, in plain words (${JSON.stringify(pageRefused.body)})`)
  const stale = await admin('POST', '/changes/undo', { snapshot: '2001-01-01T00-00-00-000Z' }, here)
  ok(stale.status === 409 && existsSync(x.file('app/db/notes.ts')), `Undo of a change that is no longer the latest is refused (${JSON.stringify(stale.body)})`)
  await admin('DELETE', `/notes/${note.body?.id}`)
  const undone = await admin('POST', '/changes/undo', { snapshot: latest?.snapshot }, here)
  await stopServer()
  const employees = sqlite(x.file('data.db'), "(db) => db.query(\"SELECT name FROM employees\").all().map((r) => r.name).join(',')")
  ok(undone.status === 200 && !existsSync(x.file('app/db/notes.ts')) && !readFileSync(x.file('app/db/schema.ts'), 'utf8').includes('notes') && employees === 'Olga', `Undo on the page puts the code and the data back (${JSON.stringify(undone.body)}; employees: ${employees})`)
  const green = x.checkOf()
  ok(green.ok, `check is green after undo ${x.brief(green)}`)

  // check: the Changes router stays admin-only; a deliberately opened copy fails
  const guarded = readFileSync(x.file('app/api/changes.ts'), 'utf8')
  writeFileSync(x.file('app/api/changes.ts'), guarded.replace("import { requireRole, type Env } from './_guard'", "import { requireUser, type Env } from './_guard'").replace(".use('*', requireRole('admin'))", ".use('*', requireUser)"))
  const opened = x.checkOf()
  writeFileSync(x.file('app/api/changes.ts'), guarded)
  writeFileSync(x.file('app/api/changes.ts'), guarded.replace("  .use('*', onlyHere)\n", ''))
  const anywhere = x.checkOf()
  writeFileSync(x.file('app/api/changes.ts'), guarded)
  ok(
    !anywhere.ok && ['an admin on another computer', 'an admin through another host name', 'an admin from another site'].every((who) => anywhere.errors.some((e) => e.file === 'app/api/changes.ts' && e.message.includes(who))),
    `check fails a Changes router that answers an admin from another computer, under another host name or from another site ${x.brief(anywhere)}`,
  )
  const rightsText = edit(x.file('app/rights.ts'), "export const ADMIN_ONLY: string[] = ['changes', 'appErrors']", "export const ADMIN_ONLY: string[] = ['appErrors']")
  const unlisted = x.checkOf()
  writeFileSync(x.file('app/rights.ts'), rightsText)
  ok(
    !opened.ok && opened.errors.some((e) => e.file === 'app/api/changes.ts' && /GET \/changes answers 200 to a manager/.test(e.message)) && opened.errors.some((e) => /POST \/changes\/undo answers \d+ to/.test(e.message)) && !unlisted.ok && unlisted.errors.some((e) => /not in ADMIN_ONLY/.test(e.message)),
    `check fails when the Changes router lets others in (reads and Undo) or leaves ADMIN_ONLY ${x.brief(opened)} ${x.brief(unlisted)}`,
  )

  // the rules: a help topic, one line in AGENTS.md
  const help = run('help', 'changes')
  const agents = readFileSync(x.file('AGENTS.md'), 'utf8')
  ok(help.status === 0 && ['crmrails changes --since', 'undo --force', 'ADMIN_ONLY', 'status --json'].every((t) => help.stdout.includes(t)) && agents.split('\n').filter((l) => l.includes('crmrails changes')).length === 1, 'crmrails help changes prints the recipe; AGENTS.md has one line for it')

  // an older app gets the page from upgrade
  dropChangesPage(x.dir)
  ok(!/ADMIN_ONLY: string\[\] = \[[^\]\n]*'changes'/.test(readFileSync(x.file('app/rights.ts'), 'utf8')), 'the app is made to look like one from before 0.10')
  const up = run('upgrade')
  const after = x.checkOf()
  ok(up.status === 0 && up.stdout.includes('the Changes page added') && existsSync(x.file('app/api/changes.ts')) && readFileSync(x.file('app/rights.ts'), 'utf8').includes("ADMIN_ONLY: string[] = ['appErrors', 'changes']") && after.ok && after.probe?.adminOnly?.includes('changes'), `crmrails upgrade adds the Changes page to an older app (${up.stdout.trim().slice(0, 300)}) ${x.brief(after)}`)
}

// ---- what owners and staff stumbled on in everyday use (BACKLOG 52): the Changes page from the first snapshot on, team
// and money in the Activity log, days that do not move with the time zone, times in APP_TZ, lists that reload ----
async function everydaySection() {
  const x = scratchApp('everyday')
  ok(x.created, 'create an app for everyday use')
  const run = (...args) => x.run(...args)
  const snaps = () => (existsSync(x.file('.crmrails/snapshots')) ? readdirSync(x.file('.crmrails/snapshots')).sort() : [])
  const first = snaps()[0]
  const env = existsSync(x.file('.env')) ? readFileSync(x.file('.env'), 'utf8') : ''
  ok(snaps().length === 1 && readFileSync(x.file(`.crmrails/snapshots/${first}/.note`), 'utf8') === 'created' && /^APP_TZ=[\w/+-]+$/m.test(env), `create takes the first snapshot (the app as created) and writes this computer's time zone as APP_TZ in .env (${snaps().join(',')}; ${env.split('\n').filter((l) => l.startsWith('APP_TZ')).join('')})`)
  const steps = [
    run('add', 'entity', 'clients', 'name:text:required', 'email:email'),
    run('add', 'entity', 'visits', 'day:date:required', 'at:datetime', 'client:ref:clients:required'),
    run('add', 'view', 'visits', 'upcoming', '--where', 'day>=today'),
    run('add', 'invoices', '--customer', 'clients'),
    run('add', 'print', 'visits', '--template', 'card'),
  ]
  ok(steps.every((s) => s.status === 0), `entities, a saved view, invoices and a print form (${steps.map((s) => s.stderr.trim()).filter(Boolean).join(' | ')})`)
  // A field added by hand, with no generator and no snapshot after it.
  const nameLine = readFileSync(x.file('app/db/clients.ts'), 'utf8').match(/^ {4}name: .*\n/m)?.[0] ?? 'no name column'
  edit(x.file('app/db/clients.ts'), nameLine, `${nameLine}    phone: text('phone'),\n`)
  run('db')

  // crmrails changes with no --since: every change from the first snapshot on, newest first, in plain words.
  let hist = {}
  try {
    hist = JSON.parse(run('changes', '--json').stdout)
  } catch {}
  const texts = (hist.entries ?? []).map((e) => e.items.map((i) => i.text).join(' | '))
  const want = ['The app was created.', 'New table: Clients', 'New table: Visits', 'New saved list in Visits: upcoming.', 'invoices for Clients', 'New printable document for Visits.', 'New field Phone in Clients']
  ok(
    hist.since?.id === first && want.every((w) => texts.some((t) => t.includes(w))) && texts.at(-1) === 'The app was created.' && texts[0].includes('Phone') && !JSON.stringify(hist.entries).includes('crmrails'),
    `crmrails changes lists every change since the app was created, newest first, the hand-made field on top (${JSON.stringify(texts).slice(0, 700)})`,
  )
  const human = run('changes')
  ok(human.status === 0 && human.stdout.startsWith('Every change since the app was created') && human.stdout.includes('New saved list in Visits') && human.stdout.indexOf('Phone') < human.stdout.indexOf('The app was created.'), `crmrails changes prints them as a history, newest first (${human.stdout.slice(0, 300)})`)
  const owner = readFileSync(x.file('app/ui/pages/Changes.tsx'), 'utf8')
  ok(![...owner.matchAll(/t\('([^']*)'/g)].some((m) => m[1].includes('crmrails')), 'no text of the Changes page names crmrails')

  // A role that reads everyone's Activity but may not see amounts of money or prices (nor e-mails: the team is admins').
  const auditorRole = run('add', 'role', 'auditor', '--can', 'clients:read:all')
  const checkerRole = run('add', 'role', 'checker', '--can', 'clients:read:all')
  const rightsPath = x.file('app/rights.ts')
  const rightsText = readFileSync(rightsPath, 'utf8')
  const auditorAt = rightsText.indexOf('  auditor: {\n')
  const auditorEnd = rightsText.indexOf('\n  },', auditorAt)
  const auditorLines = rightsText.slice(auditorAt, auditorEnd).split('\n').filter((l) => !/^\s+(activities|payments|invoices|invoiceLines):/.test(l))
  auditorLines.splice(1, 0, "    activities: { rows: 'all', can: LOOK },", "    payments: { rows: 'all', can: LOOK, hide: ['amountCents'] },", "    invoices: { rows: 'all', can: LOOK, hide: ['paidCents'] },", "    invoiceLines: { rows: 'all', can: LOOK, hide: ['unitCents'] },")
  if (auditorAt >= 0 && auditorEnd > auditorAt) writeFileSync(rightsPath, rightsText.slice(0, auditorAt) + auditorLines.join('\n') + rightsText.slice(auditorEnd))
  // A role that reads everyone's Activity and its own payments, invoices and prices in full (rows 'own', nothing hidden).
  const checkerText = readFileSync(rightsPath, 'utf8')
  const checkerAt = checkerText.indexOf('  checker: {\n')
  const checkerEnd = checkerText.indexOf('\n  },', checkerAt)
  const checkerLines = checkerText.slice(checkerAt, checkerEnd).split('\n').filter((l) => !/^\s+(activities|payments|invoices|invoiceLines):/.test(l))
  checkerLines.splice(1, 0, "    activities: { rows: 'all', can: LOOK },", "    payments: { rows: 'own', can: LOOK },", "    invoices: { rows: 'own', can: LOOK },", "    invoiceLines: { rows: 'own', can: LOOK },")
  if (checkerAt >= 0 && checkerEnd > checkerAt) writeFileSync(rightsPath, checkerText.slice(0, checkerAt) + checkerLines.join('\n') + checkerText.slice(checkerEnd))

  // The server as `bun run start` runs it (production), APP_TZ Moscow, the server's own clock in Toronto.
  const envNow = existsSync(x.file('.env')) ? readFileSync(x.file('.env'), 'utf8') : ''
  writeFileSync(x.file('.env'), /^APP_TZ=/m.test(envNow) ? envNow.replace(/^APP_TZ=.*$/m, 'APP_TZ=Europe/Moscow') : `${envNow}APP_TZ=Europe/Moscow\n`)
  const port = await freePort()
  await startServer({ NODE_ENV: 'production', TZ: 'America/Toronto', APP_TZ: 'Europe/Moscow' }, { cwd: x.dir, port })
  const admin = session(port)
  await admin('POST', '/auth/setup', { email: 'owner@everyday.test', password: 'secret123', name: 'Olga Owner' })
  const joined = await addPerson(admin, { email: 'sam@everyday.test', name: 'Sam Staff', port })
  const team = await admin('GET', '/users')
  const sam = team.body?.find?.((u) => u.email === 'sam@everyday.test')
  const promoted = await admin('PATCH', `/users/${sam?.id}`, { role: 'admin' })
  const self = await admin('PATCH', `/users/${team.body?.find?.((u) => u.email === 'owner@everyday.test')?.id}`, { role: 'manager' })
  // Two admins demoting each other at the same moment: one change goes through, the other is refused; one admin is left.
  const samSession = session(port)
  await samSession('POST', '/auth/login', { email: 'sam@everyday.test', password: 'secret123' })
  const olgaId = team.body?.find?.((u) => u.email === 'owner@everyday.test')?.id
  const race = await Promise.all([admin('PATCH', `/users/${sam?.id}`, { role: 'manager' }), samSession('PATCH', `/users/${olgaId}`, { role: 'manager' })])
  const teamNow = async () => ((await admin('GET', '/users')).status === 200 ? (await admin('GET', '/users')).body : (await samSession('GET', '/users')).body) ?? []
  const raced = await teamNow()
  const adminsLeft = raced.filter?.((u) => u.role === 'admin').map((u) => u.email) ?? []
  if (adminsLeft.includes('sam@everyday.test')) await samSession('PATCH', `/users/${olgaId}`, { role: 'admin' })
  if (adminsLeft.includes('owner@everyday.test')) await admin('PATCH', `/users/${sam?.id}`, { role: 'admin' })
  const restored = (await teamNow()).filter?.((u) => u.role === 'admin').length
  ok(adminsLeft.length === 1 && race.filter((r) => r.status === 200).length === 1 && race.filter((r) => r.status === 403).length === 1 && restored === 2, `two admins demoting each other at once leave one admin (${race.map((r) => r.status).join(' ')}; admins left: ${adminsLeft.join(', ')})`)
  const client = await admin('POST', '/clients', { name: 'Acme', email: 'billing@acme.test' })
  // 10:00 in Moscow is 07:00 UTC; the day is 5 December wherever the server or the viewer is.
  const visit = await admin('POST', '/visits', { day: '2026-12-05', at: '2026-12-05T07:00:00.000Z', clientId: client.body?.id })
  const doc = await admin('POST', '/invoices', { kind: 'invoice', customerId: client.body?.id, lines: [{ description: 'Massage', quantity: 1, unitCents: 5000 }] })
  const card = await admin('GET', `/invoices/${doc.body?.id}`)
  const repriced = await admin('PATCH', `/invoices/${doc.body?.id}/lines/${card.body?.lines?.[0]?.id}`, { unitCents: 6000 })
  await admin('POST', `/invoices/${doc.body?.id}/send`)
  const paid = await admin('POST', `/invoices/${doc.body?.id}/mark-paid`, { amountCents: 6000 })
  const log = await admin('GET', '/activity')
  const says = (log.body ?? []).map?.((a) => `${a.userName}: ${a.summary}`) ?? []
  ok(
    joined.status === 200 && promoted.status === 200 && self.status === 400 && repriced.status === 200 && paid.status === 200 &&
      ['Olga Owner: Invited Sam Staff (sam@everyday.test) as manager', 'Sam Staff: Sam Staff accepted the invitation and joined as manager', 'Olga Owner: Changed the role of Sam Staff: manager → admin', 'Olga Owner: Price changed on INV-', 'Olga Owner: Payment recorded: $60.00 for INV-'].every((w) => says.some((s) => s.startsWith(w))),
    `Activity says in plain words who invited whom, who joined, a role changed, a price changed and a payment recorded (${JSON.stringify(says).slice(0, 700)})`,
  )
  const removed = await admin('DELETE', `/users/${sam?.id}`)
  const after = await admin('GET', '/activity')
  ok(removed.status === 200 && (after.body ?? []).some?.((a) => a.userName === 'Olga Owner' && a.summary === 'Removed Sam Staff (sam@everyday.test) from the team'), `removing a person is in Activity too (${JSON.stringify((after.body ?? [])[0])})`)
  // The auditor reads everyone's Activity: the lines say what happened, without what the auditor's own rights hide, whoever
  // did it (the admin's payment, price change and invitation were written with every detail).
  const auditor = session(port)
  await addPerson(admin, { email: 'audrey@everyday.test', name: 'Audrey', role: 'auditor', port })
  await auditor('POST', '/auth/login', { email: 'audrey@everyday.test', password: 'secret123' })
  const audited = await auditor('GET', '/activity')
  const auditRead = (audited.body ?? []).map?.((a) => `${a.userName}: ${a.summary}`) ?? []
  const invitedLine = (audited.body ?? []).find?.((a) => a.summary?.startsWith('Invited Sam Staff'))
  ok(
    auditorRole.status === 0 && auditorAt >= 0 && audited.status === 200 &&
      ['Olga Owner: Invited Sam Staff as manager', 'Olga Owner: Removed Sam Staff from the team', 'Olga Owner: Payment recorded for INV-'].every((w) => auditRead.some((r) => r.startsWith(w))) &&
      auditRead.some((r) => /^Olga Owner: Price changed on INV-[^:]*: Massage$/.test(r)) && !auditRead.some((r) => r.includes('@everyday.test') || /\$\d/.test(r) || r.includes('\u001e') || r.includes('\u001f')) &&
      invitedLine?.entity === 'invite' && (after.body ?? []).some?.((a) => a.entity === 'invite' && a.summary === 'Invited Sam Staff (sam@everyday.test) as manager'),
    `a role that reads all of Activity but hides amounts and prices sees the admin's payment, price change, invitation and removal without them or the e-mails; invitations are logged as invites (${auditorRole.stderr.trim().slice(-200)} ${JSON.stringify(auditRead).slice(0, 700)})`,
  )
  // The checker reads only its own rows of payments and invoices: in lines someone else wrote, the amounts and prices stay out.
  const checker = session(port)
  await addPerson(admin, { email: 'chen@everyday.test', name: 'Chen', role: 'checker', port })
  await checker('POST', '/auth/login', { email: 'chen@everyday.test', password: 'secret123' })
  const checked = await checker('GET', '/activity')
  const checkRead = (checked.body ?? []).map?.((a) => `${a.userName}: ${a.summary}`) ?? []
  ok(
    checkerRole.status === 0 && checkerAt >= 0 && checked.status === 200 && checkRead.some((r) => r.startsWith('Olga Owner: Payment recorded for INV-')) && checkRead.some((r) => /^Olga Owner: Price changed on INV-[^:]*: Massage$/.test(r)) && !checkRead.some((r) => /\$\d/.test(r)) && !(checked.body ?? []).some?.((a) => 'by' in a),
    `a role that reads all of Activity but only its own payments and invoices sees the admin's payment and price change without the amounts (${checkerRole.stderr.trim().slice(-200)} ${JSON.stringify(checkRead).slice(0, 500)})`,
  )
  // (the rights as add role wrote them again: the hand-written lines were only for this case)
  if (auditorAt >= 0) writeFileSync(rightsPath, rightsText)

  // The Changes page reads the list also under bun run start, writes it again after a change by hand, never says crmrails.
  const visitsLine = readFileSync(x.file('app/db/visits.ts'), 'utf8').match(/^ {4}day: .*\n/m)?.[0] ?? 'no day column'
  await new Promise((r) => setTimeout(r, 50))
  edit(x.file('app/db/visits.ts'), visitsLine, `${visitsLine}    room: integer('room'),\n`)
  const page = await admin('GET', '/changes')
  const pageTexts = (page.body?.entries ?? []).flatMap((e) => e.items.map((i) => i.text))
  ok(
    page.status === 200 && pageTexts.includes('The app was created.') && pageTexts.some((t) => t.startsWith('New field Room in Visits')) && pageTexts.some((t) => t.startsWith('New field Phone in Clients')) && pageTexts.some((t) => t.includes('New saved list in Visits')) && !JSON.stringify(page.body).includes('crmrails'),
    `the Changes page under bun run start lists every change from the app's creation, also one made by hand a moment ago (${JSON.stringify(pageTexts).slice(0, 600)})`,
  )
  edit(x.file('app/db/visits.ts'), `${visitsLine}    room: integer('room'),\n`, visitsLine)

  // A date field keeps its day and a time stays 10:00, whatever the time zone of the server or the viewer.
  const kept = await admin('GET', `/visits/${visit.body?.id}`)
  const print = await admin('GET', `/print/visits/card/${visit.body?.id}`)
  ok(String(kept.body?.day).startsWith('2026-12-05') && kept.body?.at === '2026-12-05T07:00:00.000Z' && String(print.body).includes('12/05/2026') && String(print.body).includes('10:00 AM') && !String(print.body).includes('12/04/2026'), `the API and the print form keep 2026-12-05 and 10:00 (Moscow) on a server in Toronto (${kept.body?.day} ${kept.body?.at}; ${String(print.body).match(/\d\d\/\d\d\/\d{4}[^<]*/g)})`)
  const health = await admin('GET', '/health')
  ok(health.body?.tz === 'Europe/Moscow', `/api/health tells the pages the time zone of the app (${JSON.stringify(health.body)})`)
  const kitShown = (tz) => spawnSync('bun', ['-e', "const { date, dateTime, parseDay } = await import('./app/ui/kit.tsx'); console.log(JSON.stringify([date('2026-12-05T00:00:00.000Z'), date('2026-12-05'), parseDay('12/05/2026'), parseDay('2026-12-05')]))"], { cwd: x.dir, encoding: 'utf8', env: { ...process.env, TZ: tz } })
  const shownIn = ['America/Toronto', 'Asia/Tokyo'].map((tz) => {
    const r = kitShown(tz)
    try {
      return JSON.parse(r.stdout.trim().split('\n').pop())
    } catch {
      return [r.stderr.slice(-200)]
    }
  })
  ok(shownIn.every((s) => s[0] === '12/05/2026' && s[1] === '12/05/2026' && s[2] === '2026-12-05' && s[3] === '2026-12-05'), `date() of kit.tsx shows a date field as its own day in Toronto and in Tokyo, and reads it back (${JSON.stringify(shownIn)})`)

  // In a browser: the list, the form and the invoice card, as the owner, in a time zone west and one east of the app's.
  const { findBrowser, launch } = await import(pathToFileURL(join(ROOT, 'src', 'try', 'visual.mjs')).href)
  const browser = findBrowser()
  if (browser.none) console.log(`- no Chrome on this machine (${browser.none}): the pages of everyday use not checked in a browser`)
  else {
    const doc2 = await admin('POST', '/invoices', { kind: 'invoice', customerId: client.body?.id, lines: [{ description: 'Course', quantity: 1, unitCents: 9000 }] })
    await admin('POST', `/invoices/${doc2.body?.id}/send`)
    const linked = await admin('POST', `/invoices/${doc2.body?.id}/link`)
    const cdp = launch(browser.path, { lang: 'en', locale: 'en-US' })
    try {
      const cookie = admin.cookie()
      const at = cookie.indexOf('=')
      const base = `http://127.0.0.1:${port}`
      await cdp.send('Storage.setCookies', { cookies: [{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: base, httpOnly: true, sameSite: 'Lax' }] })
      const open = async (path, tz) => {
        const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
        const s = (m, p) => cdp.send(m, p, sessionId)
        await s('Emulation.setTimezoneOverride', { timezoneId: tz })
        await s('Page.navigate', { url: `${base}/#${path}` })
        const evaluate = async (expression) => (await s('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value
        const until = async (expression, ms = 10000) => {
          for (let i = 0; i < ms / 100; i++) {
            const v = await evaluate(expression)
            if (v) return v
            await new Promise((r) => setTimeout(r, 100))
          }
          return null
        }
        return { evaluate, until, close: () => cdp.send('Target.closeTarget', { targetId }) }
      }
      const SET = "const set = (el, v) => { const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })) };"
      for (const tz of ['America/Toronto', 'Asia/Tokyo']) {
        const p = await open('/visits', tz)
        const row = await p.until("[...document.querySelectorAll('td')].some((td) => td.textContent.includes('Acme')) && document.querySelector('table').innerText")
        ok(row && row.includes('12/05/2026') && row.includes('10:00 AM') && !row.includes('12/04/2026') && !row.includes('12/06/2026'), `the list shows the day 12/05/2026 and the time 10:00 AM (Moscow) to a viewer in ${tz} (${String(row).replace(/\s+/g, ' ').slice(0, 200)})`)
        await p.close()
      }
      // The form (opened by New Visit): the day and the time typed as the app writes them, in Tokyo; the server gets the day and 09:30 Moscow.
      const f = await open('/visits', 'Asia/Tokyo')
      const typed = await f.until(`(() => { ${SET} const form = [...document.querySelectorAll('form')].find((x) => x.querySelector('input[type=time]')); if (!form) { const add = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'New Visit'); if (add) add.click(); return null } const sel = form && form.querySelector('select'); if (!form || !sel || sel.options.length < 2) return null; const days = [...form.querySelectorAll('input[type=text]')].filter((i) => i.placeholder === 'MM/DD/YYYY'); if (days.length < 2) return null; set(days[0], '12/06/2026'); set(days[1], '12/06/2026'); set(form.querySelector('input[type=time]'), '09:30'); set(sel, sel.options[1].value); form.requestSubmit(); return days.length })()`)
      await f.until("![...document.querySelectorAll('form')].some((x) => [...x.querySelectorAll('input[type=text]')].some((i) => i.value === '12/06/2026'))", 5000)
      await f.close()
      const list = await admin('GET', '/visits')
      const made = (list.body?.rows ?? list.body ?? []).find?.((v) => String(v.day).startsWith('2026-12-06'))
      ok(typed && made?.at === '2026-12-06T06:30:00.000Z', `typed in the form as 12/06/2026 and 09:30 by a viewer in Tokyo, the visit is 6 December, 09:30 in Moscow (${JSON.stringify(made ?? list.body).slice(0, 300)})`)
      // The invoice card: "Record payment" reloads the payments on the card, so nobody is offered to pay again.
      const c = await open(`/invoices/${doc2.body?.id}`, 'America/Toronto')
      const before = await c.until("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Mark paid') && document.body.innerText")
      const recorded = await c.until(`(() => { ${SET} const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Record payment'); const form = btn && btn.closest('form'); if (!form) return null; set(form.querySelector('input'), '90'); form.requestSubmit(); return true })()`)
      const settled = await c.until("![...document.querySelectorAll('button')].some((b) => ['Mark paid', 'Record payment'].includes(b.textContent.trim())) && document.body.innerText")
      await c.close()
      ok(linked.status === 200 && !!before && recorded && !!settled && /\bpaid\b/.test(settled), `after Record payment the card shows the payment and no longer offers Mark paid or Record payment (${String(settled || before).replace(/\s+/g, ' ').slice(-300)})`)
    } finally {
      await cdp.close()
    }
  }
  await stopServer()

  // (the history of a record, as crmrails add comments writes it, for the upgrade case below)
  const commented = run('add', 'comments', 'clients')
  // An app made before: crmrails upgrade brings the days and times, the reload after an action and the time zone to it.
  const kitPath = x.file('app/ui/kit.tsx')
  const legacy = readFileSync(join(ROOT, 'src', 'lib', 'legacy', 'kit-0.9.tsx'), 'utf8')
  const part = (name) => legacy.split(`// ---- ${name} ----\n`)[1].split('// ---- ')[0]
  const kitNow = readFileSync(kitPath, 'utf8')
  const fresh = readFileSync(join(ROOT, 'template', 'base', 'app', 'ui', 'kit.tsx'), 'utf8')
  const piece = (from, to) => fresh.slice(fresh.indexOf(from), fresh.indexOf(to, fresh.indexOf(from)))
  writeFileSync(kitPath, kitNow.replace(piece('// ---- days and times ----', '/** A stored file:'), part('times')).replace(piece('/** A text field; type="date"', 'export function Select('), part('input')).replace(piece('/** What useQuery reloads after an action', '/**\n * primary: the one main action'), part('queries')))
  writeFileSync(x.file('app/ui/main.tsx'), readFileSync(join(ROOT, 'src', 'lib', 'legacy', 'main-0.9.tsx'), 'utf8'))
  edit(x.file('app/api/health.ts'), ', tz: process.env.APP_TZ || undefined })', ' })')
  // app/api/_events.ts as an earlier 0.10 build wrote it: logEvent and amount, no onlyFor or forReader.
  const eventsNow = readFileSync(x.file('app/api/_events.ts'), 'utf8')
  writeFileSync(x.file('app/api/_events.ts'), eventsNow.replace("import { rightOf } from './_rights'\n", '').replace(eventsNow.slice(eventsNow.indexOf('// A guarded part as stored:'), eventsNow.indexOf('/** An amount of money')), ''))
  // GET /api/activity as crmrails wrote it before lines were rendered for their reader
  const activityNow = readFileSync(x.file('app/api/activity.ts'), 'utf8')
  writeFileSync(x.file('app/api/activity.ts'), activityNow.replace("import { forReader } from './_events'\n", '').replace('        by: activities.userId,\n', '').replace("    return c.json(rows.map(({ by, ...r }) => ({ ...r, summary: forReader(c.get('user'), r.summary, by) })))\n", '    return c.json(rows)\n'))
  // The team's and the invoices' Activity lines as those builds wrote them: the e-mail and the amounts for every reader;
  // clientIp of _guard.ts taking the first X-Forwarded-For entry; the history of a record without forReader.
  const { ACTIVITY_LINES, OLD_CLIENT_IP, TIMELINE_LINES } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'upgrade.mjs')).href)
  const linesNow = {}
  for (const rel of ['app/api/users.ts', 'app/api/invoices.ts', 'app/api/payments.ts', 'app/api/clients.ts', 'app/api/_guard.ts']) {
    if (!existsSync(x.file(rel))) continue
    let text = (linesNow[rel] = readFileSync(x.file(rel), 'utf8'))
    for (const [file, was, now] of ACTIVITY_LINES) if (file === rel) text = text.split(now).join(was)
    for (const [was, now] of rel === 'app/api/clients.ts' ? TIMELINE_LINES : []) text = text.split(now).join(was)
    if (rel === 'app/api/_guard.ts') text = text.replace(text.slice(text.indexOf("/**\n * Caller's IP."), text.indexOf('\n}\n', text.indexOf('\nfunction inRange(')) + 2), `/** Caller's IP. Behind a proxy (nginx, Cloudflare) set TRUST_PROXY=1 to use X-Forwarded-For. */\n${OLD_CLIENT_IP}`)
    writeFileSync(x.file(rel), text.replace(/^(import \{[^}\n]*), onlyFor( \} from '\.\/_events')$/m, '$1$2').replace(/^(import \{[^}\n]*), forReader( \} from '\.\/_events')$/m, '$1$2').replace("import { forReader } from './_events'\n", ''))
  }
  const oldLines = ['app/api/users.ts', 'app/api/invoices.ts'].map((rel) => readFileSync(x.file(rel), 'utf8')).join('\n')
  const oldTimeline = readFileSync(x.file('app/api/clients.ts'), 'utf8')
  const oldGuard = readFileSync(x.file('app/api/_guard.ts'), 'utf8')
  // server.ts as crmrails wrote it before it read HOST
  const serverNow = readFileSync(x.file('server.ts'), 'utf8')
  writeFileSync(x.file('server.ts'), serverNow.replace(/  \/\/ HOST=127\.0\.0\.1[^\n]*\n  \.\.\.\(process\.env\.HOST[^\n]*\n/, ''))
  const oldServer = readFileSync(x.file('server.ts'), 'utf8')
  const old = readFileSync(kitPath, 'utf8')
  const up = run('upgrade')
  const green = x.checkOf()
  // (the import of forReader may land on another line than add comments put it: clients.ts is compared line by line, sorted)
  const sorted = (text) => text.split('\n').sort().join('\n')
  const linesAfter = Object.keys(linesNow).filter((rel) => (rel === 'app/api/clients.ts' ? sorted(readFileSync(x.file(rel), 'utf8')) !== sorted(linesNow[rel]) : readFileSync(x.file(rel), 'utf8') !== linesNow[rel]))
  ok(
    !old.includes('DayInput') && up.status === 0 && up.stdout.includes('days and times of crmrails') && readFileSync(kitPath, 'utf8') === kitNow && readFileSync(x.file('app/ui/main.tsx'), 'utf8').includes('loadTimeZone') && readFileSync(x.file('app/api/health.ts'), 'utf8').includes('APP_TZ') && readFileSync(x.file('app/api/_events.ts'), 'utf8').includes('export function forReader(') && readFileSync(x.file('app/api/activity.ts'), 'utf8') === activityNow && activityNow.includes('forReader') && green.ok,
    `crmrails upgrade gives an app made before these days and times in APP_TZ, the date input, the reload after an action, Activity lines for their reader (${up.stdout.split('\n').filter((l) => l.includes('days and times') || l.includes('by hand')).join(' | ')}) ${x.brief(green)}`,
  )
  ok(
    commented.status === 0 && /\(\{email\}\) as \{role\}', \{ name: data\.name, email: data\.email, role: t\(data\.role\) \}\)\)/.test(oldLines) && !oldLines.includes('onlyFor(') && !oldTimeline.includes('forReader') && oldGuard.includes(".split(',')[0]") && !oldGuard.includes('inRange') && !oldServer.includes('process.env.HOST') && readFileSync(x.file('server.ts'), 'utf8') === serverNow &&
      linesAfter.length === 0 && linesNow['app/api/clients.ts']?.includes('text: forReader(user, a.summary, a.by)') && up.stdout.includes('app/api/_events.ts (onlyFor, forReader)') && !up.stdout.includes('by hand'),
    `crmrails upgrade gives an earlier 0.10 build onlyFor and forReader in _events.ts, the team's and invoices' Activity lines with the e-mail and amounts only for readers allowed them, the history of a record per reader, clientIp from the proxy's entry (${commented.stderr.trim().slice(-200)} still old: ${linesAfter.join(', ')}; ${up.stdout.split('\n').filter((l) => /Activity|clientIp|history|_events|by hand/.test(l)).join(' | ').slice(0, 900)})`,
  )
  // clientIp as the earlier 0.10 builds wrote it (forwarding headers from any caller while TRUST_PROXY is set) is replaced;
  // one changed by hand is named, not touched.
  {
    const { ensureReviewFixes, PROXY_CLIENT_IP } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'upgrade.mjs')).href)
    const guardNow = readFileSync(x.file('app/api/_guard.ts'), 'utf8')
    const block = guardNow.slice(guardNow.indexOf("/**\n * Caller's IP."), guardNow.indexOf('\n}\n', guardNow.indexOf('\nfunction inRange(')) + 2)
    const dirs = [mkdtempSync(join(tmpdir(), 'crmrails-ip-')), mkdtempSync(join(tmpdir(), 'crmrails-ip-'))]
    const guards = [guardNow.replace(block, PROXY_CLIENT_IP), guardNow.replace(block, PROXY_CLIENT_IP.replace("?.split(',').pop()?.trim()", "?.split(',').at(-1)?.trim()"))]
    dirs.forEach((d, i) => { mkdirSync(join(d, 'app', 'api'), { recursive: true }); writeFileSync(join(d, 'app', 'api', '_guard.ts'), guards[i]) })
    const fixed = dirs.map((d) => ensureReviewFixes(d))
    const after = dirs.map((d) => readFileSync(join(d, 'app', 'api', '_guard.ts'), 'utf8'))
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
    ok(
      after[0] === guardNow && fixed[0].changed.some((l) => l.includes('clientIp')) && after[1] === guards[1] && fixed[1].byHand.some((l) => l.includes('clientIp')),
      `crmrails upgrade gives an earlier 0.10 clientIp the check of who forwarded the request; a hand-edited one is named (${JSON.stringify(fixed)})`,
    )
  }
  // payments.ts of an earlier 0.10 build whose paidLine was changed by hand: its calls are not moved to the new signature
  // either (that would call paidLine(done) against paidLine(user, p)); the file is named instead. As written, all of it moves.
  {
    const { ensureDates, ACTIVITY_LINES } = await import(pathToFileURL(join(ROOT, 'src', 'lib', 'upgrade.mjs')).href)
    let paymentsOld = readFileSync(join(ROOT, 'template', 'payments', 'app', 'api', 'payments.ts'), 'utf8')
    for (const [file, was, now] of ACTIVITY_LINES) if (file === 'app/api/payments.ts') paymentsOld = paymentsOld.split(now).join(was)
    const handEdited = paymentsOld.replace('  const what = paidWhat(p)\n  if (rightOf(user.role', '  const what = paidWhat(p).trim()\n  if (rightOf(user.role')
    const dirs = [paymentsOld, handEdited].map((text) => {
      const d = mkdtempSync(join(tmpdir(), 'crmrails-lines-'))
      mkdirSync(join(d, 'app', 'api'), { recursive: true })
      mkdirSync(join(d, 'app', 'ui'), { recursive: true })
      writeFileSync(join(d, 'app', 'ui', 'kit.tsx'), readFileSync(join(ROOT, 'template', 'base', 'app', 'ui', 'kit.tsx'), 'utf8'))
      writeFileSync(join(d, 'app', 'api', '_events.ts'), readFileSync(join(ROOT, 'template', 'base', 'app', 'api', '_events.ts'), 'utf8'))
      writeFileSync(join(d, 'app', 'api', 'payments.ts'), text)
      writeFileSync(join(d, 'crmrails.json'), readFileSync(x.file('crmrails.json'), 'utf8'))
      return d
    })
    const res = dirs.map((d) => ensureDates(d))
    const after = dirs.map((d) => readFileSync(join(d, 'app', 'api', 'payments.ts'), 'utf8'))
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }))
    ok(
      paymentsOld.includes('paidLine(user, done))') && handEdited !== paymentsOld && !after[0].includes('paidLine(user') && after[0].includes('paidLine(done))') && after[1] === handEdited && res[1].byHand.some((l) => l.startsWith('app/api/payments.ts')) && !res[1].changed.some((l) => l.startsWith('app/api/payments.ts')),
      `crmrails upgrade moves paidLine and its calls together or not at all: a paidLine changed by hand keeps its calls and is named (${JSON.stringify(res.map((r) => [r.changed, r.byHand]))})`,
    )
  }
}

// ---- --jobs N: the sections split over N worker processes ----

/** The number of workers asked for: --jobs N, --jobs=N, SMOKE_JOBS=N; --jobs alone is min(4, cpus - 2). 0: run sequentially. */
function jobsWanted() {
  const fallback = Math.max(1, Math.min(4, availableParallelism() - 2))
  const args = process.argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    const m = /^--jobs(?:=(\d+))?$/.exec(args[i])
    if (!m) continue
    if (m[1]) return Number(m[1])
    return /^\d+$/.test(args[i + 1] ?? '') ? Number(args[i + 1]) : fallback
  }
  const env = process.env.SMOKE_JOBS ?? ''
  return /^\d+$/.test(env) ? Number(env) : env ? fallback : 0
}

/**
 * The coordinator: splits the sections that would run over `jobs` worker processes (this script again, with
 * SMOKE_WORKER_SECTIONS, a port range CRMRAILS_PORTS and TMPDIR of their own), longest first onto the least loaded worker,
 * prints each finished section as one block and ends with the line a sequential run ends with. Answers the exit code.
 */
async function coordinate(jobs) {
  const t0 = Date.now()
  const todo = SECTIONS.filter(runs)
  // main + entity share one app: one unit.
  const units = []
  for (const s of todo) {
    const main = units.find((u) => u.includes('main'))
    if (s === 'entity' && main) main.push(s)
    else units.push([s])
  }
  const cost = (u) => u.reduce((sum, s) => sum + (SECTION_SECONDS[s]?.[PG ? 1 : 0] ?? 30), 0)
  const alone = units.filter((u) => u.some((s) => RUN_ALONE.includes(s)))
  const shared = units.filter((u) => !alone.includes(u)).sort((a, b) => cost(b) - cost(a))
  const plans = Array.from({ length: Math.max(1, Math.min(jobs, shared.length)) }, () => ({ sections: [], cost: 0 }))
  for (const u of shared) {
    const p = plans.reduce((a, b) => (b.cost < a.cost ? b : a))
    p.sections.push(...u)
    p.cost += cost(u)
  }
  const root = mkdtempSync(join(tmpdir(), 'crj')) // short: the Postgres socket lives in a folder under it
  let failures = 0
  let total = 0
  const children = new Set()
  const kill = () => {
    for (const c of children) c.kill('SIGINT')
  }
  process.once('SIGINT', kill)
  process.once('SIGTERM', kill)
  const summary = []
  const runWorker = (k, sections) =>
    new Promise((resolve) => {
      const dir = join(root, `w${k + 1}`)
      mkdirSync(dir)
      const lo = 21000 + k * 1000
      const started = Date.now()
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
        cwd: process.cwd(),
        env: { ...process.env, SMOKE_WORKER_SECTIONS: sections.join(','), CRMRAILS_PORTS: `${lo}-${lo + 999}`, TMPDIR: dir, SMOKE_JOBS: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      children.add(child)
      let pre = []
      let block = null
      let begun = false
      const tail = []
      let result = null
      const line = (l) => {
        const start = /^@@smoke-section (\S+)$/.exec(l)
        const done = /^@@smoke-section-done (\S+) (\d+)$/.exec(l)
        if (start) (block = { name: start[1], lines: pre }), (begun = true)
        else if (done && block) {
          console.log(`── ${block.name} (worker ${k + 1}, ${(Number(done[2]) / 1000).toFixed(0)} s)`)
          for (const x of block.lines) console.log(x)
          block = null
          pre = []
        } else if (/^(\d+) failed$/.test(l) || l === 'all passed') result = l === 'all passed' ? 0 : Number(l.split(' ')[0])
        else if (block) block.lines.push(l)
        else if (l.trim()) (begun ? tail : pre).push(l) // before the first section (postgres <port>): into its block
      }
      createInterface({ input: child.stdout }).on('line', line)
      createInterface({ input: child.stderr }).on('line', line)
      child.on('exit', (code) => {
        children.delete(child)
        // A worker that died mid-section: print what it got to, count it as one failure at least.
        if (block) {
          console.log(`── ${block.name} (worker ${k + 1}, did not finish)`)
          for (const x of block.lines) console.log(x)
        }
        for (const x of [...pre, ...tail]) console.log(x)
        const failed = result ?? 1
        if (result === null) console.log(`worker ${k + 1} exited with ${code} before its last line`)
        failures += failed
        const secs = (Date.now() - started) / 1000
        summary.push(`worker ${k + 1}: ${secs.toFixed(0)} s, ${sections.join(' ')}${failed ? `, ${failed} failed` : ''}`)
        if (!failed) rmSync(dir, { recursive: true, force: true })
        resolve()
      })
    })
  console.log(`--jobs ${plans.length}: ${plans.map((p, k) => `worker ${k + 1} ~${p.cost} s (${p.sections.join(' ')})`).join('; ')}${alone.length ? `; then alone: ${alone.flat().join(' ')}` : ''}`)
  await Promise.all(plans.map((p, k) => runWorker(k, p.sections)))
  if (alone.length) await runWorker(plans.length, alone.flat())
  total = (Date.now() - t0) / 1000
  for (const l of summary) console.log(l)
  console.log(`total ${total.toFixed(0)} s with ${plans.length} worker${plans.length === 1 ? '' : 's'}${alone.length ? ' and one alone after them' : ''}`)
  if (!failures) rmSync(root, { recursive: true, force: true })
  else console.log(`folders of failed workers kept: ${root}`)
  console.log(failures ? `\n${failures} failed` : '\nall passed')
  return failures ? 1 : 0
}

/** Each [from, to] in turn on a text; throws when a `from` is missing, so a downgrade below never silently does nothing. */
function swapAll(text, pairs, what) {
  for (const [from, to] of pairs) {
    if (!text.includes(from)) throw new Error(`smoke: ${what} has no ${JSON.stringify(from.slice(0, 120))}`)
    text = text.split(from).join(to)
  }
  return text
}

/** Generated files as crmrails wrote them before the fixes of 0.10 (ensureGenFixes in src/lib/upgrade.mjs undoes this). */
function genFixesBefore010(rel, now) {
  if (rel === 'app/rights.ts') return swapAll(now, [["  return !table || table === 'account' || !!", '  return !table || !!'], ['other roles Home, My account and the tables', 'other roles Home and the tables']], rel)
  if (rel === 'app/ui/App.tsx')
    return swapAll(now, [
      [' setupCode={me.data.setupCode}', ''],
      ["function SignIn({ setup, setupCode, onDone }: { setup: boolean; setupCode?: boolean; onDone: () => void }) {\n  // The setup code of a server comes in the link crmrails ship prints (#/?setup=…), or is typed in.\n  const [form, setForm] = useState({ name: '', email: '', password: '', code: '', setupCode: new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('setup') ?? '' })\n", "function SignIn({ setup, onDone }: { setup: boolean; onDone: () => void }) {\n  const [form, setForm] = useState({ name: '', email: '', password: '', code: '' })\n"],
      ["          {setup && setupCode && (\n            <Field label={t('Setup code')} help={t('Shown when the app was put online (SETUP_CODE in .env.production).')}>\n              <Input value={form.setupCode} onChange={set('setupCode')} autoComplete=\"off\" required />\n            </Field>\n          )}\n", ''],
    ], rel)
  if (rel === 'app/api/auth.ts') {
    const at = now.indexOf('/**\n * SETUP_CODE')
    return swapAll(now, [
      [now.slice(at, now.indexOf('\n}\n', at) + 4), ''],
      ["import { createHash, timingSafeEqual } from 'node:crypto'\n", ''],
      ['  // Current user, and whether the app still needs its first (admin) account (and its setup code).', '  // Current user, and whether the app still needs its first (admin) account.'],
      [', setupCode: total === 0 && !!process.env.SETUP_CODE })', ' })'],
      ['creates the first admin. On a server, with the setup code ship printed.', 'creates the first admin.'],
      [", setupCode: z.string().max(200).optional() })), async (c) => {", ' })), async (c) => {'],
      ["    if (!setupCodeOk(c.req.valid('json').setupCode)) throw new HTTPException(403, { message: 'the setup code is wrong' })\n", ''],
    ], rel)
  }
  // A router whose rows take their owner from a link: no reassign check on a move, nor on a new row under another's parent.
  const moved = now.replace(/(\n {4}\/\/ Moved to another ([^\n:]*): it now belongs to that \2's owner); a move that hands it to another person needs reassign\.\n( {4}const owner = [^\n]*\n) {4}if \(handsOver\(user, '\w+', \{ \.\.\.data, \.\.\.owner \}, before\)[^\n]*\n/, '$1.\n$3')
  const T = rel.match(/^app\/api\/(\w+)\.ts$/)?.[1]
  const check = new RegExp(`( {4}const ownerId = await ownerOf\\w+\\(user, data\\.\\w+\\)\\n) {4}// Under another person's [^\\n]*\\n {4}if \\(handsOver\\(user, '${T}', \\{ \\.\\.\\.data, ownerId \\}\\)[^\\n]*\\n`)
  // quotes.ts as an app with a link to users wrote it: the check of the body alone, before the owner was looked up.
  if (rel === 'app/api/quotes.ts') return moved.replace(check, `    if (handsOver(user, 'quotes', data) && !can(user, 'quotes', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })\n$1`)
  return moved.replace(check, '$1').replace(/^import \{ allow, can, handsOver \} from '\.\/_rights'$/m, "import { allow } from './_rights'")
}

/** app/api/_<booking>.ts as crmrails wrote it before 0.10: ownRows gave every booking to anyone no resource row links to. */
function ownRowsBefore010(now) {
  return now
    .replace(/  if \(mine\.length\) return mine\.map\(\(r\) => r\.id\)\n  \/\/ No [^\n]*\n  return rightOf\(user\.role, '\w+'\)\?\.rows === 'all' \? null : \[\]\n/, '  return mine.length ? mine.map((r) => r.id) : null\n')
    .replace(/  \/\/ (.*) have no link to accounts: a role with rows: 'all' on \w+ in app\/rights\.ts \(the front desk\) works on every\n  \/\/ one, any other on none\. With a user:ref:users field on (\w+), each linked person gets their own:\n  \/\/   const mine = ([^\n]*)\n  \/\/   if \(mine\.length\) return mine\.map\(\(r\) => r\.id\)\n  return rightOf[^\n]*\n/, (_, name, R, mine) => `  // ${name} have no link to accounts: everyone signed in works on every one. With a user:ref:users field on ${R}:\n  //   if (user.role === 'admin') return null\n  //   const mine = ${mine}\n  //   return mine.length ? mine.map((r) => r.id) : null\n  return null\n`)
    .replace(/null = every one \(admins, and the front desk: rows: 'all' on \w+ in app\/rights\.ts(, whose account no ([^)]*) links to)?\)\./, (_, x, who) => `null = every one (admins, and the front desk${who ? ` — everyone whose account no ${who} links to` : ''}).`)
    .replace("import { rightOf } from './_rights'\n", '')
}

/** ofVisibleRows as crmrails 0.9.1 wrote it in app/api/payments.ts. */
function ofVisible091() {
  return "/** Charges whose paid row this user may see (whatever the row's status: a paid invoice too). */\nfunction ofVisibleRows(user: SessionUser) {\n  const parts = Object.entries(PAYABLE).map(([table, p]) => and(eq(payments.paidTable, table), inArray(payments.paidId, db.select({ id: p.id }).from(p.id.table).where(visibleTo(user, p.owner)))))\n  return parts.length ? or(...parts) : sql`1 = 0`\n}\n\n"
}

/** app/api/payments.ts of this version as crmrails 0.9.1 wrote it (no charges of deleted rows for admins). */
function paymentsTs091(now) {
  if (!now.includes('function rowGone(')) return now
  const fnAt = now.lastIndexOf('/**', now.indexOf('function ofVisibleRows('))
  const liveAt = now.indexOf('/** Charge `id` to pay')
  const live = now.slice(liveAt, now.indexOf('\n}\n', liveAt) + 4)
  return swapAll(
    now,
    [
      [now.slice(fnAt, now.indexOf('/** Charge `id`, if')), ofVisible091()],
      [live, ''],
      ['  return (await markGone([row]))[0]!\n}\n\n', '  return row\n}\n\n'],
      ['rows: await markGone(rows), total', 'rows, total'],
      ['livePayment(', 'visiblePayment('],
      [', sql, notInArray }', ', sql }'],
      ["import { allow, rightOf } from './_rights'\n", ''],
      ["  // app/rights.ts: a role without payments (or with read only) gets 403 on what it may not do: charge, pay, mark paid.\n  .use('*', requireUser, allow('payments'))\n", "  .use('*', requireUser)\n"],
    ],
    'app/api/payments.ts',
  )
}

/** The same file as crmrails 0.9.0 wrote it (a charge found by its own owner only), from the 0.9.1 form. */
function paymentsTs090(t091) {
  return swapAll(
    t091,
    [
      [ofVisible091(), ''],
      [', visibleTo(user, payments.ownerId), ofVisibleRows(user))', ', visibleTo(user, payments.ownerId))'],
      ["      ofVisibleRows(c.get('user')),\n", ''],
      ["import { PAYABLE } from './_payable'\n", ''],
      ['/** Charge `id`, if this user may see it and the row it is for; else 404. */', '/** Charge `id`, if this user may see it; else 404. */'],
    ],
    'app/api/payments.ts (0.9.1)',
  )
}

/** app/api/_billing.ts as crmrails 0.9.1 wrote it (a charge of a table no longer payable could not be refunded). */
function billingTs091(now) {
  if (!now.includes('export const entryOf')) return now
  const at = now.indexOf('/** The PAYABLE entry of a table')
  return swapAll(
    now,
    [
      [now.slice(at, now.indexOf('/** Row `id` of a payable table')), ''],
      ['entryOf(done.paidTable)?.onPaid', 'payableOf(done.paidTable).onPaid'],
      ['entryOf(done.paidTable)?.onRefunded', 'payableOf(done.paidTable).onRefunded'],
      ['entryOf(payment.paidTable)?.kind', 'payableOf(payment.paidTable).kind'],
    ],
    'app/api/_billing.ts',
  )
}

/** app/api/_billing.ts as crmrails 0.9.2 wrote it: Pay always opened a new checkout, a second payment of a paid charge went unnoted, a pay link outlived its row. */
function billingTs092(now) {
  if (!now.includes('async function earlierCheckout(')) return now
  const cut = (from, to, plus = 0) => now.slice(now.indexOf(from), now.indexOf(to, now.indexOf(from)) + plus)
  return swapAll(
    now,
    [
      ["import { activeProvider, providers, type PaymentProvider, type WebhookResult } from './_payments'\n", "import { activeProvider, type WebhookResult } from './_payments'\n"],
      ["  if (!(await rowExists(payment))) throw new HTTPException(409, { message: 'the row this charge was for is gone' })\n", ''],
      [cut('  // One open checkout per charge', 'export const hashToken'), "  const started = subscription ? await provider.createSubscription!(charge, returnUrl) : await provider.createPayment(charge, returnUrl)\n  if (provider.name !== 'manual') {\n    await db\n      .update(payments)\n      .set({ status: 'pending', provider: provider.name, providerId: started.paymentId, problem: null })\n      .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))\n  }\n  return { provider: provider.name, redirectUrl: started.redirectUrl }\n}\n\n"],
      ['/** The charge of a pay link; 404 also once the row it is for is deleted. */\n', ''],
      ['  if (!row || !(await rowExists(row))) throw', '  if (!row) throw'],
      [cut('/** The note on a charge that was paid already', '/**\n * Record a verified webhook.'), ''],
      [cut("      if ((payment.status === 'paid'", '      } else if (r.amountCents', 30), "      if (payment.status === 'paid' || payment.status === 'refunded') outcome = 'paid already'\n      else if (r.amountCents"],
    ],
    'app/api/_billing.ts',
  )
}

/** app/api/_payments.ts as crmrails 0.9.2 wrote it: no checkout or closeCheckout. */
function providersTs092(now) {
  if (!now.includes('checkout?(paymentId: string)')) return now
  const cut = (from, to) => now.slice(now.indexOf(from), now.indexOf(to, now.indexOf(from)))
  return swapAll(
    now,
    [
      [cut('/** What became of a checkout', 'export interface PaymentProvider {'), ''],
      [cut('  /**\n   * An earlier checkout of this payment', '  /**\n   * Check the request really comes'), ''],
      [
        cut('/** A request to the Stripe API', 'function checkoutForm('),
        "async function stripeCall(path: string, form: URLSearchParams) {\n  // STRIPE_API_URL: another address of the same API (stripe-mock, a test double); unset in production.\n  const res = await payHttp.fetch(`${process.env.STRIPE_API_URL ?? 'https://api.stripe.com'}/v1/${path}`, {\n    method: 'POST',\n    headers: { authorization: `Bearer ${env('STRIPE_SECRET_KEY')}`, 'content-type': 'application/x-www-form-urlencoded' },\n    body: form,\n  })\n  const body = (await res.json()) as { id?: string; url?: string; error?: { message?: string } }\n  if (!res.ok || !body.id) throw new Error(`stripe: ${body.error?.message ?? res.status}`)\n  return { paymentId: body.id, redirectUrl: body.url ?? null }\n}\n\n",
      ],
      [cut('  async checkout(paymentId) {', '  async verifyWebhook(req, rawBody) {'), ''],
    ],
    'app/api/_payments.ts',
  )
}

/** app/test/fake-pay.ts as crmrails 0.9.2 copied it: the fake kept no checkouts. */
function fakePayTs092(now) {
  if (!now.includes('const checkouts = new Map')) return now
  const cut = (from, to) => now.slice(now.indexOf(from), now.indexOf(to, now.indexOf(from)))
  return swapAll(
    now,
    [
      ["//   fake.checkouts.get(paymentId)   — a checkout it opened: open, paid or closed (Pay again gives the open one back)\n", ''],
      [cut('  // Each checkout it opened', '  const provider: PaymentProvider'), ''],
      ["      const redirectUrl = `${returnUrl}?status=paid&payment_id=${paymentId}`\n      checkouts.set(paymentId, { charge, redirectUrl, subscription: false, state: 'open' })\n      return { paymentId, redirectUrl }\n", '      return { paymentId, redirectUrl: `${returnUrl}?status=paid&payment_id=${paymentId}` }\n'],
      ["      const paymentId = `fake_sub_${crypto.randomUUID()}`\n      checkouts.set(paymentId, { charge, redirectUrl: returnUrl, subscription: true, state: 'open' })\n      return { paymentId, redirectUrl: returnUrl }\n", '      return { paymentId: `fake_sub_${crypto.randomUUID()}`, redirectUrl: returnUrl }\n'],
      [cut('    async checkout(paymentId) {', '    async verifyWebhook(req, rawBody) {'), ''],
      ['    charges,\n    checkouts,\n', '    charges,\n'],
    ],
    'app/test/fake-pay.ts',
  )
}

/** app/api/<kind>-payments.ts as crmrails 0.9.2 wrote it: a charge being paid went to the new payer; paid ones of a moved row vanished. */
function accountPaymentsTs092(now, k, key) {
  if (!now.includes('releasePending(')) return now
  const w = key.replace(/Id$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  const at = now.lastIndexOf('/**', now.indexOf('async function toThem('))
  const list = now.indexOf('  // Their charges (and those they paid')
  return swapAll(
    now,
    [
      ["import { HTTPException } from 'hono/http-exception'\n", ''],
      ['payableRow, releasePending, returnUrl', 'payableRow, returnUrl'],
      [now.slice(at, now.indexOf('\n}\n', at) + 3), `/** The charge of a row of theirs carries their ${w}: one made before the row came to them goes over, while open. */\nasync function toThem(account: AccountEnv['Variables']['account'], payment: Payment) {\n  if (payment.${key} === account.${key} || payment.status === 'paid' || payment.status === 'refunded') return payment\n  const [moved] = await db\n    .update(payments)\n    .set({ ${key}: account.${key}, linkHash: null })\n    .where(and(eq(payments.id, payment.id), inArray(payments.status, ['due', 'pending', 'failed'])))\n    .returning()\n  return moved ?? payment\n}\n`],
      [now.slice(list, now.indexOf("  .get('/', async (c) => {", list)), '  // Their charges, what is due, and rows they may pay that have no charge yet (not the months of a subscription).\n'],
      [`.where(and(mine(account, payments.${key}), or(ofTheirRows(account), inArray(payments.status, ['paid', 'refunded']))))`, `.where(and(mine(account, payments.${key}), ofTheirRows(account)))`],
      [`ne(payments.status, 'refunded'), or(mine(account, payments.${key}), eq(payments.status, 'paid'))))`, `ne(payments.status, 'refunded'), mine(account, payments.${key})))`],
    ],
    `app/api/${k}-payments.ts`,
  )
}

/** app/api/<kind>-payments.ts as crmrails 0.9.1 wrote it (charges found by the account's record only). */
function accountPaymentsTs091(now, k, key) {
  if (!now.includes('function ofTheirRows(')) return now
  const block = now.slice(now.indexOf('/** Charges whose paid row is theirs now'), now.indexOf(`export const ${k}PaymentRoutes`))
  const their = block.slice(block.indexOf('async function theirPayment('), block.indexOf('/** The charge of a row of theirs'))
  return swapAll(
    now,
    [
      [now.slice(now.indexOf('// Every query keeps'), now.indexOf('import { Hono }')), `// Every query keeps mine(c.get('account'), payments.${key}); the amount comes from the row, never from the request.\n// crmrails check calls these routes as another ${k} and fails on a leak.\n`],
      [', ne, or, sql }', ', ne }'],
      ["import { PAYABLE, type Payment } from './_payable'\n", ''],
      [block, their.replace(`, mine(account, payments.${key}), ofTheirRows(account)))`, `, mine(account, payments.${key})))`)],
      [`.where(and(mine(account, payments.${key}), ofTheirRows(account)))`, `.where(mine(account, payments.${key}))`],
      [`, ne(payments.status, 'refunded'), mine(account, payments.${key})))`, ", ne(payments.status, 'refunded')))"],
      ["await toThem(c.get('account'), await chargeFor(table, await theirRow(c.get('account'), table, id)))", "await chargeFor(table, await theirRow(c.get('account'), table, id))"],
    ],
    `app/api/${k}-payments.ts`,
  )
}
