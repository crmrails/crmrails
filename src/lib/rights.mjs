// app/rights.ts, the one table of who may do what: lines the generators add, and the upgrade of apps made before it
// (0.7 and earlier: app/db/roles.ts and app/api/_roles.ts only after the first `add role`, visibleTo open to admins).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertAtMarker } from './packs.mjs'
import { loadConfig } from './project.mjs'
import { FRAMEWORK_ROOT, TEMPLATE_DIR } from './paths.mjs'

export const RIGHTS_FILE = 'app/rights.ts'
/** The 403 messages of app/api/_rights.ts in Russian (es, de, pt, fr: src/locales); upgrade and add role put them in the dictionary. */
export const RIGHTS_RU = {
  'your role has no access to this': 'У вашей роли нет доступа к этому',
  'your role may not read this': 'Ваша роль не может просматривать это',
  'your role may not add this': 'Ваша роль не может добавлять это',
  'your role may not change this': 'Ваша роль не может изменять это',
  'your role may not delete this': 'Ваша роль не может удалять это',
  'your role may not export this': 'Ваша роль не может выгружать это',
  'your role may not hand rows to another person': 'Ваша роль не может передавать записи другому сотруднику',
}

/** `deals: { rows: 'own', can: WORK },` */
export function rightLine(table, r) {
  const parts = [`rows: '${r.rows}'`, `can: ${r.can}`]
  if (r.hide?.length) parts.push(`hide: [${r.hide.map((h) => `'${h}'`).join(', ')}]`)
  if (r.shows?.length) parts.push(`shows: [${r.shows.map((h) => `'${h}'`).join(', ')}]`)
  return `${table}: { ${parts.join(', ')} },`
}

/** What a manager may do with a table a generator made: their own rows of an owned table, every row of a shared one; rows of an --assign table they may hand to a colleague. */
export function managerRight({ shared = false, ledger = false, assign = false, rows, can } = {}) {
  return { rows: rows ?? (shared ? 'all' : 'own'), can: can ?? (ledger ? 'ADD' : assign ? 'EVERYTHING' : 'WORK') }
}

const text = (root) => readFileSync(join(root, RIGHTS_FILE), 'utf8')

/** Whether the manager's block of app/rights.ts (from `manager: {` to its marker) has a line for `table`. */
function hasLine(root, marker, table) {
  const t = text(root)
  const end = t.indexOf(`// crmrails:${marker}`)
  const start = t.lastIndexOf(`${marker.replace(/^rights-/, '')}: {`, end)
  if (end < 0 || start < 0) return false
  return new RegExp(`\\n\\s*${table}\\s*:`).test(t.slice(start, end))
}

/** The manager's line for a new table; nothing when the app has no app/rights.ts or the line is there. Returns whether it wrote. */
export function addTableRight(root, table, opts = {}) {
  if (!existsSync(join(root, RIGHTS_FILE)) || hasLine(root, 'rights-manager', table)) return false
  return insertAtMarker(root, { file: RIGHTS_FILE, marker: 'rights-manager', line: rightLine(table, managerRight(opts)) })
}

/** A column whose values are unique across every owner on purpose: GLOBAL_UNIQUE in app/rights.ts (when it has the list). */
export function addGlobalUnique(root, column) {
  if (!existsSync(join(root, RIGHTS_FILE)) || !text(root).includes('// crmrails:global-unique') || text(root).includes(`'${column}',`)) return false
  return insertAtMarker(root, { file: RIGHTS_FILE, marker: 'global-unique', line: `'${column}',` })
}

/** The tables in OWNER_STAYS of app/rights.ts: their rows keep their owner when the row they belong to changes hands. */
export function ownerStays(root) {
  if (!existsSync(join(root, RIGHTS_FILE))) return []
  const m = /export const OWNER_STAYS\b[^=]*=\s*\[([\s\S]*?)\]/.exec(text(root))
  if (!m) return []
  return [...m[1].replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '').matchAll(/(['"`])([^'"`]+)\1/g)].map((x) => x[2])
}

/** A role's block: { table: { rows, can } } with can a list name (WORK, LOOK, ADD) or an array literal. */
export function addRoleRights(root, role, rights) {
  const t = text(root)
  if (new RegExp(`\\n\\s*${role}\\s*:\\s*\\{`).test(t)) throw new Error(`app/rights.ts has ${role} already; change its rights there`)
  const lines = [`${role}: {`, ...Object.entries(rights).map(([table, r]) => `  ${rightLine(table, r)}`), `},`]
  const marker = t.match(/^([ \t]*)\/\/ crmrails:rights$/m)
  if (!marker) throw new Error('app/rights.ts: the // crmrails:rights marker is gone; put it back at the end of RIGHTS')
  writeFileSync(join(root, RIGHTS_FILE), t.slice(0, marker.index) + lines.map((l) => marker[1] + l).join('\n') + '\n' + t.slice(marker.index))
}

/** An account kind: the record it belongs to and what it sees (rows = the link column to the record). */
export function addAccountRights(root, kind, record, rights) {
  if (!existsSync(join(root, RIGHTS_FILE))) return false
  const t = text(root)
  if (new RegExp(`\\n\\s*${kind}\\s*:\\s*\\{ record:`).test(t)) return false
  const body = Object.entries(rights).map(([table, r]) => rightLine(table, r).replace(/,$/, '')).join(', ')
  return insertAtMarker(root, { file: RIGHTS_FILE, marker: 'account-rights', line: `${kind}: { record: '${record}', rights: { ${body} } },` })
}

/** What an account kind of crmrails.json sees: its record (rows: 'id'), --sees tables by their link, --reads tables whole. */
export function accountRights(a) {
  const rights = { [a.record]: { rows: 'id', can: 'LOOK' } }
  for (const s of a.sees ?? []) rights[s.table] = { rows: s.by, can: s.create ? 'ADD' : 'LOOK' }
  for (const t of a.reads ?? []) rights[t] = { rows: 'all', can: "['read']" }
  return rights
}

/** The router file of each table a staff role reaches through allow('<table>'). */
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
  let t = readFileSync(path, 'utf8')
  if (t.includes(`allow('${table}')`)) {
    // 0.7 apps import it from ./_roles; app/api/_rights.ts has it now.
    if (t.includes("import { allow } from './_roles'")) writeFileSync(path, t.replace("import { allow } from './_roles'", "import { allow } from './_rights'"))
    return true
  }
  const at = ".use('*', requireUser)\n"
  if (!t.includes(at)) return false
  t = t.replace(at, `.use('*', requireUser, allow('${table}'))\n`)
  const guard = t.match(/^import .* from '\.\/_guard'\n/m)
  if (!guard) return false
  t = t.replace(guard[0], `${guard[0]}import { allow } from './_rights'\n`)
  writeFileSync(path, t)
  return true
}

const OLD_VISIBLE = "user.role === 'admin' ? undefined : eq(ownerColumn, user.id)"
const OLD_BULK = /if \(user\.role !== 'admin'\) throw new HTTPException\(403, \{ message: 'only an admin hands rows to another person' \}\)/

/** RIGHTS of a 0.7 app/db/roles.ts: { role: { table: { can: 'read'|'write', rows } } }, read from its lines. */
function legacyRoles(root, config) {
  const path = join(root, 'app', 'db', 'roles.ts')
  const out = {}
  if (existsSync(path)) {
    let role = null
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const open = line.match(/^ {2}(\w+): \{$/)
      if (open) role = open[1]
      const right = role && line.match(/^ {4}(\w+): \{ can: '(read|write)', rows: '([\w]+)' \},?$/)
      if (right) (out[role] ??= {})[right[1]] = { can: right[2], rows: right[3] }
      if (/^ {2}\},?$/.test(line)) role = null
    }
  }
  for (const [role, given] of Object.entries(config.roles ?? {})) if (!out[role]) out[role] = given
  return out
}

/**
 * Apps made before app/rights.ts: write it from crmrails.json (and app/db/roles.ts), and wire it in where the code is
 * still as crmrails wrote it. Returns what changed and what is left to do by hand.
 */
export function ensureRights(root) {
  const api = join(root, 'app', 'api')
  if (existsSync(join(root, RIGHTS_FILE)) || !existsSync(join(api, '_owned.ts')) || !existsSync(join(root, 'app', 'db', 'auth.ts'))) return { changed: [], byHand: [] }
  const config = loadConfig(root)
  const changed = []
  const byHand = []
  copyFileSync(join(TEMPLATE_DIR, 'app', 'rights.ts'), join(root, RIGHTS_FILE))
  copyFileSync(join(TEMPLATE_DIR, 'app', 'api', '_rights.ts'), join(api, '_rights.ts'))
  changed.push(RIGHTS_FILE, 'app/api/_rights.ts')
  for (const [t, e] of Object.entries(config.entities ?? {})) addTableRight(root, t, { shared: e.shared, ledger: e.ledger, assign: e.assign })
  for (const b of [...Object.keys(config.bookings ?? {}), ...Object.keys(config.classes ?? {})]) addTableRight(root, b, { shared: true })
  // Tables of the framework that are read through visibleTo: the activity log (by userId), payments, saved views.
  const dbText = (f) => (existsSync(join(root, 'app', 'db', f)) ? readFileSync(join(root, 'app', 'db', f), 'utf8') : '')
  if (dbText('activity.ts').includes('export const activities')) addTableRight(root, 'activities', { rows: 'own', can: 'LOOK' })
  if (dbText('payments.ts').includes('export const payments')) addTableRight(root, 'payments', { rows: 'own', can: 'WORK' })
  if (dbText('views.ts').includes('export const savedViews')) addTableRight(root, 'savedViews', { rows: 'own', can: 'WORK' })
  for (const [role, given] of Object.entries(legacyRoles(root, config))) {
    const rights = Object.fromEntries(Object.entries(given).map(([t, r]) => [t, { rows: r.rows, can: r.can === 'write' ? 'WORK' : 'LOOK' }]))
    addRoleRights(root, role, rights)
  }
  for (const [kind, a] of Object.entries(config.accounts ?? {})) addAccountRights(root, kind, a.record, accountRights(a))
  // visibleTo: through rowsOf, whether it read RIGHTS before (0.7 roles) or was open to admins only.
  const ownedPath = join(api, '_owned.ts')
  const owned = readFileSync(ownedPath, 'utf8')
  if (owned.includes("import { rowsOf } from './_roles'")) writeFileSync(ownedPath, owned.replace("import { rowsOf } from './_roles'", "import { rowsOf } from './_rights'"))
  else if (owned.includes(OLD_VISIBLE)) writeFileSync(ownedPath, owned.replace(OLD_VISIBLE, 'rowsOf(user, ownerColumn)').replace(/^(import type \{ SessionUser \} from '\.\/_guard'\n)/m, `$1import { rowsOf } from './_rights'\n`))
  else if (!owned.includes('rowsOf(')) byHand.push("app/api/_owned.ts: visibleTo was changed by hand; make it return rowsOf(user, ownerColumn) from './_rights' (keep any organization filter around it)")
  if (owned !== readFileSync(ownedPath, 'utf8')) changed.push('app/api/_owned.ts (visibleTo reads app/rights.ts)')
  // 0.7 role files: their names stay importable.
  const rolesApi = join(api, '_roles.ts')
  if (existsSync(rolesApi)) {
    writeFileSync(rolesApi, "// Moved to ./_rights (app/rights.ts is the one table of rights).\nexport { allow, rowsOf } from './_rights'\n")
    changed.push('app/api/_roles.ts (now ./_rights)')
  }
  const rolesDb = join(root, 'app', 'db', 'roles.ts')
  if (existsSync(rolesDb)) {
    writeFileSync(rolesDb, "// Moved to app/rights.ts (the one table of rights).\nexport { RIGHTS, pageOpens } from '../rights'\n")
    changed.push('app/db/roles.ts (now app/rights.ts)')
  }
  const exportPath = join(api, '_export.ts')
  if (existsSync(exportPath)) {
    const ex = readFileSync(exportPath, 'utf8')
    const sig = 'export function sendTable<T>(c: Context, format: ExportFormat, name: string, rows: T[], columns: ExportColumn<T>[]): Response {\n'
    if (!ex.includes('hiddenFields') && ex.includes(sig) && ex.includes("import type { Context } from 'hono'\n")) {
      writeFileSync(exportPath, ex.replace("import type { Context } from 'hono'\n", "import type { Context } from 'hono'\nimport { hiddenFields, strip } from './_rights'\n").replace(sig, `${sig}  const hide = hiddenFields(c.req.raw)\n  if (hide.length) rows = rows.map((r) => strip(r, hide) as T)\n`))
      changed.push('app/api/_export.ts (exports leave out hidden fields)')
    }
  }
  for (const f of tableFiles(config)) {
    if (!addAllow(root, f)) {
      if (existsSync(join(root, f.file))) byHand.push(`${f.file}: add allow('${f.table}') from ./_rights after requireUser`)
      continue
    }
    const path = join(root, f.file)
    const t = readFileSync(path, 'utf8')
    if (OLD_BULK.test(t)) {
      writeFileSync(path, t.replace(OLD_BULK, `if (!can(user, '${f.table}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`).replace("import { allow } from './_rights'", "import { allow, can } from './_rights'"))
    }
  }
  changed.push('allow() on every table router')
  return { changed, byHand }
}

export const RIGHTS_TOPIC = join(FRAMEWORK_ROOT, 'src', 'rules', 'topics', 'rights.md')
