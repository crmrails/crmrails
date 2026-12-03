#!/usr/bin/env node
// End-to-end smoke test: create apps from this checkout (empty, built by generators, the crm example), check them, run them over HTTP.
// Usage: node scripts/smoke.mjs   (needs bun on PATH)
// SMOKE_ONLY=main|entity|crm|frozen|ship|i18n runs one section (main + entity share one app, so entity implies main).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES && !/kanban rules|DEAL_STAGES|Pack: crm/.test(agents), `AGENTS.md of a fresh app is ${Buffer.byteLength(agents)} bytes (budget ${AGENTS_MAX_BYTES}) with no domain rules`)
  const t0 = Date.now()
  const raw = cli('check').stdout
  const check = JSON.parse(raw)
  const checkSeconds = (Date.now() - t0) / 1000
  ok(check.ok && raw.trim().split('\n').length === 1, `fresh app passes check, one line of JSON ${check.ok ? '' : JSON.stringify(check.errors)}`)
  ok(check.probe?.ran && check.probe.seeded.length === 0 && !check.tests.ran, `check ran the route probe; nothing to seed, no tests yet (${JSON.stringify({ probe: check.probe, tests: check.tests })})`)
  ok(checkSeconds < 20, `check on a fresh app takes under 20 s (${checkSeconds.toFixed(1)} s)`)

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
  ok(addContacts.status === 0 && addContacts.stdout.includes('activity log added') && existsSync(join(app, 'app', 'api', '_activity.ts')), `the first add entity brings the activity log (${(addContacts.stderr || addContacts.stdout).trim().slice(0, 300)})`)
  ok(addContacts.stdout.trim().split('\n').length <= 6, `add entity prints a few lines (${addContacts.stdout.trim().split('\n').length})`)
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
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi.replace('qty: z.number().int().positive(),', 'qty: z.number().int(),'))
  const movesBroken = JSON.parse(cli('check').stdout)
  ok(movesBroken.errors.some((e) => e.check === 'tests' && e.file?.includes('moves.test.ts') && e.message.includes('above zero')), `the generated ledger test catches a quantity of 0 (${JSON.stringify(movesBroken.errors.map((e) => e.message))})`)
  writeFileSync(join(app, 'app', 'api', 'moves.ts'), movesApi)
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
  ok(hand.length === 0 && (agents.match(/bunx crmrails add (entity|form)/g) ?? []).length >= 4 + 4, `the example has no hand-written pack files, and AGENTS.md lists the commands that built it (${hand.join()})`)
  ok(Buffer.byteLength(agents) <= AGENTS_MAX_BYTES + 800, `AGENTS.md of the CRM is ${Buffer.byteLength(agents)} bytes`)
  const check = JSON.parse(ccli('check').stdout)
  ok(check.ok && ['companies', 'contacts', 'deals'].every((t) => check.probe.seeded.includes(t)) && check.tests.failed === 0 && check.tests.passed >= 10, `the CRM passes check: probe seeded companies, contacts, deals; generated tests pass (${JSON.stringify({ errors: check.errors, probe: check.probe, tests: check.tests })})`)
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

