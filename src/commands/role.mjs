// crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]... [--title <label>]
// A staff role beyond admin and manager (technician, doctor, team lead) with rights per table. The rights live in
// app/db/roles.ts; app/api/_roles.ts applies them: allow('<table>') on each router answers 403, and visibleTo asks
// rowsOf which rows the role sees (its own, all, or the rows assigned to it through a link to users).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyDir, findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { an, findTable, lit, localeKeys } from './entity.mjs'
import { addTexts, written } from '../lib/i18n.mjs'

const ROLES_DIR = join(FRAMEWORK_ROOT, 'template', 'roles')
/** Russian for the messages of template/roles (the other languages: src/locales). */
export const ROLES_RU = { 'your role has no access to this': 'У вашей роли нет доступа к этому', 'your role can only look at this': 'Ваша роль может только просматривать это' }

const USAGE = `usage: crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]... [--title <label>]
  --can requests:write      = may read and change requests; rows: the ones the person owns
  --can clients:read:all    = may look at every client, change none
  --sees requests --by assignee = rows of requests whose assignee (a ref:users field) is the person; add --can requests:write to let them change those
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

/** The table's rows as `rows` in app/db/roles.ts, from --can and --sees. */
function rightsOf(opts, config) {
  const entities = { ...(config.entities ?? {}), ...Object.fromEntries([...Object.keys(config.bookings ?? {}), ...Object.keys(config.classes ?? {})].map((b) => [b, { shared: false, fields: [], booking: true }])) }
  const rights = {}
  for (const c of opts.can) {
    if (!entities[c.table]) throw new Error(`--can ${c.table}: no entity ${c.table} (made by crmrails add entity); entities: ${Object.keys(entities).join(', ') || 'none yet'}`)
    if (rights[c.table]) throw new Error(`--can ${c.table} is given twice`)
    rights[c.table] = { can: c.can, rows: c.all ? 'all' : 'own' }
  }
  for (const s of opts.sees) {
    const ent = entities[s.table]
    if (!ent) throw new Error(`--sees ${s.table}: no entity ${s.table}; entities: ${Object.keys(entities).join(', ') || 'none yet'}`)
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
const VISIBLE = "user.role === 'admin' ? undefined : eq(ownerColumn, user.id)"
const NAV = '(!p.role || p.role === user.role)'

/** The staff API files a role must pass allow() in: entities, bookings, classes, reports, print forms and the access routes of crmrails add accounts. */
export function tableFiles(config) {
  const out = Object.keys(config.entities ?? {}).map((t) => ({ file: `app/api/${t}.ts`, table: t }))
  for (const b of Object.keys(config.bookings ?? {})) out.push({ file: `app/api/${b}.ts`, table: b })
  for (const b of Object.keys(config.classes ?? {})) out.push({ file: `app/api/${b}.ts`, table: b })
  for (const [kind, a] of Object.entries(config.accounts ?? {})) out.push({ file: `app/api/${kind}-access.ts`, table: a.record })
  // A report or a print form reads its table: a role gets it only with a right to read that table.
  for (const [name, r] of Object.entries(config.reports ?? {})) out.push({ file: `app/api/${name}Report.ts`, table: r.from })
  for (const p of Object.values(config.prints ?? {})) out.push({ file: printFile(p.table, p.template), table: p.table })
  return out
}

/** app/api/<table><Template>Print.ts of crmrails add print. */
export const printFile = (table, template) => `app/api/${table}${template.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase()).replace(/^./, (c) => c.toUpperCase())}Print.ts`

/** Put allow('<table>') after requireUser in one API file; false when the file does not have the generated line. */
export function addAllow(root, { file, table }) {
  const path = join(root, file)
  if (!existsSync(path)) return false
  let text = readFileSync(path, 'utf8')
  if (text.includes(`allow('${table}')`)) return true
  const at = ".use('*', requireUser)\n"
  if (!text.includes(at)) return false
  text = text.replace(at, `.use('*', requireUser, allow('${table}'))\n`)
  const guard = text.match(/^import .* from '\.\/_guard'\n/m)
  if (!guard) return false
  text = text.replace(guard[0], `${guard[0]}import { allow } from './_roles'\n`)
  writeFileSync(path, text)
  return true
}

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
    T.push(`test('${an(label)} gets 403 on the tables app/db/roles.ts does not give them', async () => {`)
    T.push(`  const me = as(${lit(name)})`)
    for (const t of closed) T.push(`  expect((await me.request('GET', '/${t}')).status).toBe(403)`)
    T.push(`})`)
    T.push('')
  }
  const H = [`// The ${label} role (app/db/roles.ts), called through the API. Written by \`crmrails add role\`; change it with the rights.`, `import { expect, test } from 'bun:test'`]
  const seeded = tables.filter((t) => T.some((l) => l.includes(`seed(${t}`)))
  if (seeded.length) H.push(`import { ${seeded.join(', ')} } from '../db/schema'`)
  H.push(`import { ${T.some((l) => l.includes('seed(')) ? 'as, seed' : 'as'} } from './harness'`)
  return H.join('\n') + '\n\n' + T.join('\n').trimEnd() + '\n'
}

/** The lines of one role in RIGHTS. */
function rightsBlock(name, rights) {
  const L = [`${name}: {`]
  for (const [t, r] of Object.entries(rights)) L.push(`  ${t}: { can: '${r.can}', rows: '${r.rows}' },`)
  L.push('},')
  return L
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
  if (known.includes(opts.name)) throw new Error(`role ${opts.name} exists already; change its rights in app/db/roles.ts`)
  const ownedPath = join(root, 'app', 'api', '_owned.ts')
  const ownedText = readFileSync(ownedPath, 'utf8')
  const fresh = !existsSync(join(root, 'app', 'api', '_roles.ts'))
  if (fresh && !ownedText.includes(VISIBLE)) throw new Error(`app/api/_owned.ts: visibleTo was changed, so roles cannot be wired in; make it return rowsOf(user, ownerColumn) from './_roles' in place of ${VISIBLE}, or put the file back`)

  const snap = takeSnapshot(root, `before add role ${opts.name}`)
  const out = []
  writeFileSync(authPath, authText.replace(AUTH_ROLES, `export const ROLES = [${[...known, opts.name].map((r) => `'${r}'`).join(', ')}] as const`))
  const unwired = []
  if (fresh) {
    copyDir(ROLES_DIR, root)
    writeFileSync(ownedPath, ownedText.replace(VISIBLE, 'rowsOf(user, ownerColumn)').replace(/^(import type \{ SessionUser \} from '\.\/_guard'\n)/m, `$1import { rowsOf } from './_roles'\n`))
    for (const f of tableFiles(config)) if (!addAllow(root, f)) unwired.push(f.file)
    const appPath = join(root, 'app', 'ui', 'App.tsx')
    const appText = readFileSync(appPath, 'utf8')
    if (appText.includes(NAV)) {
      writeFileSync(appPath, appText.replace(NAV, `${NAV} && pageOpens(user.role, p.path)`))
      insertAtMarker(root, { file: 'app/ui/App.tsx', marker: 'app-imports', line: "import { pageOpens } from '../db/roles'" })
    } else out.push("app/ui/App.tsx: the navigation was changed; show only pageOpens(user.role, p.path) pages (from '../db/roles') to a role")
  }
  const rolesPath = join(root, 'app', 'db', 'roles.ts')
  const rolesText = readFileSync(rolesPath, 'utf8')
  const marker = rolesText.match(/^(\s*)\/\/ crmrails:roles$/m)
  if (!marker) throw new Error('app/db/roles.ts: the // crmrails:roles marker is gone; put it back inside RIGHTS')
  writeFileSync(rolesPath, rolesText.replace(marker[0], rightsBlock(opts.name, rights).map((l) => marker[1] + l).join('\n') + '\n' + marker[0]))
  const testRel = `app/test/role-${opts.name}.test.ts`
  writeFileSync(join(root, testRel), testFile(opts.name, rights, config))
  // The role's name as people read it: --title in the app's language (Russian: only a Cyrillic one), else a TODO.
  const titled = opts.title && (written(opts.title) || config.lang !== 'ru')
  addTexts(root, { known: ROLES_RU, translated: { [opts.name]: titled ? opts.title : null } })
  const fresh2 = loadConfig(root)
  fresh2.roles = { ...(fresh2.roles ?? {}), [opts.name]: rights }
  saveConfig(root, fresh2)

  const said = Object.entries(rights).map(([t, r]) => `${t} ${r.can === 'write' ? 'read+write' : 'read'}, ${r.rows === 'own' ? 'own rows' : r.rows === 'all' ? 'all rows' : `rows where ${r.rows} is them`}`)
  const closed = Object.keys(config.entities ?? {}).filter((t) => !rights[t])
  out.unshift(
    `added role ${opts.name}: ${said.join('; ')}${closed.length ? `; 403 on ${closed.join(', ')}` : ''}`,
    `  files  app/db/roles.ts (RIGHTS: edit it to change what the role may do)${fresh ? ', app/api/_roles.ts (allow, rowsOf; wired into every router and visibleTo)' : ''}, ${testRel}`,
    `  team   an admin invites people with the role from the Team page (POST /api/users/invites with role: '${opts.name}'); the role sees only the pages of its tables`,
  )
  if (unwired.length) out.push(`  by hand: ${unwired.join(', ')} have no generated .use('*', requireUser); add allow('<table>') from ./_roles to their routers`)
  out.push(`snapshot: ${snap}`)
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
  out.push('next: bunx crmrails check, then bunx crmrails try')
  console.log(out.join('\n'))
  return 0
}
