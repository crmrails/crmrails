#!/usr/bin/env node
// End-to-end smoke test: create an app from this checkout, check it, run it, exercise the CRM over HTTP.
// Usage: node scripts/smoke.mjs   (needs bun on PATH)
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'crmrails.mjs')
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

function session() {
  let cookie = ''
  return async (method, path, json) => {
    const res = await fetch(`http://localhost:${PORT}/api${path}`, {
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

async function startServer() {
  server = spawn('bun', ['server.ts'], { cwd: app, env: { ...process.env, PORT: String(PORT) }, stdio: 'pipe' })
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://localhost:${PORT}/api/health`)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('server did not start')
}

try {
  const created = spawnSync('node', [CLI, 'create', 'app'], { cwd: work, encoding: 'utf8' })
  ok(created.status === 0, 'create app')
  const check = JSON.parse(cli('check').stdout)
  ok(check.ok, `fresh app passes check ${check.ok ? '' : JSON.stringify(check.errors)}`)

  await startServer()
  const admin = session()
  const mgr = session()
  const anon = session()

  ok((await anon('GET', '/contacts')).status === 401, 'anonymous cannot read contacts')
  ok((await admin('POST', '/auth/setup', { email: 'admin@example.com', password: 'secret123', name: 'Admin' })).status === 200, 'first account becomes admin')
  ok((await anon('POST', '/auth/setup', { email: 'x@example.com', password: 'secret123', name: 'X' })).status === 403, 'setup closed after first account')
  ok((await admin('POST', '/users', { email: 'mgr@example.com', password: 'secret123', name: 'Mgr', role: 'manager' })).status === 200, 'admin adds a manager')
  ok((await mgr('POST', '/auth/login', { email: 'mgr@example.com', password: 'secret123' })).status === 200, 'manager signs in')
  ok((await mgr('GET', '/users')).status === 403, 'manager cannot manage the team')

  const adminCo = (await admin('POST', '/companies', { name: 'Admin Corp' })).body
  const mgrCo = (await mgr('POST', '/companies', { name: 'Mgr LLC' })).body
  const mgrContact = (await mgr('POST', '/contacts', { name: 'Ivan', email: 'ivan@example.com', companyId: mgrCo.id })).body
  ok(mgrContact.id > 0, 'manager creates a contact linked to own company')
  ok((await mgr('POST', '/contacts', { name: 'Sneaky', companyId: adminCo.id })).status === 404, "manager cannot link to admin's company")
  ok((await mgr('POST', '/contacts', { name: 'Bad', email: 'not-an-email' })).body.error?.includes('email'), 'invalid email gets a readable error')

  const mgrCos = (await mgr('GET', '/companies')).body
  ok(mgrCos.length === 1 && mgrCos[0].name === 'Mgr LLC', 'manager sees only own companies')
  ok((await admin('GET', '/companies')).body.length === 2, 'admin sees all companies')
  ok((await mgr('DELETE', `/companies/${adminCo.id}`)).status === 404, "manager cannot delete admin's company")

  const deal = (await mgr('POST', '/deals', { title: 'Big deal', amountCents: 150000, contactId: mgrContact.id })).body
  ok(deal.stage === 'lead', 'deal starts as lead')
  const moved = (await mgr('PATCH', `/deals/${deal.id}`, { stage: 'won' })).body
  ok(moved.stage === 'won', 'deal moves to won')
  ok((await admin('PATCH', `/deals/${deal.id}`, { stage: 'lost' })).status === 200, "admin can edit manager's deal")
  const deals = (await mgr('GET', '/deals')).body
  ok(deals[0].contactName === 'Ivan', 'deal list carries contact name')

  const csv = 'name;email;company;notes\r\n"Petrov, Pyotr";p@example.com;ООО Ромашка;"says ""hi"""\r\nAnna;;ооо ромашка;=cmd\r\n;;nobody;\r\n'
  const imp = (await mgr('POST', '/contacts/import', { csv })).body
  ok(imp.imported === 2 && imp.skipped === 1, `CSV import with ; and quotes (${JSON.stringify(imp)})`)
  const cos = (await mgr('GET', '/companies')).body
  ok(cos.filter((c) => c.name.toLowerCase() === 'ооо ромашка').length === 1, 'Cyrillic company matched case-insensitively, not duplicated')
  const exported = (await mgr('GET', '/contacts/export.csv')).body
  ok(typeof exported === 'string' && exported.includes('"Petrov, Pyotr"') && exported.includes("'=cmd"), 'CSV export quotes commas and neutralises formulas')

  const log = (await mgr('GET', '/activity')).body
  ok(log.some((a) => a.summary.includes('→ won')), 'activity log records the stage move')
  ok((await admin('DELETE', `/users/${(await admin('GET', '/users')).body.find((u) => u.role === 'manager').id}`)).status === 409, 'cannot delete a user who still owns records')

  // Public lead form: anonymous visitor → contact + lead deal owned by the first admin.
  ok((await anon('POST', '/leads', { name: 'Visitor One', email: 'v1@example.com', message: 'call me' })).body.ok === true, 'anonymous visitor submits the public form')
  const adminDeals = (await admin('GET', '/deals')).body
  ok(adminDeals.some((d) => d.title === 'Web form: Visitor One' && d.stage === 'lead' && d.contactName === 'Visitor One'), 'form creates a lead deal for the admin')
  ok(!(await mgr('GET', '/deals')).body.some((d) => d.title.startsWith('Web form')), 'manager does not see web-form leads')
  ok((await anon('POST', '/leads', { name: 'Bot', email: 'b@example.com', website: 'spam.example' })).body.ok === true, 'honeypot submission is accepted silently')
  ok(!(await admin('GET', '/contacts')).body.some((c) => c.name === 'Bot'), 'honeypot submission stores nothing')
  ok((await anon('POST', '/leads', { name: 'No contact' })).body.ok === false, 'form without email or phone is rejected')
  await anon('POST', '/leads', { name: 'Visitor 4', phone: '1' })
  await anon('POST', '/leads', { name: 'Visitor 5', phone: '1' })
  const limited = await anon('POST', '/leads', { name: 'Visitor 6', phone: '1' })
  ok(limited.status === 429, `sixth submission in 10 minutes is rate-limited (${limited.status})`)
  const page = await fetch(`http://localhost:${PORT}/`)
  ok(page.ok, 'app page is served')

  server.kill()
  server = null

  // A public endpoint that writes data without a rate limit must fail the check.
  writeFileSync(join(app, 'app', 'api', 'open.ts'), "// crmrails:public\nimport { Hono } from 'hono'\nexport const openRoutes = new Hono().post('/', (c) => c.json({ ok: true }))\n")
  const openCheck = JSON.parse(cli('check').stdout)
  ok(openCheck.errors.some((e) => e.file === 'app/api/open.ts' && e.message.includes('no rate limit')), 'check flags a public write without rate limit')
  rmSync(join(app, 'app', 'api', 'open.ts'))

  // Data-loss guard: removing a column must not create a migration without approval.
  const schemaPath = join(app, 'app', 'db', 'crm.ts')
  const original = readFileSync(schemaPath, 'utf8')
  writeFileSync(schemaPath, original.replace("    website: text('website'),\n", ''))
  const migsBefore = readdirSync(join(app, 'drizzle')).filter((f) => f.endsWith('.sql')).length
  const refused = cli('db')
  ok(refused.status !== 0 && refused.stdout.includes('NOT created'), 'db refuses a data-deleting migration')
  ok(readdirSync(join(app, 'drizzle')).filter((f) => f.endsWith('.sql')).length === migsBefore, 'no migration file left behind')
  const afterRemoval = JSON.parse(cli('check').stdout)
  ok(afterRemoval.errors.some((e) => e.file?.endsWith('Companies.tsx')), 'removing a column flags the page that shows it')
  writeFileSync(schemaPath, original)
  ok(JSON.parse(cli('check').stdout).ok, 'reverting the schema makes check green again')
} catch (e) {
  console.error(e)
  failures++
} finally {
  server?.kill()
  if (!failures) rmSync(work, { recursive: true, force: true })
  else console.log(`app kept for inspection: ${app}`)
}

console.log(failures ? `\n${failures} failed` : '\nall passed')
process.exit(failures ? 1 : 0)
