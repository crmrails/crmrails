#!/usr/bin/env node
// End-to-end smoke test: create apps from this checkout (empty, built by generators, the crm example), check them, run them over HTTP.
// Usage: node scripts/smoke.mjs   (needs bun on PATH)
// SMOKE_ONLY=main|entity|crm|frozen|ship|i18n|import|try|tenants runs one section (main + entity share one app, so entity implies main).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const CLI = join(ROOT, 'bin', 'crmrails.mjs')
const ONLY = process.env.SMOKE_ONLY ?? ''
const runs = (section) => !ONLY || ONLY === section || (section === 'main' && ONLY === 'entity')
const work = mkdtempSync(join(tmpdir(), 'crmrails-smoke-'))
const app = join(work, 'app')
const PORT = 3900 + Math.floor(Math.random() * 90)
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
  return async (method, path, json) => {
    const res = await fetchAgain(`http://localhost:${port}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie },
      body: json === undefined ? undefined : JSON.stringify(json),
    })
    const set = res.headers.get('set-cookie')
    if (set) cookie = set.split(';')[0]
    const text = await res.text()
    let body = text
    try {
      body = JSON.parse(text)
    } catch {}
    return { status: res.status, body }
  }
}

async function startServer(env = {}, { cwd = app, port = PORT } = {}) {
  server = spawn('bun', ['server.ts'], { cwd, env: { ...process.env, PORT: String(port), ...env }, stdio: 'pipe' })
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

/** A TCP port nobody listens on. */
function freePort() {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** Run a query on a SQLite file with bun; returns the parsed JSON the script prints. */
function sqlite(file, script) {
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

try {
  if (runs('main')) await mainSection()
  if (runs('entity')) await entitySection()
  if (runs('crm')) await crmSection()
  if (runs('frozen')) await frozenSection()
  if (runs('ship')) await shipSection()
  if (runs('i18n')) await i18nSection()
  if (runs('import')) await importSection()
  if (runs('try')) await trySection()
  if (runs('tenants')) await tenantsSection()
} catch (e) {
  console.error(e)
  failures++
} finally {
  await stopServer()
  if (!failures) rmSync(work, { recursive: true, force: true })
  else console.log(`app kept for inspection: ${work}`)
}

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)

/** Replace `from` in a file; fails loudly when the generated code no longer has it, so a test never breaks nothing. */
function edit(path, from, to) {
  const text = readFileSync(path, 'utf8')
  if (!text.includes(from)) throw new Error(`smoke: ${path} has no ${JSON.stringify(from)}`)
  writeFileSync(path, text.replace(from, to))
  return text
}


async function mainSection() {
  const created = spawnSync('node', [CLI, 'create', 'app'], { cwd: work, encoding: 'utf8' })
  ok(created.status === 0, 'create app')
  const tables = readdirSync(join(app, 'app', 'db')).sort().join()
  const pages = readdirSync(join(app, 'app', 'ui', 'pages')).sort().join()
  ok(tables === 'auth.ts,client.ts,mail.ts,schema.ts' && pages === 'Home.tsx,Team.tsx' && !existsSync(join(app, 'app', 'api', 'contacts.ts')), `a fresh app is empty: no domain tables or pages (${tables}; ${pages})`)
  const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8')
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES && !/kanban rules|DEAL_STAGES|Pack: crm|orgId|help tenants/.test(agents), `AGENTS.md of a fresh app is ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES}) with no domain or organization rules`)
  const helpRun = spawnSync('node', [CLI, 'help', 'import'], { encoding: 'utf8' })
  const helpBad = spawnSync('node', [CLI, 'help', 'nope'], { encoding: 'utf8' })
  ok(helpRun.status === 0 && helpRun.stdout.includes('imports/<service>.json') && helpBad.status !== 0 && helpBad.stderr.includes('deploy') && agents.includes('crmrails help deploy|import|public|tests'), 'crmrails help <topic> prints a recipe; AGENTS.md points to the topics; an unknown topic lists them')
  const t0 = Date.now()
  const raw = cli('check').stdout
  const check = JSON.parse(raw)
  const checkSeconds = (Date.now() - t0) / 1000
  ok(check.ok && raw.trim().split('\n').length === 1, `fresh app passes check, one line of JSON ${check.ok ? '' : JSON.stringify(check.errors)}`)
  ok(check.probe?.ran && check.probe.seeded.length === 0 && !check.tests.ran, `check ran the route probe; nothing to seed, no tests yet (${JSON.stringify({ probe: check.probe, tests: check.tests })})`)
  ok(checkSeconds < 20, `check on a fresh app takes under 20 s (${checkSeconds.toFixed(1)} s)`)
  const freshTry = cli('try')
  ok(freshTry.status === 0 && /^✓ team: /m.test(freshTry.stdout) && /^✓ pages: /m.test(freshTry.stdout) && freshTry.stdout.trim().endsWith('all passed') && !existsSync(join(app, 'data.db')), `try passes on a fresh app and leaves data.db alone (${(freshTry.stdout + freshTry.stderr).trim()})`)

  await startServer()
  admin = session()
  mgr = session()
  anon = session()
  ok((await anon('GET', '/users/names')).status === 401, 'anonymous cannot read the team')
  ok((await admin('POST', '/auth/setup', { email: 'admin@example.com', password: 'secret123', name: 'Admin' })).status === 200, 'first account becomes admin')
  ok((await anon('POST', '/auth/setup', { email: 'x@example.com', password: 'secret123', name: 'X' })).status === 403, 'setup closed after first account')
  ok((await admin('POST', '/users', { email: 'mgr@example.com', password: 'secret123', name: 'Mgr', role: 'manager' })).status === 200, 'admin adds a manager')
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
  const carsOriginal = edit(carsApi, '          visibleTo(user, cars.ownerId),\n', '')
  const leaky = JSON.parse(cli('check').stdout)
  ok(!leaky.ok && leaky.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/cars.ts' && e.message.includes('GET /cars') && e.fix.includes('cars.ownerId')), `a list without visibleTo is flagged as ownership (${JSON.stringify(leaky.errors)})`)
  writeFileSync(carsApi, carsOriginal)
  ok(JSON.parse(cli('check').stdout).ok, 'putting visibleTo back makes check green')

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
  const bookingsOriginal = edit(bookingsApi, '          visibleTo(user, bookings.ownerId),\n', '')
  const bookingsLeak = JSON.parse(cli('check').stdout)
  ok(bookingsLeak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/bookings.ts' && e.fix.includes('bookings.ownerId')), `a child list without visibleTo is flagged with bookings.ownerId (${JSON.stringify(bookingsLeak.errors)})`)
  writeFileSync(bookingsApi, bookingsOriginal)
  const servicesApi = join(app, 'app', 'api', 'services.ts')
  edit(servicesApi, "import { services } from '../db/schema'", "import { bookings, services } from '../db/schema'")
  const servicesOriginal = edit(
    servicesApi,
    'db.select().from(services)\n      .orderBy',
    'db.select({ id: services.id, name: services.name, note: bookings.note }).from(services).leftJoin(bookings, eq(bookings.serviceId, services.id))\n      .orderBy',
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
      .replace("    note: text('note'),\n", "    note: text('note'),\n    endsAt: integer('ends_at', { mode: 'timestamp' }).notNull().default(sql`0`),\n"),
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
  await admin('POST', '/users', { email: 'mgr2@example.com', password: 'secret123', name: 'Mgr2', role: 'manager' })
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
  const ofContact = (await mgr('GET', `/cars?contactId=${mgrContact.id}`)).body
  ok(ofContact.length === 1 && ofContact[0].make === 'Lada' && ofContact[0].contactName === 'Ivan', `?contactId= lists only that contact's cars, with the contact's name (${JSON.stringify(ofContact)})`)
  ok((await mgr2('GET', '/cars')).body.length === 0, 'another manager sees no cars')
  ok((await mgr('GET', '/activity')).body.some((a) => a.entity === 'car' && a.action === 'created'), 'car creation is in the activity log')
  const blocked = await mgr('DELETE', `/contacts/${mgrContact.id}`)
  ok(blocked.status === 409 && blocked.body.error.includes('linked records'), `deleting a contact that has a car is refused with 409 (${blocked.status})`)
  ok((await mgr('GET', `/contacts/${mgrContact.id}`)).status === 200 && (await mgr('GET', `/cars/${car.id}`)).status === 200, 'the refused delete removed nothing')
  const tool = (await mgr('POST', '/tools', { title: 'Drill', state: 'new', priceCents: 1999 })).body
  ok(tool.id > 0 && tool.createdBy > 0, 'shared entity: manager adds a row')
  ok((await mgr2('GET', '/tools')).body.some((t) => t.id === tool.id), 'shared entity: another manager sees it in the list')
  const sharedPatch = await mgr2('PATCH', `/tools/${tool.id}`, { title: 'Mine now' })
  ok(sharedPatch.status === 403 || sharedPatch.status === 404, `shared entity: another manager cannot edit it (${sharedPatch.status})`)
  ok((await mgr2('DELETE', `/tools/${tool.id}`)).status === 403, 'shared entity: another manager cannot delete it')
  ok((await admin('PATCH', `/tools/${tool.id}`, { title: 'Drill 2' })).status === 200, 'shared entity: admin can edit it')
  await stopServer()

  const appliedRedo = cli('db', '--redo')
  ok(appliedRedo.status === 1 && appliedRedo.stdout.includes('is already applied to data.db'), `db --redo refuses a migration already applied to data.db (${appliedRedo.stdout.trim()})`)

  // ---- public endpoints: a GET that returns owned rows is a leak; writes need a rate limit ----
  const indexBeforeDump = readFileSync(indexPath, 'utf8')
  writeFileSync(join(app, 'app', 'api', 'dump.ts'), "// crmrails:public\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { contacts } from '../db/schema'\n\nexport const dumpRoutes = new Hono().get('/', (c) => c.json(db.select().from(contacts).all()))\n")
  mount('dump', 'dumpRoutes')
  const dump = JSON.parse(cli('check').stdout)
  ok(
    dump.errors.length === 1 && dump.errors[0].check === 'ownership' && dump.errors[0].file === 'app/api/dump.ts' && dump.errors[0].line === 6 && dump.errors[0].message.includes('public GET /dump') && dump.errors[0].message.includes('contacts'),
    `a public GET that returns contacts fails the check, and only that file (${JSON.stringify(dump.errors)})`,
  )
  rmSync(join(app, 'app', 'api', 'dump.ts'))
  writeFileSync(indexPath, indexBeforeDump)
  mkdirSync(join(app, 'app', 'site'), { recursive: true })
  writeFileSync(join(app, 'app', 'site', 'leak.ts'), "import { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { cars } from '../db/schema'\n\nexport const leakSite = new Hono().get('/leak', (c) => c.json(db.select().from(cars).all()))\n")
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
  ]
  ok(adds.every((r) => r.status === 0) && ['visits', 'vehicles', 'plates', 'moves'].every((n) => existsSync(join(app, 'app', 'test', `${n}.test.ts`))), `add entity with datetime, ,unique, --shared --ledger writes the files and a test each (${adds.map((r) => r.stderr.trim()).join(' ')})`)
  const movesApi = readFileSync(join(app, 'app', 'api', 'moves.ts'), 'utf8')
  ok(!movesApi.includes('.patch(') && !movesApi.includes('.delete(') && !readFileSync(join(app, 'app', 'ui', 'pages', 'MoveCard.tsx'), 'utf8').includes('$patch'), 'a ledger has no PATCH or DELETE route and a read-only record page')
  ok(readFileSync(join(app, 'app', 'ui', 'pages', 'VisitCard.tsx'), 'utf8').includes('type="datetime-local"'), 'a datetime field is edited with datetime-local')
  const entCheck = JSON.parse(cli('check').stdout)
  ok(entCheck.ok && entCheck.tests.failed === 0 && entCheck.probe.seeded.includes('visits') && entCheck.probe.seeded.includes('vehicles'), `check is green with the new entities and their generated tests (${JSON.stringify({ errors: entCheck.errors, tests: entCheck.tests })})`)
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi.replace('.max(1_000_000_000).positive(),', '.max(1_000_000_000),'))
  const movesBroken = JSON.parse(cli('check').stdout)
  ok(movesBroken.errors.some((e) => e.check === 'tests' && e.file?.includes('moves.test.ts') && e.message.includes('above zero')), `the generated ledger test catches a quantity of 0 (${JSON.stringify(movesBroken.errors.map((e) => e.message))})`)
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi)

  // A public route that hands a SHARED table (no owner) to visitors is a leak too, unless app/db marks it public-read.
  const dumpFile = join(app, 'app', 'api', 'platedump.ts')
  writeFileSync(dumpFile, "// crmrails:public\nimport { Hono } from 'hono'\nimport { db } from '../db/client'\nimport { plates } from '../db/schema'\nexport const plateDumpRoutes = new Hono().get('/', (c) => c.json(db.select().from(plates).all()))\n")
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

  const byAdmin = (await admin('POST', '/vehicles', { vin: 'ADM-1', contactId: mgrContact.id })).body
  ok(byAdmin.ownerId === mgrId, `a vehicle an admin adds to a manager's contact belongs to that manager (${byAdmin.ownerId} vs ${mgrId})`)
  ok((await mgr('GET', '/vehicles')).body.some((v) => v.id === byAdmin.id) && (await mgr('GET', `/vehicles/${byAdmin.id}`)).status === 200, 'that manager sees it in the list and on its page')
  ok((await mgr2('GET', `/vehicles/${byAdmin.id}`)).status === 404, 'another manager gets 404 on it')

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
  const scli = (...args) => spawnSync('node', [CLI, ...args], { cwd: sapp, encoding: 'utf8' })
  const sh = (r) => {
    try {
      return lastJson(r.stdout)
    } catch {
      return { parseError: (r.stdout + r.stderr).slice(-800) }
    }
  }
  ok(spawnSync('node', [CLI, 'create', 'app', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create the crm example for deploys')
  const SPORT = await freePort()
  const live = session(SPORT)
  const health = async () => (await fetchAgain(`http://127.0.0.1:${SPORT}/api/health`)).json()
  const liveDb = join(srv, 'shared', 'data.db')
  const contactsState = () => sqlite(liveDb, "(db) => { const rows = db.query('SELECT * FROM contacts ORDER BY id').all(); return { n: rows.length, hash: new Bun.CryptoHasher('sha256').update(JSON.stringify(rows)).digest('hex') } }")
  const journal = () => JSON.parse(readFileSync(join(sapp, 'drizzle', 'meta', '_journal.json'), 'utf8')).entries.length

  const init = scli('ship', 'init', `local:${srv}`, '--port', String(SPORT))
  const unit = existsSync(join(srv, 'etc', 'crmrails-app.service')) ? readFileSync(join(srv, 'etc', 'crmrails-app.service'), 'utf8') : ''
  ok(
    init.status === 0 && sh(init).ok && ['releases', 'shared', 'backups', 'bin/svc'].every((p) => existsSync(join(srv, p))) && unit.includes(`DATABASE_PATH=${srv}/shared/data.db`) && unit.includes('EnvironmentFile='),
    `ship init local:<dir> creates the folders, bin/svc and the systemd unit${init.status === 0 ? '' : ` (${init.stdout.slice(-300)}${init.stderr.slice(-300)})`}`,
  )
  try {
    const r1 = sh(scli('ship'))
    const h1 = await health().catch(() => ({}))
    ok(r1.ok && r1.release && h1.release === r1.release && h1.migrations === journal(), `ship on a fresh app: ok, /api/health serves the release with every migration (${JSON.stringify({ r1, h1 })})`)

    await live('POST', '/auth/setup', { email: 'boss@example.com', password: 'secret123', name: 'Boss' })
    for (const name of ['One', 'Two', 'Three']) await live('POST', '/contacts', { name })
    const r2 = sh(scli('ship'))
    ok(r2.ok && r2.release && r2.release !== r1.release && (await health()).release === r2.release, `a second ship deploys a new release (${JSON.stringify(r2)})`)
    ok((await live('GET', '/contacts')).body.length === 3 && existsSync(join(srv, 'backups', `pre-${r2.release}.db`)), 'the data survives the deploy and backups/pre-<id>.db was written')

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
    edit(crmDb, "import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'", "import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'")
    const crmOriginal = edit(crmDb, "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId)],", "(t) => [index('contacts_owner').on(t.ownerId), index('contacts_company').on(t.companyId), uniqueIndex('contacts_email').on(t.email)],")
    const idxDb = scli('db')
    ok(idxDb.status === 0 && sh(scli('check')).ok, `the unique index migration is created and check passes (${idxDb.stdout.trim().slice(0, 200)})`)
    const r3 = sh(scli('ship'))
    const h3 = await health().catch(() => ({}))
    const after = contactsState()
    ok(r3.ok === false && r3.rolledBack === true && r3.step === 'health' && h3.release === r2.release, `the failed release is rolled back by itself (${JSON.stringify({ ...r3, logTail: r3.logTail?.slice(-3) })} health ${JSON.stringify(h3)})`)
    ok(after.n === before.n && after.hash === before.hash && Array.isArray(r3.logTail) && r3.logTail.length > 0, `the live data is exactly as before, and the log tail explains why (${JSON.stringify({ before, after })})`)
    writeFileSync(crmDb, crmOriginal.replace(', uniqueIndex }', ' }'))
    ok(scli('db', '--redo').status === 0, 'db --redo drops the unapplied unique-index migration')

    // Backups: keep the newest KEEP; --pull copies the newest off the server.
    const bk = join(base, 'bk')
    for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
      spawnSync('bun', ['deploy/backup.ts'], { cwd: sapp, encoding: 'utf8', env: { ...process.env, BACKUP_DATE: day, KEEP: '2', BACKUP_DIR: bk, DATABASE_PATH: liveDb } })
    }
    const kept = existsSync(bk) ? readdirSync(bk).filter((f) => /^db-.*\.db$/.test(f)).sort() : []
    ok(kept.join() === 'db-2026-01-03.db,db-2026-01-04.db', `backup.ts with KEEP=2 keeps the newest two (${kept.join()})`)
    const pulled = sh(scli('ship', 'backup', '--pull'))
    ok(pulled.ok && pulled.pulled?.some((f) => f.startsWith('.crmrails/backups/db-')) && pulled.pulled.every((f) => existsSync(join(sapp, f))), `ship backup --pull copies the newest backup to .crmrails/backups (${JSON.stringify(pulled)})`)

    // Manual rollback: code only, then code and data.
    const r4 = sh(scli('ship'))
    ok(r4.ok, `ship again after removing the index (${JSON.stringify(r4).slice(0, 300)})`)
    await live('POST', '/contacts', { name: 'After deploy' })
    const beforeRollback = contactsState()
    const back1 = sh(scli('ship', 'rollback'))
    ok(back1.ok && back1.release === r2.release && (await health()).release === r2.release && contactsState().hash === beforeRollback.hash, `ship rollback returns to the previous release and keeps the data (${JSON.stringify(back1)})`)
    const preR2 = sqlite(join(srv, 'backups', `pre-${r2.release}.db`), "(db) => { const rows = db.query('SELECT * FROM contacts ORDER BY id').all(); return { n: rows.length, hash: new Bun.CryptoHasher('sha256').update(JSON.stringify(rows)).digest('hex') } }")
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

  // undo restores the local database too (the add entity snapshot came after the contact was entered).
  const DPORT = await freePort()
  const dev = session(DPORT)
  const localDb = join(sapp, 'data.db')
  await startServer({}, { cwd: sapp, port: DPORT })
  await dev('POST', '/auth/setup', { email: 'dev@example.com', password: 'secret123', name: 'Dev' })
  await stopServer()
  ok(scli('snapshot').stdout.includes('database'), 'snapshot includes the database')
  await startServer({}, { cwd: sapp, port: DPORT })
  await dev('POST', '/auth/login', { email: 'dev@example.com', password: 'secret123' })
  await dev('POST', '/contacts', { name: 'Undo me' })
  await stopServer()
  ok(scli('add', 'entity', 'cars', 'make:text!').status === 0, 'add entity cars (takes its own snapshot)')
  await startServer({}, { cwd: sapp, port: DPORT })
  await stopServer()
  const tables = () => sqlite(localDb, "(db) => db.query(\"SELECT name FROM sqlite_master WHERE type = 'table'\").all().map((r) => r.name)")
  const undoMe = (file) => sqlite(file, "(db) => db.query(\"SELECT count(*) AS n FROM contacts WHERE name = 'Undo me'\").get().n")
  ok(tables().includes('cars'), 'the cars migration was applied to data.db')
  const undo1 = scli('undo')
  const undone = existsSync(join(sapp, '.crmrails', 'undone')) ? readdirSync(join(sapp, '.crmrails', 'undone')) : []
  const keptDb = undone.length ? join(sapp, '.crmrails', 'undone', undone[0], 'data.db') : ''
  ok(undo1.status === 0 && !existsSync(join(sapp, 'app', 'db', 'cars.ts')) && !tables().includes('cars') && undo1.stdout.includes('database restored'), `undo removes the code and the applied table (${undo1.stdout.trim()})`)
  ok(keptDb && existsSync(keptDb) && sqlite(keptDb, "(db) => db.query(\"SELECT name FROM sqlite_master WHERE name = 'cars'\").all().length") === 1 && undoMe(keptDb) === 1, 'the replaced database is kept in .crmrails/undone/<time>/ with the table and the contact')
  const undo2 = scli('undo')
  ok(undo2.status === 0 && undoMe(localDb) === 0, `undo again returns to the manual snapshot, before the contact (${undo2.stdout.trim()})`)
  scli('snapshot')
  sqlite(localDb, "(db) => db.run(\"INSERT INTO contacts (name, owner_id, created_at) VALUES ('Kept', 1, 0)\")")
  const undoCode = scli('undo', '--code')
  ok(undoCode.status === 0 && undoCode.stdout.includes('not touched') && sqlite(localDb, "(db) => db.query(\"SELECT count(*) AS n FROM contacts WHERE name = 'Kept'\").get().n") === 1, 'undo --code leaves the database alone')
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
  ok(spawnSync('node', [CLI, 'create', 'ru', '--lang', 'ru', '--example', 'crm'], { cwd: work, encoding: 'utf8' }).status === 0 && JSON.parse(readFileSync(join(ru, 'crmrails.json'), 'utf8')).lang === 'ru', 'create --lang ru --example crm')
  const ruCheck = JSON.parse(rcli('check').stdout)
  ok(ruCheck.ok && ruCheck.tests.failed === 0 && !ruCheck.warnings.some((w) => w.check === 'i18n'), `the Russian CRM passes check with every text translated (${JSON.stringify({ errors: ruCheck.errors, warnings: ruCheck.warnings.slice(0, 5) })})`)
  const fmt = spawnSync('bun', ['-e', "const { money, dateTime } = await import('./app/ui/kit.tsx'); const { t, translateError } = await import('./app/i18n.ts'); console.log(JSON.stringify([money(12345).replace(/\\s/g, ' '), t('too many requests, try again in {retry} s', { retry: 5 }), translateError('contact not found'), dateTime(0)]))"], { cwd: ru, encoding: 'utf8' })
  const [rub, retry, notFound] = fmt.status === 0 ? JSON.parse(fmt.stdout.trim().split('\n').pop()) : []
  ok(rub === '123,45 ₽' && /[а-я]/.test(retry ?? '') && retry.includes('5') && notFound === 'Не найдено: контакт', `money() in rubles, server messages in Russian (${fmt.stdout.trim()}${fmt.stderr.slice(0, 300)})`)

  // add entity: labels in Russian go straight into t(); an English one becomes a TODO and one warning.
  ok(rcli('add', 'entity', 'cars', 'make:text!=Марка', 'vin:text', '--title', 'Автомобили').status === 0, 'add entity with Russian labels')
  const carsPage = readFileSync(join(ru, 'app', 'ui', 'pages', 'Cars.tsx'), 'utf8')
  ok(carsPage.includes("t('Марка')") && carsPage.includes("t('Автомобили')"), 'the list page shows the labels through t()')
  const carsCheck = JSON.parse(rcli('check').stdout)
  const i18nWarnings = carsCheck.warnings.filter((w) => w.check === 'i18n')
  ok(carsCheck.ok && i18nWarnings.length === 1 && i18nWarnings[0].file === 'app/locales/ru.ts' && i18nWarnings[0].message.includes("'Vin'"), `vin without a label is the one warning, at app/locales/ru.ts (${JSON.stringify(i18nWarnings)})`)
  const homePath = join(ru, 'app', 'ui', 'pages', 'Home.tsx')
  const home = readFileSync(homePath, 'utf8')
  writeFileSync(homePath, home.replace("{t('Pick a section on the left.')}", "{t('Pick a section on the left.')} {t('Brand new text')}"))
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
  const made = spawnSync('node', [CLI, 'create', 'crm', '--example', 'crm'], { cwd: work, encoding: 'utf8' })
  ok(made.status === 0 && made.stdout.trim().split('\n').length <= 4, `create --example crm (${(made.stderr || made.stdout).trim().slice(0, 300)})`)
  const hand = ['crm.ts', '_crm.ts', 'leads.ts'].filter((f) => existsSync(join(capp, 'app', 'db', f)) || existsSync(join(capp, 'app', 'api', f)))
  const agents = readFileSync(join(capp, 'AGENTS.md'), 'utf8')
  ok(hand.length === 0 && (agents.match(/bunx crmrails add (entity|form)/g) ?? []).length >= 3 + 4, `the example has no hand-written pack files, and AGENTS.md lists the commands that built it (${hand.join()})`)
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 800, `AGENTS.md of the CRM is ${Buffer.byteLength(agents)} bytes`)
  const check = JSON.parse(ccli('check').stdout)
  ok(check.ok && ['companies', 'contacts', 'deals'].every((t) => check.probe.seeded.includes(t)) && check.tests.failed === 0 && check.tests.passed >= 10, `the CRM passes check: probe seeded companies, contacts, deals; generated tests pass (${JSON.stringify({ errors: check.errors, probe: check.probe, tests: check.tests })})`)
  const crmTry = ccli('try')
  ok(
    crmTry.status === 0 && ['team', 'companies', 'contacts', 'deals', 'activity', 'form /#/contact-us', 'pages'].every((n) => crmTry.stdout.includes(`✓ ${n}: `)) && crmTry.stdout.trim().endsWith('all passed') && !existsSync(join(capp, 'data.db')),
    `try passes on the crm example: every entity, the contact form, the pages; data.db untouched (${(crmTry.stdout + crmTry.stderr).trim()})`,
  )
  ok(readFileSync(join(capp, 'app', 'ui', 'pages', 'Deals.tsx'), 'utf8').includes('className="kanban"') && readFileSync(join(capp, 'app', 'ui', 'pages', 'ContactCard.tsx'), 'utf8').includes('<DealsOfContact contactId={r.id} />'), 'deals are a kanban; the contact page has a Deals tab')

  // Leak probe on the generated CRM, and the flow test catching a move it should refuse.
  const dealsApi = join(capp, 'app', 'api', 'deals.ts')
  const dealsOriginal = edit(dealsApi, '          visibleTo(user, deals.ownerId),\n', '')
  const leak = JSON.parse(ccli('check').stdout)
  ok(leak.errors.some((e) => e.check === 'ownership' && e.file === 'app/api/deals.ts' && e.fix.includes('deals.ownerId')), `the deals list without visibleTo is flagged (${JSON.stringify(leak.errors.map((e) => e.message))})`)
  writeFileSync(dealsApi, dealsOriginal)
  const dealsDb = join(capp, 'app', 'db', 'deals.ts')
  const dealsDbOriginal = edit(dealsDb, "lead: ['qualified', 'lost'],", "lead: ['qualified', 'lost', 'proposal'],")
  const flow = JSON.parse(ccli('check').stdout)
  ok(flow.errors.some((e) => e.check === 'tests' && e.file?.includes('deals.test.ts')), `allowing lead → proposal fails the generated flow test (${JSON.stringify(flow.errors.map((e) => e.message))})`)
  writeFileSync(dealsDb, dealsDbOriginal)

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
      await admin('POST', '/users', { email, password: 'secret123', name: email, role: 'manager' })
      await who('POST', '/auth/login', { email, password: 'secret123' })
    }
    const adminCo = (await admin('POST', '/companies', { name: 'Admin Corp' })).body
    const mgrCo = (await mgr('POST', '/companies', { name: 'Mgr LLC' })).body
    const ivan = (await mgr('POST', '/contacts', { name: 'Ivan', email: 'ivan@example.com', companyId: mgrCo.id })).body
    ok(ivan.id > 0 && ivan.companyId === mgrCo.id, 'manager creates a contact linked to own company')
    ok((await mgr('POST', '/contacts', { name: 'Sneaky', companyId: adminCo.id })).status === 404, "manager cannot link to admin's company")
    ok((await mgr('POST', '/contacts', { name: 'Bad', email: 'not-an-email' })).body.error?.includes('email'), 'invalid email gets a readable error')
    const mgrCos = (await mgr('GET', '/companies')).body
    ok(mgrCos.length === 1 && mgrCos[0].name === 'Mgr LLC', 'manager sees only own companies')
    ok((await admin('GET', '/companies')).body.length === 2, 'admin sees all companies')
    ok((await mgr('DELETE', `/companies/${adminCo.id}`)).status === 404, "manager cannot delete admin's company")
    ok((await mgr2('GET', `/contacts/${ivan.id}`)).status === 404, "another manager gets 404 on the contact card")

    const deal = (await mgr('POST', '/deals', { title: 'Big deal', amountCents: 150000, contactId: ivan.id })).body
    ok(deal.stage === 'lead', 'deal starts as lead')
    ok((await mgr('PATCH', `/deals/${deal.id}`, { stage: 'won' })).status === 409, 'a deal cannot jump from lead to won')
    for (const stage of ['qualified', 'proposal', 'won']) await mgr('PATCH', `/deals/${deal.id}`, { stage })
    ok((await mgr('GET', `/deals/${deal.id}`)).body.stage === 'won', 'the kanban moves lead → qualified → proposal → won')
    ok((await admin('PATCH', `/deals/${deal.id}`, { stage: 'lost' })).status === 200, "admin can move a manager's deal")
    ok((await mgr2('PATCH', `/deals/${deal.id}`, { stage: 'lead' })).status === 404, "another manager cannot move it")
    ok((await mgr('GET', '/deals')).body[0].contactName === 'Ivan', 'deal list carries the contact name')
    ok((await mgr('POST', '/deals', { title: 'Sneaky deal', companyId: adminCo.id })).status === 404, "manager cannot link a deal to admin's company")
    ok((await mgr('GET', '/activity')).body.some((a) => a.entity === 'deal' && a.summary.includes('→ won')), 'activity log records the stage move')
    const history = (await mgr('GET', `/activity?entity=contact&entityId=${ivan.id}`)).body
    ok(history.length >= 1 && history.every((a) => a.entity === 'contact' && a.entityId === ivan.id), 'activity filters by entity and entityId')
    const mgrId = (await admin('GET', '/users')).body.find((u) => u.email === 'mgr@example.com').id
    ok((await admin('DELETE', `/users/${mgrId}`)).status === 409, 'cannot delete a user who still owns records')

    // The public form: a visitor becomes a contact and a lead deal owned by the first admin.
    ok((await anon('POST', '/forms/contact-us', { name: 'Visitor One', email: 'v1@example.com', notes: 'call me' })).body.ok === true, 'anonymous visitor submits the public form')
    const adminDeals = (await admin('GET', '/deals')).body
    ok(adminDeals.some((d) => d.title === 'Contact us: Visitor One' && d.stage === 'lead' && d.contactName === 'Visitor One'), 'the form creates a lead deal for the admin')
    ok(!(await mgr('GET', '/deals')).body.some((d) => d.title.startsWith('Contact us')), 'a manager does not see web-form leads')
    const visitor = (await admin('GET', '/contacts')).body.find((c) => c.name === 'Visitor One')
    ok((await mgr('GET', `/contacts/${visitor.id}`)).status === 404, "manager gets 404 on the admin's contact card")
    ok((await anon('POST', '/forms/contact-us', { name: 'Bot', email: 'b@example.com', website: 'spam.example' })).body.ok === true, 'honeypot submission is accepted silently')
    ok(!(await admin('GET', '/contacts')).body.some((c) => c.name === 'Bot'), 'honeypot submission stores nothing')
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
  ok(spawnSync('node', [CLI, 'create', 'frozen', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for the frozen packs')
  const refused = fcli('add', 'helpdesk')
  ok(refused.status !== 0 && refused.stderr.includes('--frozen'), `add <pack> without --frozen is refused (${refused.stderr.trim()})`)
  ok(fcli('add', 'helpdesk', '--frozen').status === 0 && fcli('add', 'shop', '--frozen').status === 0, 'add helpdesk --frozen, add shop --frozen (they bring the old crm and portal)')
  const fc = JSON.parse(fcli('check').stdout)
  ok(fc.ok && fc.probe.seeded.includes('tickets') && fc.probe.seeded.includes('orders') && !fc.probe.seeded.includes('products') && fc.tests.failed === 0 && fc.tests.passed >= 22 && !fc.warnings.some((w) => w.check === 'i18n'), `the frozen packs pass check in Russian (${JSON.stringify({ errors: fc.errors, probe: fc.probe, tests: fc.tests, warnings: fc.warnings.slice(0, 3) })})`)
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
  const shopOriginal = edit(shopApi, ".get('/products', (c) => c.json(activeProducts()))", ".get('/products', (c) => c.json(db.select().from(orders).all()))")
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

// ---- crmrails import: a fake SaaS (paged four ways, rate-limited, flaky), resume, undo, CSV/XLSX/JSON, the config guard ----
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
  const count = (table, where = '1') => db(`(db) => db.query("SELECT count(*) AS n FROM ${table} WHERE ${where}").get().n`)
  const snaps = () => (existsSync(join(iapp, '.crmrails', 'snapshots')) ? readdirSync(join(iapp, '.crmrails', 'snapshots')).length : 0)

  ok(spawnSync('node', [CLI, 'create', 'app', '--example', 'crm'], { cwd: base, encoding: 'utf8' }).status === 0, 'create the crm example for imports')
  const FPORT = await freePort()
  const TOKEN = 'fake-' + Math.random().toString(36).slice(2)
  const fake = spawn('node', [join(ROOT, 'scripts', 'fake-saas.mjs'), String(FPORT)], { env: { ...process.env, FAKE_SAAS_TOKEN: TOKEN }, stdio: 'ignore' })
  const control = (cmd) => fetch(`http://127.0.0.1:${FPORT}/_control`, { method: 'POST', body: JSON.stringify(cmd) })
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${FPORT}/_stats`)).ok) break
      } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    mkdirSync(join(iapp, 'imports'), { recursive: true })
    writeFileSync(join(iapp, '.env'), `FAKE_SAAS_TOKEN=${TOKEN}\n`)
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

    const noCols = out(icli('import', 'companies', 'imports/fake.json'))
    ok(noCols.ok === false && noCols.error?.includes('bunx crmrails add external companies') && noCols.snapshot === null && snaps() === 0, `a table without external columns is refused with the command that adds them, and no snapshot is left (${brief(noCols)})`)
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

    // Guard: credentials never in an import config.
    writeFileSync(join(iapp, 'imports', 'leaky.json'), JSON.stringify({ baseUrl: 'https://api.example.com', auth: { type: 'bearer', token: 'abc123def456' }, headers: { 'X-Api-Key': 'k-123' }, entities: { contacts: { endpoint: '/people', id: 'id', fields: { name: 'name' } } } }, null, 2))
    const leak = JSON.parse(icli('check').stdout)
    const leakErrors = leak.errors.filter((e) => e.check === 'imports' && e.file === 'imports/leaky.json')
    ok(!leak.ok && leakErrors.some((e) => e.message.includes('"token" holds a value') && e.line === 5) && leakErrors.some((e) => e.message.includes('X-Api-Key')) && leakErrors.some((e) => e.message.includes('"auth" of type bearer needs "env"')), `check flags a token and an API-key header written in imports/*.json (${JSON.stringify(leak.errors)})`)
    const refused = icli('import', 'contacts', 'imports/leaky.json')
    ok(refused.status === 1 && refused.stderr.includes('secrets never go in the config'), `import refuses a config with a credential (${refused.stderr.trim().slice(0, 200)})`)
    rmSync(join(iapp, 'imports', 'leaky.json'))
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
  ok(spawnSync('node', [CLI, 'create', 'tryapp', '--lang', 'ru'], { cwd: work, encoding: 'utf8' }).status === 0, 'create an app for try')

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

  // A leak: the list forgets the owner filter.
  const carsApi = join(tapp, 'app', 'api', 'cars.ts')
  const carsOriginal = edit(carsApi, '          visibleTo(user, cars.ownerId),\n', '')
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

  ok(spawnSync('node', [CLI, 'create', 'app', '--tenants'], { cwd: base, encoding: 'utf8' }).status === 0 && JSON.parse(readFileSync(join(tapp, 'crmrails.json'), 'utf8')).tenants === true, 'create --tenants')
  const agents = readFileSync(join(tapp, 'AGENTS.md'), 'utf8')
  spawnSync('node', [CLI, 'create', 'plain', '--no-install'], { cwd: base, encoding: 'utf8' })
  const fresh = readFileSync(join(base, 'plain', 'AGENTS.md'), 'utf8').replace(/<!-- crmrails:end -->[\s\S]*/, '')
  const extra = agents.replace(/<!-- crmrails:end -->[\s\S]*/, '').split('\n').filter((l) => !fresh.split('\n').includes(l))
  ok(extra.length === 1 && extra[0].includes('bunx crmrails help tenants') && !agents.includes('{{tenants}}') && Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 300, `AGENTS.md of a tenant app has one more line, pointing to crmrails help tenants (${Buffer.byteLength(agents)} bytes; ${JSON.stringify(extra)})`)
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
  const green = checkOf()
  ok(green.ok && ['contacts', 'cars', 'tools', 'activities'].every((t) => green.probe.orgSeeded?.includes(t)) && green.tests.failed === 0, `a tenant app passes check; the probe seeded organization A in every table (${JSON.stringify({ errors: green.errors, probe: green.probe, tests: green.tests })})`)
  ok(tcli('add', 'crm', '--frozen').status !== 0, 'frozen packs are refused in a tenant app')

  // crmrails try with two organizations.
  const tried = tcli('try')
  ok(
    tried.status === 0 && tried.stdout.includes("another organization's admin") && ['team', 'contacts', 'cars', 'tools', 'activity', 'form /#/contact-us/<slug>', 'pages'].every((n) => tried.stdout.includes(`✓ ${n}: `)) && tried.stdout.trim().endsWith('all passed') && !existsSync(join(tapp, 'data.db')),
    `try passes in a tenant app with two organizations (${tried.stdout.trim()})`,
  )
  const toolsApiTry = join(tapp, 'app', 'api', 'tools.ts')
  const toolsBeforeTry = edit(toolsApiTry, '      .where(inOrg(user, tools.orgId))\n', '')
  const triedLeak = tcli('try')
  ok(triedLeak.status === 1 && triedLeak.stdout.includes('✗ tools:') && triedLeak.stdout.includes("GET /api/tools as another organization's admin: lists a row of another organization") && triedLeak.stdout.includes('inOrg(user, tools.orgId)'), `try fails on a shared list without inOrg, and says where (${triedLeak.stdout.trim()})`)
  writeFileSync(toolsApiTry, toolsBeforeTry)

  // The visitor probe in a tenant app: a public GET by organization slug that hands out a shared table.
  const dumpFile = join(tapp, 'app', 'api', 'tooldump.ts')
  writeFileSync(
    dumpFile,
    "// crmrails:public\nimport { Hono } from 'hono'\nimport { eq } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { organizations, tools } from '../db/schema'\nexport const toolDumpRoutes = new Hono().get('/:org', (c) =>\n  c.json(db.select({ title: tools.title }).from(tools).innerJoin(organizations, eq(organizations.id, tools.orgId)).where(eq(organizations.slug, c.req.param('org'))).all()),\n)\n",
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
    ok((await b('POST', '/auth/signup', { organization: 'X', name: 'Ann again', email: 'ann@acme.test', password: 'secret123' })).status === 409, 'an e-mail already used cannot sign up again')

    const invited = await a('POST', '/users', { email: 'max@acme.test', name: 'Max', password: 'secret123', role: 'manager', orgId: meB.user.orgId })
    ok(invited.status === 200, `an admin adds a person (${JSON.stringify(invited.body)})`)
    await am('POST', '/auth/login', { email: 'max@acme.test', password: 'secret123' })
    const maxMe = (await am('GET', '/auth/me')).body
    const teamB = (await b('GET', '/users')).body
    ok(maxMe.user?.orgId === meA.user.orgId && !teamB.some((u) => u.email === 'max@acme.test'), `an admin cannot invite into another organization: orgId in the body is ignored (${JSON.stringify({ max: maxMe.user, teamB })})`)
    ok((await b('DELETE', `/users/${maxMe.user.id}`)).status === 404 && (await am('GET', '/auth/me')).body.user?.id === maxMe.user.id, "an admin cannot remove a person of another organization")
    ok((await b('GET', '/users/names')).body.every((u) => u.name === 'Bob'), "the team names of one organization only")

    const contact = (await a('POST', '/contacts', { name: 'Olga' })).body
    const tool = (await a('POST', '/tools', { title: 'Drill', sku: 'D-1', orgId: meB.user.orgId })).body
    ok(contact.orgId === meA.user.orgId && tool.orgId === meA.user.orgId, `rows get the organization of the session, not of the body (${JSON.stringify({ contact, tool })})`)
    ok((await b('GET', '/contacts')).body.length === 0 && (await b('GET', `/contacts/${contact.id}`)).status === 404, "the admin of another organization does not see the contact")
    ok((await b('PATCH', `/contacts/${contact.id}`, { name: 'Taken' })).status === 404 && (await b('DELETE', `/contacts/${contact.id}`)).status === 404, 'nor edits or deletes it')
    ok((await b('GET', '/tools')).body.length === 0 && (await b('PATCH', `/tools/${tool.id}`, { title: 'Mine' })).status === 404, 'shared rows stay inside their organization too')
    ok((await b('POST', '/tools', { title: 'Drill', sku: 'D-1' })).status === 200, 'a unique value on a shared table is unique per organization')
    ok((await b('POST', '/cars', { make: 'Lada', contactId: contact.id })).status === 404, "nobody links a row to another organization's contact")
    ok((await am('GET', '/tools')).body.some((t) => t.id === tool.id), 'a manager of the same organization sees the shared row')
    ok(!(await b('GET', '/activity')).body.some((x) => x.entity === 'contact'), "the activity log shows one organization's changes")

    ok((await anonT('POST', `/forms/contact-us/${slugA}`, { name: 'Visitor' })).body.ok === true, 'a public form names its organization in the path')
    ok((await a('GET', '/contacts')).body.some((c) => c.name === 'Visitor') && !(await b('GET', '/contacts')).body.some((c) => c.name === 'Visitor'), 'the visitor became a contact of that organization only')
    ok((await anonT('POST', '/forms/contact-us/no-such-org', { name: 'Lost' })).status === 404, 'a form with an unknown organization answers 404')
  } finally {
    await stopServer()
  }

  // The probe as another organization: a removed organization filter fails the check.
  const toolsApi = join(tapp, 'app', 'api', 'tools.ts')
  const toolsOriginal = edit(toolsApi, '      .where(inOrg(user, tools.orgId))\n', '')
  const noOrgList = checkOf()
  ok(noOrgList.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/tools.ts' && e.message.includes('GET /tools returned a row of another organization') && e.fix.includes('inOrg(c.get("user"), tools.orgId)')), `a shared list without inOrg is flagged (${brief(noOrgList)})`)
  writeFileSync(toolsApi, toolsOriginal)
  const ownedPath = join(tapp, 'app', 'api', '_owned.ts')
  const ownedOriginal = edit(ownedPath, "return and(inOrg(user, orgColumnOf(ownerColumn)), user.role === 'admin'", "return and(user.role === 'admin'")
  const noOrgOwned = checkOf()
  ok(noOrgOwned.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/contacts.ts' && e.message.includes('to an admin of that organization')) && noOrgOwned.errors.some((e) => e.check === 'tenants' && /PATCH|DELETE/.test(e.message)), `visibleTo without the organization: the other organization's admin sees and changes rows (${brief(noOrgOwned)})`)
  writeFileSync(ownedPath, ownedOriginal)
  const usersApi = join(tapp, 'app', 'api', 'users.ts')
  const usersOriginal = edit(usersApi, ".from(users).where(inOrg(c.get('user'), users.orgId)).orderBy(users.name)", '.from(users).orderBy(users.name)')
  const namesLeak = checkOf()
  ok(namesLeak.errors.some((e) => e.check === 'tenants' && e.file === 'app/api/users.ts' && e.message.includes('/users/names')), `team names of another organization are flagged (${brief(namesLeak)})`)
  writeFileSync(usersApi, usersOriginal)
  const deletePath = edit(usersApi, ".where(and(eq(users.id, id), inOrg(c.get('user'), users.orgId)))", '.where(eq(users.id, id))')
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
  ok(spawnSync('node', [CLI, 'create', 'old'], { cwd: base, encoding: 'utf8' }).status === 0, 'create an app without organizations')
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
  spawnSync('node', [CLI, 'create', 'late'], { cwd: base, encoding: 'utf8' })
  spawnSync('node', [CLI, 'add', 'entity', 'contacts', 'name:text:required'], { cwd: late, encoding: 'utf8' })
  const refused = spawnSync('node', [CLI, 'add', 'tenants'], { cwd: late, encoding: 'utf8' })
  ok(refused.status !== 0 && refused.stderr.includes('without entities') && !JSON.parse(readFileSync(join(late, 'crmrails.json'), 'utf8')).tenants, `add tenants is refused once entities exist (${refused.stderr.trim()})`)

  // The crm example built in a tenant app, in Russian: every generator in tenant mode, translated.
  const made = spawnSync('node', [CLI, 'create', 'crm', '--tenants', '--example', 'crm', '--lang', 'ru'], { cwd: base, encoding: 'utf8' })
  const crmCheck = made.status === 0 ? JSON.parse(spawnSync('node', [CLI, 'check'], { cwd: join(base, 'crm'), encoding: 'utf8' }).stdout) : { ok: false, errors: [made.stderr], warnings: [] }
  ok(crmCheck.ok && crmCheck.tests.failed === 0 && ['companies', 'contacts', 'deals'].every((t) => crmCheck.probe.orgSeeded?.includes(t)) && !crmCheck.warnings.some((w) => w.check === 'i18n'), `create --tenants --example crm --lang ru passes check (${JSON.stringify({ errors: crmCheck.errors, warnings: crmCheck.warnings?.slice(0, 3) })})`)
  const crmTry = spawnSync('node', [CLI, 'try'], { cwd: join(base, 'crm'), encoding: 'utf8' })
  ok(crmTry.status === 0 && crmTry.stdout.trim().endsWith('all passed'), `try passes on the tenant crm example (${crmTry.stdout.trim().split('\n').filter((l) => !l.startsWith('✓')).join(' | ')})`)
}
