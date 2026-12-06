// crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]... [--title <label>]
// A staff role beyond admin and manager (technician, doctor, team lead) with rights per table. The rights are lines in
// app/rights.ts (the one table of rights); app/api/_rights.ts applies them: allow('<table>') on each router answers 403,
// and visibleTo asks rowsOf which rows the role sees (its own, all, or the rows assigned to it through a link to users).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addAllow, addRoleRights, ensureRights, printFile, RIGHTS_RU, tableFiles } from '../lib/rights.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { an, findTable, lit, localeKeys } from './entity.mjs'
import { ensureImport } from './total.mjs'
import { addTexts, written } from '../lib/i18n.mjs'

const USAGE = `usage: crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]... [--title <label>]
  --can requests:write      = may read and change requests; rows: the ones the person owns
  --can clients:read:all    = may look at every client, change none
  --sees requests --by assignee = rows of requests whose assignee (a ref:users field) is the person; add --can requests:write to let them change those
  --can appointments:write  = bookings (add booking): those of the resource linked to the person's account; :all = every booking (the front desk)
  example: crmrails add role technician --sees requests --by assignee --can requests:write --can clients:read:all`

function parseArgs(argv) {
  const out = { name: null, can: [], sees: [], title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)(?:=(.*))?$/)
    if (!opt) {
      if (out.name) throw new Error(`unexpected "${a}"\n${USAGE}`)
      out.name = a
      continue
    }
    const value = opt[2] ?? argv[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${opt[1]} needs a value\n${USAGE}`)
    if (opt[1] === 'can') {
      const m = value.match(/^([a-z][a-zA-Z0-9]*):(read|write)(:all)?$/)
      if (!m) throw new Error(`--can ${value}: write <table>:read or <table>:write, with :all for every row (e.g. --can clients:read:all)`)
      out.can.push({ table: m[1], can: m[2], all: !!m[3] })
    } else if (opt[1] === 'sees') out.sees.push({ table: value, by: null })
    else if (opt[1] === 'by') {
      if (!out.sees.length || out.sees.at(-1).by) throw new Error('--by goes right after --sees <table>: --sees requests --by assignee')
      out.sees.at(-1).by = value
    } else if (opt[1] === 'title') out.title = value
    else throw new Error(`unknown option --${opt[1]}\n${USAGE}`)
  }
  if (!out.name) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*$/.test(out.name)) throw new Error(`"${out.name}": a role name is one word in camelCase letters, e.g. technician, teamLead`)
  if (out.name === 'admin' || out.name === 'manager') throw new Error(`${out.name} is a built-in role; pick another name`)
  if (!out.can.length && !out.sees.length) throw new Error(`a role with no rights sees nothing; give it tables:\n${USAGE}`)
  return out
}

/** The rule of ROW_RULES (app/api/_rights.ts) for the bookings of the resource linked to the person (add booking with a user link). */
export const bookingRule = (b) => `my${b.charAt(0).toUpperCase()}${b.slice(1)}`

/** Bookings (crmrails add booking) have no owner: every booking (the front desk), or those of the resource linked to the person. */
function bookingRows(config, b, flag) {
  const B = config.bookings[b]
  if (!B.userField) throw new Error(`${flag}: a role sees either every booking (--can ${b}:read:all or ${b}:write:all, the front desk) or the bookings of the ${config.entities?.[B.resource]?.singular ?? B.resource} linked to their account; ${B.resource} has no link to accounts (a user:ref:users field), so give it every booking`)
  return bookingRule(b)
}

/** ROW_RULES line for bookingRule(b): bookings whose resource row links to the person's account. */
function bookingRuleLine(config, b) {
  const B = config.bookings[b]
  const R = B.resource
  const key = `${config.entities?.[R]?.singular ?? R.replace(/s$/, '')}Id`
  return `${bookingRule(b)}: (user) => inArray(schema.${b}.${key}, db.select({ id: schema.${R}.id }).from(schema.${R}).where(eq(schema.${R}.${B.userField}, user.id))),`
}

/** The role's rights per table for app/rights.ts, from --can and --sees. */
function rightsOf(opts, config) {
  const entities = { ...(config.entities ?? {}), ...Object.fromEntries([...Object.keys(config.bookings ?? {}), ...Object.keys(config.classes ?? {})].map((b) => [b, { shared: false, fields: [], booking: true }])) }
  const bookings = config.bookings ?? {}
  const rights = {}
  for (const c of opts.can) {
    if (!entities[c.table]) throw new Error(`--can ${c.table}: no entity ${c.table} (made by crmrails add entity); entities: ${Object.keys(entities).join(', ') || 'none yet'}`)
    if (rights[c.table]) throw new Error(`--can ${c.table} is given twice`)
    rights[c.table] = { can: c.can, rows: c.all ? 'all' : bookings[c.table] ? bookingRows(config, c.table, `--can ${c.table}:${c.can}`) : 'own' }
  }
  for (const s of opts.sees) {
    const ent = entities[s.table]
    if (!ent) throw new Error(`--sees ${s.table}: no entity ${s.table}; entities: ${Object.keys(entities).join(', ') || 'none yet'}`)
    if (bookings[s.table]) {
      if (rights[s.table]?.rows === 'all') throw new Error(`--sees ${s.table} and --can ${s.table}:…:all: the role sees either every booking or those of its own ${bookings[s.table].resource}, not both`)
      rights[s.table] = { can: rights[s.table]?.can ?? 'read', rows: bookingRows(config, s.table, `--sees ${s.table}`) }
      continue
    }
    if (ent.shared) throw new Error(`--sees ${s.table}: ${s.table} is shared, so everyone who may read it sees every row; --sees is for owned tables`)
    const people = (ent.fields ?? []).filter((f) => f.ref === 'users')
    if (!s.by) {
      if (people.length !== 1) throw new Error(`--sees ${s.table}: say which link to users decides it, --by <field>${people.length ? ` (${people.map((f) => f.name).join(', ')})` : `; ${s.table} has none: add a field like assignee:ref:users first`}`)
      s.by = people[0].name
    }
    const f = people.find((x) => x.name === s.by || x.key === s.by)
    if (!f) throw new Error(`--sees ${s.table} --by ${s.by}: ${s.table} has no field ${s.by} that links to users (e.g. assignee:ref:users)${people.length ? `; it has ${people.map((x) => x.name).join(', ')}` : ''}`)
    if (rights[s.table]?.rows === 'all') throw new Error(`--sees ${s.table} and --can ${s.table}:…:all: the role sees either every row or the rows assigned to it, not both`)
    rights[s.table] = { can: rights[s.table]?.can ?? 'read', rows: f.key }
  }
  return rights
}

const AUTH_ROLES = /export const ROLES = \[([^\]]*)\] as const/
const NAV = '(!p.role || p.role === user.role)'

export { addAllow, printFile, tableFiles }

/** The test of a role: rows it may not see answer 404 or stay out of lists, tables it may not touch answer 403. */
function testFile(name, rights, config) {
  const T = []
  const tables = []
  const label = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  for (const [table, r] of Object.entries(rights)) {
    if (!config.entities?.[table]) continue
    tables.push(table)
    const owned = !config.entities[table].shared
    if (owned && r.rows !== 'own' && r.rows !== 'all') {
      T.push(`test('${an(label)} sees the ${table} assigned to them and no others', async () => {`)
      T.push(`  const me = as(${lit(name)})`)
      T.push(`  const mine = seed(${table}, { ${r.rows}: me.user.id })`)
      T.push(`  const other = seed(${table})`)
      T.push(`  const ids = (await me.request('GET', '/${table}?limit=500')).body.rows.map((r: { id: number }) => r.id)`)
      T.push(`  expect(ids).toContain(mine.id)`)
      T.push(`  expect(ids).not.toContain(other.id)`)
      T.push(`  expect((await me.request('GET', \`/${table}/\${other.id}\`)).status).toBe(404)`)
      T.push(`})`)
      T.push('')
    } else if (owned) {
      T.push(`test('${an(label)} ${r.rows === 'all' ? 'sees every row of' : 'sees only their own rows of'} ${table}', async () => {`)
      T.push(`  const me = as(${lit(name)})`)
      T.push(`  const other = seed(${table})`)
      T.push(`  expect((await me.request('GET', \`/${table}/\${other.id}\`)).status).toBe(${r.rows === 'all' ? 200 : 404})`)
      T.push(`})`)
      T.push('')
    }
    if (r.can === 'read') {
      T.push(`test('${an(label)} may look at ${table} but not change them', async () => {`)
      T.push(`  const me = as(${lit(name)})`)
      T.push(`  const row = seed(${table})`)
      T.push(`  expect((await me.request('POST', '/${table}', {})).status).toBe(403)`)
      T.push(`  expect((await me.request('PATCH', \`/${table}/\${row.id}\`, {})).status).toBe(403)`)
      T.push(`  expect((await me.request('DELETE', \`/${table}/\${row.id}\`)).status).toBe(403)`)
      T.push(`})`)
      T.push('')
    }
  }
  const closed = Object.keys(config.entities ?? {}).filter((t) => !rights[t])
  if (closed.length) {
    T.push(`test('${an(label)} gets 403 on the tables app/rights.ts does not give them', async () => {`)
    T.push(`  const me = as(${lit(name)})`)
    for (const t of closed) T.push(`  expect((await me.request('GET', '/${t}')).status).toBe(403)`)
    T.push(`})`)
    T.push('')
  }
  const H = [`// The ${label} role (app/rights.ts), called through the API. Written by \`crmrails add role\`; change it with the rights.`, `import { expect, test } from 'bun:test'`]
  const seeded = tables.filter((t) => T.some((l) => l.includes(`seed(${t}`)))
  if (seeded.length) H.push(`import { ${seeded.join(', ')} } from '../db/schema'`)
  H.push(`import { ${T.some((l) => l.includes('seed(')) ? 'as, seed' : 'as'} } from './harness'`)
  return H.join('\n') + '\n\n' + T.join('\n').trimEnd() + '\n'
}

export async function addRole(argv, { root = findRoot() } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  const rights = rightsOf(opts, config)
  for (const t of Object.keys(rights)) if (!findTable(root, t)) throw new Error(`there is no table ${t} in app/db; run crmrails add entity first`)
  const authPath = join(root, 'app', 'db', 'auth.ts')
  const authText = readFileSync(authPath, 'utf8')
  const roles = authText.match(AUTH_ROLES)
  if (!roles) throw new Error("app/db/auth.ts has no `export const ROLES = [...] as const`; put it back, then run this again")
  const known = [...roles[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  if (known.includes(opts.name)) throw new Error(`role ${opts.name} exists already; change its rights in app/rights.ts`)
  const upgraded = ensureRights(root)
  if (upgraded.byHand.length) throw new Error(`this app predates app/rights.ts and needs a hand first:\n  ${upgraded.byHand.join('\n  ')}`)
  const fresh = !loadConfig(root).roles || !Object.keys(loadConfig(root).roles).length

  const snap = takeSnapshot(root, `before add role ${opts.name}`)
  const out = []
  writeFileSync(authPath, authText.replace(AUTH_ROLES, `export const ROLES = [${[...known, opts.name].map((r) => `'${r}'`).join(', ')}] as const`))
  addRoleRights(root, opts.name, Object.fromEntries(Object.entries(rights).map(([t, r]) => [t, { rows: r.rows, can: r.can === 'write' ? 'WORK' : 'LOOK' }])))
  // Bookings of the resource linked to the person: a rule in ROW_RULES that app/rights.ts names (ownRows reads the same link).
  for (const [t, r] of Object.entries(rights)) {
    if (!config.bookings?.[t] || r.rows !== bookingRule(t)) continue
    const rulesPath = join(root, 'app', 'api', '_rights.ts')
    if (!readFileSync(rulesPath, 'utf8').includes(`${r.rows}: (user)`)) {
      insertAtMarker(root, { file: 'app/api/_rights.ts', marker: 'row-rules', line: `// ${t} whose ${config.bookings[t].resource} row links to the person's account (crmrails add role)` })
      insertAtMarker(root, { file: 'app/api/_rights.ts', marker: 'row-rules', line: bookingRuleLine(config, t) })
      writeFileSync(rulesPath, ensureImport(ensureImport(readFileSync(rulesPath, 'utf8'), ['eq', 'inArray'], 'drizzle-orm'), ['db'], '../db/client'))
    }
  }
  const unwired = []
  for (const f of tableFiles(config)) if (!addAllow(root, f) && existsSync(join(root, f.file))) unwired.push(f.file)
  const appPath = join(root, 'app', 'ui', 'App.tsx')
  const appText = readFileSync(appPath, 'utf8')
  if (appText.includes(NAV)) {
    writeFileSync(appPath, appText.replace(NAV, `${NAV} && pageOpens(user.role, p.path)`))
    insertAtMarker(root, { file: 'app/ui/App.tsx', marker: 'app-imports', line: "import { pageOpens } from '../rights'" })
  } else if (!appText.includes('pageOpens(')) out.push("app/ui/App.tsx: the navigation was changed; show only pageOpens(user.role, p.path) pages (from '../rights') to a role")
  const testRel = `app/test/role-${opts.name}.test.ts`
  writeFileSync(join(root, testRel), testFile(opts.name, rights, config))
  // The role's name as people read it: --title in the app's language (Russian: only a Cyrillic one), else a TODO.
  const titled = opts.title && (written(opts.title) || config.lang !== 'ru')
  addTexts(root, { known: RIGHTS_RU, translated: { [opts.name]: titled ? opts.title : null } })
  const fresh2 = loadConfig(root)
  fresh2.roles = { ...(fresh2.roles ?? {}), [opts.name]: rights }
  saveConfig(root, fresh2)

  const said = Object.entries(rights).map(([t, r]) => `${t} ${r.can === 'write' ? 'read+write' : 'read'}, ${r.rows === 'own' ? 'own rows' : r.rows === 'all' ? 'all rows' : config.bookings?.[t] ? `those of the ${config.bookings[t].resource} row linked to them (ROW_RULES.${r.rows})` : `rows where ${r.rows} is them`}`)
  const closed = Object.keys(config.entities ?? {}).filter((t) => !rights[t])
  out.unshift(
    `added role ${opts.name}: ${said.join('; ')}${closed.length ? `; 403 on ${closed.join(', ')}` : ''}`,
    `  files  app/rights.ts (RIGHTS: change what the role may do there, and only there)${fresh ? '; allow() from app/api/_rights.ts is on every table router' : ''}, ${testRel}`,
    `  team   an admin invites people with the role from the Team page (POST /api/users/invites with role: '${opts.name}'); the role sees only the pages of its tables`,
  )
  if (unwired.length) out.push(`  by hand: ${unwired.join(', ')} have no generated .use('*', requireUser); add allow('<table>') from ./_rights to their routers`)
  out.push(`snapshot: ${snap}`)
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
  out.push('next: bunx crmrails check, then bunx crmrails try')
  console.log(out.join('\n'))
  return 0
}
