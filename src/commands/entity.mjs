// crmrails add entity <plural> [field:type[!][,unique][=Label] ...] [--parent <table>] [--shared] [--ledger] [--kanban] [--flow ...]
// Writes plain Drizzle/Hono/React files (and a test) for a new kind of record and wires them in at the markers.
// What it wrote is recorded in crmrails.json ("entities"), so `crmrails add form` knows the fields.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyDir, findRoot, listFiles, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { ACTIVITY_DIR, TENANTS_DIR } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { EXTERNAL_COLUMNS, EXTERNAL_COMMENT, externalIndex } from './external.mjs'

const USAGE = `usage: crmrails add entity <plural> [name:type[:required][:unique][:label=Text] ...] [--parent <table>] [--shared] [--ledger [--signed a,b]] [--external]
                                    [--kanban] [--flow a:b,c/b:c] [--singular <name>] [--title <label>] [--singular-title <label>]
  types: text email int money date datetime bool enum:a,b status:a,b,c ref:<table>
  status:a,b,c  = starts at a, changed by PATCH; --flow lists the allowed moves (a:b,c = from a to b or c); --kanban shows the list as lanes
  --external    = externalSource/externalId columns for crmrails import (updates rows it imported before)
  ref:<table>   = optional link (set null when the row goes); ref:<table>:required = required link (delete refused)
  example: crmrails add entity deals title:text:required amount:money stage:status:new,won,lost contact:ref:contacts --kanban --flow new:won,lost
  (the older form title:text! stage:status(new|won) contact:ref(contacts) still works inside quotes)`

const RESERVED = new Set(['id', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')

export function singularOf(plural) {
  if (/ies$/.test(plural)) return plural.slice(0, -3) + 'y'
  if (/(sses|xes|zes|ches|shes)$/.test(plural)) return plural.slice(0, -2)
  if (/s$/.test(plural) && !/ss$/.test(plural)) return plural.slice(0, -1)
  return plural
}

const TYPES = ['text', 'email', 'int', 'money', 'datetime', 'date', 'bool', 'enum', 'status', 'ref']
const FIELD_HELP = 'write name:type[:required][:unique][:label=Text], e.g. make:text:required:label=Марка price:money stage:status:new,won,lost company:ref:companies:required'

/**
 * The shell-safe form (no quoting needed in bash or zsh), the one the docs use:
 *   make:text:required:label=Марка   vin:text:required:unique   stage:status:new,won,lost   client:ref:clients:required
 * The older form still works when quoted: make:text!=Марка  vin:text!,unique  stage:status(new|won)  client:ref(clients)!
 * Returns the parts of the older form: [name, type, values or table, required, unique, label].
 */
function readFieldSpec(spec) {
  const old = spec.match(/^([a-z][a-zA-Z0-9]*):(text|email|int|money|datetime|date|bool|enum\(([^)]*)\)|status\(([^)]*)\)|ref\(([a-z][a-zA-Z0-9]*)\))(!?)(,unique)?(?:=([\s\S]+))?$/)
  if (old) {
    const [, name, rawType, enumList, statusList, refTable, bang, uniq, label] = old
    const type = rawType.replace(/\(.*$/, '')
    return { name, type, list: type === 'enum' ? enumList.split('|') : type === 'status' ? statusList.split('|') : [], refTable: refTable ?? null, required: bang === '!', unique: !!uniq, label }
  }
  const parts = spec.split(':')
  const [name, type] = parts
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name ?? '') || !TYPES.includes(type)) throw new Error(`cannot read field "${spec}"; ${FIELD_HELP}`)
  const out = { name, type, list: [], refTable: null, required: false, unique: false, label: undefined }
  let i = 2
  if (type === 'enum' || type === 'status') {
    if (!parts[i]) throw new Error(`"${spec}": list the values after ${type}:, separated by commas, e.g. ${name}:${type}:new,won,lost`)
    out.list = parts[i++].split(',')
  } else if (type === 'ref') {
    if (!/^[a-z][a-zA-Z0-9]*$/.test(parts[i] ?? '')) throw new Error(`"${spec}": name the table after ref:, e.g. ${name}:ref:clients`)
    out.refTable = parts[i++]
  }
  for (; i < parts.length; i++) {
    const p = parts[i]
    if (p === 'required') out.required = true
    else if (p === 'unique') out.unique = true
    else if (p.startsWith('label=')) {
      // The label is the rest of the spec, colons included.
      out.label = [p.slice(6), ...parts.slice(i + 1)].join(':')
      break
    } else throw new Error(`"${spec}": unknown "${p}"; after the type come required, unique or label=Text`)
  }
  return out
}

/** "make:text:required" (or "make:text!") → { name: 'make', type: 'text', required: true, key: 'make', column: 'make' }; ":unique" and ":label=VIN" add unique and label. */
export function parseField(spec) {
  const { name, type, list, refTable, required, unique: uniq, label } = readFieldSpec(spec)
  const values = list
  if ((type === 'enum' || type === 'status') && (values.length === 0 || values.some((v) => !/^[A-Za-z0-9_ -]+$/.test(v.trim())))) {
    throw new Error(`${type} values for "${name}" must be letters, digits, space, _ or -`)
  }
  const key = type === 'money' ? `${name}Cents` : type === 'ref' ? `${name}Id` : name
  if (RESERVED.has(key)) throw new Error(`"${name}" is added automatically; pick another field name`)
  if (uniq && (type === 'bool' || type === 'status' || type === 'ref')) throw new Error(`"${name}": a ${type} field cannot be unique`)
  if (label !== undefined && !label.trim()) throw new Error(`"${name}": the label after = is empty`)
  return {
    name,
    type,
    values: values.map((v) => v.trim()),
    // A status always has a value (the first one until it is moved).
    required: type === 'status' ? true : required,
    unique: !!uniq,
    label: label?.trim() ?? null,
    key,
    column: snake(key),
    refTable: refTable ?? null,
  }
}

/** "lead:qualified,lost/qualified:won" (or "lead>qualified,lost qualified>won") → { lead: ['qualified', 'lost'], qualified: ['won'] }; every value gets a key. */
export function parseFlow(text, values) {
  const flow = Object.fromEntries(values.map((v) => [v, []]))
  for (const step of text.split(/[\s;/]+/).filter(Boolean)) {
    const m = step.match(/^([^>:]+)[>:](.+)$/)
    if (!m) throw new Error(`--flow: cannot read "${step}"; write from:to1,to2, steps separated by /, e.g. --flow new:won,lost/won:lost`)
    const [from, to] = [m[1], m[2].split(',').filter(Boolean)]
    for (const v of [from, ...to]) if (!values.includes(v)) throw new Error(`--flow: "${v}" is not one of ${values.join(', ')}`)
    flow[from] = [...new Set([...flow[from], ...to.filter((v) => v !== from)])]
  }
  return flow
}

function parseArgs(argv) {
  const out = { plural: null, fields: [], parent: null, shared: false, singular: null, ledger: false, signed: [], title: null, singularTitle: null, kanban: false, flow: null, external: false }
  const value = (a, i, name) => (a.includes('=') ? [a.slice(name.length + 3), i] : [argv[i + 1], i + 1])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      if (!out.plural) out.plural = a
      else out.fields.push(parseField(a))
      continue
    }
    if (opt === 'ledger') out.ledger = true
    else if (opt === 'shared') out.shared = true
    else if (opt === 'kanban') out.kanban = true
    else if (opt === 'external') out.external = true
    else if (['signed', 'title', 'singular-title', 'parent', 'singular', 'flow'].includes(opt)) {
      let v
      ;[v, i] = value(a, i, opt)
      if (opt === 'signed') out.signed = (v ?? '').split(',').filter(Boolean)
      else if (opt === 'singular-title') out.singularTitle = v
      else out[opt] = v
    } else throw new Error(`unknown option ${a}\n${USAGE}`)
  }
  if (!out.plural) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*s$/.test(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. cars, invoices, serviceOrders`)
  if (out.parent !== null && !/^[a-z][a-zA-Z0-9]*$/.test(out.parent ?? '')) throw new Error(`--parent needs a table name, e.g. --parent contacts`)
  for (const n of out.signed) if (!out.fields.some((f) => f.name === n)) throw new Error(`--signed ${n}: there is no field "${n}"`)
  if (out.signed.length && !out.ledger) throw new Error('--signed only makes sense with --ledger')
  if (out.title !== null && !out.title?.trim()) throw new Error('--title needs a label, e.g. --title Автомобили')
  if (out.singularTitle !== null && !out.singularTitle?.trim()) throw new Error('--singular-title needs a label, e.g. --singular-title Автомобиль')
  const statuses = out.fields.filter((f) => f.type === 'status')
  if (statuses.length > 1) throw new Error('one status field per entity; use enum:a,b for the others')
  if (statuses.length && out.ledger) throw new Error('a --ledger row never changes, so it cannot have a status; drop one of them')
  if (out.kanban && !statuses.length) throw new Error('--kanban needs a status field, e.g. stage:status:new,won,lost')
  if (out.flow !== null) {
    if (!statuses.length) throw new Error('--flow needs a status field, e.g. stage:status:new,won,lost')
    out.flow = parseFlow(out.flow ?? '', statuses[0].values)
  }
  return out
}

/** Find `export const <name> = sqliteTable(` in app/db/*.ts. */
export function findTable(root, name) {
  const dir = join(root, 'app', 'db')
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(join(dir, f), 'utf8')
    const at = text.search(new RegExp(`export const ${name}\\s*=\\s*sqliteTable\\(`))
    if (at >= 0) {
      const block = text.slice(at, at + 3000)
      const end = block.search(/\n\)/)
      return { file: f.replace(/\.ts$/, ''), text: end > 0 ? block.slice(0, end) : block }
    }
  }
  return null
}

// ---------------------------------------------------------------------------- templates

/** A JS string literal in single quotes. */
export const lit = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
/** t('...') for text people see (app/i18n.ts). */
export const tr = (s) => `t(${lit(s)})`
/** What people see for a field: its =Label, or the field name in English words. */
export const labelOf = (f) => f.label ?? pascal(words(f.name))

/** Names from `candidates` that the generated code uses (so imports list only what is needed). */
export const used = (code, candidates) => candidates.filter((n) => new RegExp(`(^|[^\\w.$']|\\.\\.\\.)${n.replace('$', '\\$')}\\b`).test(code))

const isChoice = (f) => f.type === 'enum' || f.type === 'status'

function dbFile(e) {
  const lines = []
  for (const f of e.fields.filter(isChoice)) {
    lines.push(`export const ${f.constName} = [${f.values.map((v) => lit(v)).join(', ')}] as const`)
  }
  if (e.flow) {
    const S = e.status
    lines.push(`/** Where each ${words(S.name)} may move next; crmrails check runs the test that a move outside this answers 409. */`)
    lines.push(`export const ${S.constName}_FLOW: Record<(typeof ${S.constName})[number], readonly (typeof ${S.constName})[number][]> = {`)
    for (const v of S.values) lines.push(`  ${/^[A-Za-z_$][\w$]*$/.test(v) ? v : lit(v)}: [${e.flow[v].map(lit).join(', ')}],`)
    lines.push(`}`)
  }
  if (lines.length) lines.push('')
  lines.push(`export const ${e.plural} = sqliteTable(`)
  lines.push(`  '${e.sql}',`)
  lines.push(`  {`)
  lines.push(`    id: integer('id').primaryKey({ autoIncrement: true }),`)
  for (const f of e.fields) {
    const nn = f.required ? '.notNull()' : ''
    if (f.type === 'ref') {
      const L = f.link
      lines.push(`    ${f.key}: integer('${f.column}')${nn}.references(() => ${L.table}.id, { onDelete: '${f.required ? 'restrict' : 'set null'}' }),`)
      continue
    }
    const col = {
      text: `text('${f.column}')${nn}`,
      email: `text('${f.column}')${nn}`,
      int: `integer('${f.column}')${nn}`,
      money: `integer('${f.column}')${nn}`,
      date: `integer('${f.column}', { mode: 'timestamp' })${nn}`,
      datetime: `integer('${f.column}', { mode: 'timestamp' })${nn}`,
      bool: `integer('${f.column}', { mode: 'boolean' })${f.required ? '.notNull().default(false)' : ''}`,
      enum: `text('${f.column}', { enum: ${f.constName} })${nn}`,
      status: `text('${f.column}', { enum: ${f.constName} }).notNull().default(${lit(f.values[0])})`,
    }[f.type]
    if (f.type === 'datetime') lines.push(`    // A moment (day and time), stored as a timestamp; the pages show it in the viewer's time zone.`)
    lines.push(`    ${f.key}: ${col},`)
  }
  if (e.parent) {
    lines.push(`    // Deleting a ${e.parent.singular} that still has ${words(e.plural)} is refused (409), never cascaded.`)
    lines.push(`    ${e.parent.key}: integer('${snake(e.parent.key)}')`)
    lines.push(`      .notNull()`)
    lines.push(`      .references(() => ${e.parent.table}.id, { onDelete: 'restrict' }),`)
  }
  if (e.external) {
    lines.push(`    ${EXTERNAL_COMMENT}`)
    for (const c of EXTERNAL_COLUMNS) lines.push(`    ${c}`)
  }
  lines.push(`    ${e.ownerKey}: integer('${snake(e.ownerKey)}')`)
  lines.push(`      .notNull()`)
  lines.push(`      .references(() => users.id),`)
  if (e.tenants) {
    lines.push(`    // The organization; set from the signed-in user, never from the request body.`)
    lines.push(`    orgId: integer('org_id')`)
    lines.push(`      .notNull()`)
    lines.push(`      .references(() => organizations.id),`)
  }
  lines.push(`    createdAt: integer('created_at', { mode: 'timestamp' })`)
  lines.push(`      .notNull()`)
  lines.push(`      .$defaultFn(() => new Date()),`)
  lines.push(`  },`)
  const idx = [`index('${e.sql}_${snake(e.ownerKey).replace(/_id$/, '')}').on(t.${e.ownerKey})`]
  if (e.tenants) idx.push(`index('${e.sql}_org').on(t.orgId)`)
  for (const L of e.links) idx.push(`index('${e.sql}_${snake(L.key).replace(/_id$/, '')}').on(t.${L.key})`)
  for (const f of e.fields.filter((f) => f.unique)) {
    // Owned rows: unique per owner, so a 409 never tells a manager what another manager stored; shared rows: per organization.
    if (!e.shared) idx.push(`uniqueIndex('${e.sql}_${f.column}_owner').on(t.${e.ownerKey}, t.${f.key})`)
    else idx.push(e.tenants ? `uniqueIndex('${e.sql}_${f.column}_org').on(t.orgId, t.${f.key})` : `uniqueIndex('${e.sql}_${f.column}').on(t.${f.key})`)
  }
  if (e.external) idx.push(externalIndex(e.sql, e.tenants))
  if (idx.length > 2) {
    lines.push(`  (t) => [`)
    for (const i of idx) lines.push(`    ${i},`)
    lines.push(`  ],`)
  } else lines.push(`  (t) => [${idx.join(', ')}],`)
  lines.push(`)`)
  const body = lines.join('\n')
  const head = []
  head.push(`// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. Edit freely, then run bunx crmrails db.`)
  if (e.tenants) head.push(`// Every row belongs to an organization (orgId); nobody sees another organization's rows.`)
  head.push(e.shared ? `// Shared data: every signed-in user${e.tenants ? ' of the organization' : ''} sees all rows; only the creator or an admin may change them.` : `// Every row has an owner: managers see only their own rows, admins see all${e.tenants ? ' of their organization' : ''}.`)
  if (e.ledger) head.push(`// A ledger: rows are only ever added (no edit, no delete); corrections are new rows.`)
  head.push(`import { ${used(body, ['sqliteTable', 'text', 'integer', 'index', 'uniqueIndex']).join(', ')} } from 'drizzle-orm/sqlite-core'`)
  head.push(`import { ${e.tenants ? 'organizations, users' : 'users'} } from './auth'`)
  const byFile = new Map()
  for (const L of e.links) byFile.set(L.file, [...new Set([...(byFile.get(L.file) ?? []), L.table])])
  for (const [file, tables] of byFile) head.push(`import { ${tables.join(', ')} } from './${file}'`)
  return head.join('\n') + '\n\n' + body + '\n'
}

function zodOf(f) {
  let base = {
    text: f.required ? 'z.string().trim().min(1)' : 'z.string().trim()',
    email: 'z.email()',
    // Bounded so that sums over many rows (stock balance, totals) stay exact in JS and never overflow SQLite.
    int: 'z.number().int().min(-1_000_000_000).max(1_000_000_000)',
    money: 'z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000)',
    date: 'z.coerce.date()',
    datetime: 'z.coerce.date()',
    bool: 'z.boolean()',
    enum: `z.enum(${f.constName})`,
    status: `z.enum(${f.constName})`,
    ref: 'z.number().int()',
  }[f.type]
  if (f.positive) base += '.positive()'
  if (f.required) return base
  return `${base}.nullable().optional()`
}

function apiFile(e) {
  const S = e.singular
  const P = e.parent
  const T = e.plural
  const owned = !e.shared
  // A row of an owned table under an owned parent belongs to the parent's owner (see ownerOf below).
  const inherit = owned && !!P?.owned
  const uniques = e.fields.filter((f) => f.unique)
  const St = e.status
  const label = e.labelField ? `String(row.${e.labelField.key} ?? '#' + row.id)` : '`#${row.id}`'
  const log = (action, summary = label) => `\n    logActivity(user, '${S}', row.id, '${action}', ${summary})`
  const write = (expr) => (uniques.length ? `refuseDuplicates(() =>\n      ${expr.replace(/\n/g, '\n  ')},\n    )` : expr)
  const ownerFn = P ? `ownerOf${pascal(P.singular)}` : ''
  // Links that are checked with assertVisible before saving (an inherited parent is checked by ownerOf).
  const asserted = e.links.filter((L) => !(L.kind === 'parent' && inherit))
  const joined = e.links.filter((L) => L.label)
  const from = joined.length ? 'selectRows(user)' : `db.select().from(${T})`
  const L_ = []
  L_.push(`const input = z.object({`)
  for (const f of e.fields.filter((f) => f.type !== 'status')) L_.push(`  ${f.key}: ${zodOf(f)},`)
  if (P) L_.push(`  ${P.key}: z.number().int(),`)
  L_.push(`})`)
  if (St) L_.push(`// The ${words(St.name)} is not set on create (it starts at '${St.values[0]}'); it changes by PATCH.`)
  const patchInput = St ? `input.partial().extend({ ${St.key}: z.enum(${St.constName}).optional() })` : 'input.partial()'
  L_.push('')
  // A tenant app finds shared rows only inside the user's organization.
  const byId = (u, id) => (e.tenants ? `orgRow(${u}, ${id})` : `eq(${T}.id, ${id})`)
  if (!owned && e.tenants) {
    L_.push(`/** Row \`id\`, if it is in this user's organization. */`)
    L_.push(`const orgRow = (user: SessionUser, id: number) => and(eq(${T}.id, id), inOrg(user, ${T}.orgId))`)
    L_.push('')
  }
  if (!owned && !e.ledger) {
    L_.push(`/** The row, if it exists and this user may change it (its creator or an admin). */`)
    L_.push(`function editable(user: SessionUser, id: number) {`)
    L_.push(`  const row = db.select().from(${T}).where(${byId('user', 'id')}).get()`)
    L_.push(`  if (!row) notFound('${words(S)}')`)
    L_.push(`  if (user.role !== 'admin' && row.createdBy !== user.id) throw new HTTPException(403, { message: 'only the person who added it or an admin can change this' })`)
    L_.push(`  return row`)
    L_.push(`}`)
    L_.push('')
  }
  if (owned) {
    L_.push(`/** Row \`id\`, if this user may see it. */`)
    L_.push(`const visibleRow = (user: SessionUser, id: number) => and(eq(${T}.id, id), visibleTo(user, ${T}.ownerId))`)
    L_.push('')
  }
  if (joined.length) {
    L_.push(`/** Rows with the names of the linked records this user may see. */`)
    L_.push(`const selectRows = (user: SessionUser) =>`)
    L_.push(`  db`)
    L_.push(`    .select({ ...getTableColumns(${T}), ${joined.map((L) => `${L.alias}: ${L.table}.${L.label}`).join(', ')} })`)
    L_.push(`    .from(${T})`)
    for (const L of joined) {
      const on = `eq(${L.table}.id, ${T}.${L.key})`
      L_.push(`    .leftJoin(${L.table}, ${L.owned ? `and(${on}, visibleTo(user, ${L.table}.ownerId))` : e.tenants && L.orgScoped ? `and(${on}, inOrg(user, ${L.table}.orgId))` : on})`)
    }
    L_.push('')
  }
  if (inherit) {
    L_.push(`/**`)
    L_.push(` * The owner of ${P.singular} \`id\`, if this user may see it (404 otherwise).`)
    L_.push(` * New ${words(T)} belong to their ${words(P.singular)}'s owner, not to whoever typed them in: when an admin`)
    L_.push(` * adds one to a manager's ${words(P.singular)}, that manager sees it.`)
    L_.push(` */`)
    L_.push(`function ${ownerFn}(user: SessionUser, id: number) {`)
    L_.push(`  const parent = db`)
    L_.push(`    .select({ ownerId: ${P.table}.ownerId })`)
    L_.push(`    .from(${P.table})`)
    L_.push(`    .where(and(eq(${P.table}.id, id), visibleTo(user, ${P.table}.ownerId)))`)
    L_.push(`    .get()`)
    L_.push(`  if (!parent) notFound('${words(P.singular)}')`)
    L_.push(`  return parent.ownerId`)
    L_.push(`}`)
    L_.push('')
  }
  if (e.flow) {
    const Type = `(typeof ${St.constName})[number]`
    L_.push(`/** A move of ${words(St.name)} that ${St.constName}_FLOW does not list answers 409. */`)
    L_.push(`function checkMove(from: ${Type}, to: ${Type} | undefined) {`)
    L_.push(`  if (to === undefined || to === from || ${St.constName}_FLOW[from].includes(to)) return`)
    L_.push(`  throw new HTTPException(409, { message: \`${words(St.name)} cannot go from \${from} to \${to}\` })`)
    L_.push(`}`)
    L_.push('')
  }
  if (uniques.length) {
    L_.push(`/** A second row with the same ${uniques.map((f) => words(f.name)).join(' or ')} answers 409 instead of a server error. */`)
    L_.push(`function refuseDuplicates<T>(save: () => T): T {`)
    L_.push(`  try {`)
    L_.push(`    return save()`)
    L_.push(`  } catch (e) {`)
    L_.push(`    const text = \`\${(e as Error).message} \${String((e as { cause?: unknown }).cause ?? '')}\``)
    for (const f of uniques) {
      L_.push(`    if (text.includes('UNIQUE constraint failed') && text.includes('${e.sql}.${f.column}')) throw new HTTPException(409, { message: '${words(f.name)} already exists' })`)
    }
    L_.push(`    throw e`)
    L_.push(`  }`)
    L_.push(`}`)
    L_.push('')
  }
  L_.push(`export const ${e.routes} = new Hono<Env>()`)
  L_.push(`  .use('*', requireUser)`)
  if (e.links.length) L_.push(`  // ${e.links.map((L) => `?${L.key}=`).join(' ')} — only the ${words(T)} of one record (for its page)`)
  const q = e.links.length ? `z.object({ ${e.links.map((L) => `${L.key}: z.coerce.number().int().optional()`).join(', ')} })` : `z.object({})`
  L_.push(`  .get('/', query(${q}), (c) => {`)
  if (joined.length || owned || e.tenants) L_.push(`    const user = c.get('user')`)
  if (e.links.length) L_.push(`    const { ${e.links.map((L) => L.key).join(', ')} } = c.req.valid('query')`)
  const filters = [...(owned ? [`visibleTo(user, ${T}.ownerId)`] : e.tenants ? [`inOrg(user, ${T}.orgId)`] : []), ...e.links.map((L) => `${L.key} === undefined ? undefined : eq(${T}.${L.key}, ${L.key})`)]
  const where = filters.length === 0 ? '' : filters.length === 1 ? `\n      .where(${filters[0]})` : `\n      .where(\n        and(\n          ${filters.join(',\n          ')},\n        ),\n      )`
  L_.push(`    const rows = ${from}${where}\n      .orderBy(desc(${T}.id))\n      .all()`)
  L_.push(`    return c.json(rows)`)
  L_.push(`  })`)
  L_.push(`  .get('/:id', (c) => {`)
  if (joined.length) L_.push(`    const user = c.get('user')`)
  const userExpr = joined.length ? 'user' : `c.get('user')`
  L_.push(owned ? `    const row = ${from}.where(visibleRow(${userExpr}, Number(c.req.param('id')))).get()` : `    const row = ${from}.where(${byId(userExpr, "Number(c.req.param('id'))")}).get()`)
  L_.push(`    if (!row) notFound('${words(S)}')`)
  L_.push(`    return c.json(row)`)
  L_.push(`  })`)
  const assertLines = (src) => asserted.map((L) => `    assertVisible(user, ${L.table}, ${src}.${L.key}, '${words(L.singular)}')`)
  const org = e.tenants ? ', orgId: user.orgId' : ''
  L_.push(`  .post('/', body(input), (c) => {`)
  L_.push(`    const user = c.get('user')`)
  L_.push(`    const data = c.req.valid('json')`)
  L_.push(...assertLines('data'))
  if (inherit) {
    L_.push(`    const ownerId = ${ownerFn}(user, data.${P.key})`)
    L_.push(`    const row = ${write(`db\n      .insert(${T})\n      .values({ ...data, ownerId${org} })\n      .returning()\n      .get()`)}${log('created')}`)
  } else {
    L_.push(`    const row = ${write(`db\n      .insert(${T})\n      .values({ ...data, ${e.ownerKey}: user.id${org} })\n      .returning()\n      .get()`)}${log('created')}`)
  }
  L_.push(`    return c.json(row)`)
  L_.push(`  })`)
  if (!e.ledger) {
    const moved = St ? `${label} + (row.${St.key} !== before.${St.key} ? \` → \${row.${St.key}}\` : '')` : label
    L_.push(`  .patch('/:id', body(${patchInput}), (c) => {`)
    L_.push(`    const user = c.get('user')`)
    L_.push(`    const id = Number(c.req.param('id'))`)
    L_.push(`    const data = c.req.valid('json')`)
    L_.push(...assertLines('data'))
    if (owned) {
      if (St) {
        L_.push(`    const before = db.select().from(${T}).where(visibleRow(user, id)).get()`)
        L_.push(`    if (!before) notFound('${words(S)}')`)
        if (e.flow) L_.push(`    checkMove(before.${St.key}, data.${St.key})`)
      }
      if (inherit) {
        L_.push(`    // Moved to another ${words(P.singular)}: it now belongs to that ${words(P.singular)}'s owner.`)
        L_.push(`    const owner = data.${P.key} === undefined ? {} : { ownerId: ${ownerFn}(user, data.${P.key}) }`)
        L_.push(`    const row = ${write(`db.update(${T}).set({ ...data, ...owner }).where(visibleRow(user, id)).returning().get()`)}`)
      } else {
        L_.push(`    const row = ${write(`db.update(${T}).set(data).where(visibleRow(user, id)).returning().get()`)}`)
      }
    } else {
      L_.push(`    ${St ? 'const before = ' : ''}editable(user, id)`)
      if (e.flow) L_.push(`    checkMove(before.${St.key}, data.${St.key})`)
      L_.push(`    const row = ${write(`db.update(${T}).set(data).where(${byId('user', 'id')}).returning().get()`)}`)
    }
    L_.push(`    if (!row) notFound('${words(S)}')${log('updated', moved)}`)
    L_.push(`    return c.json(row)`)
    L_.push(`  })`)
    L_.push(`  .delete('/:id', (c) => {`)
    L_.push(`    const user = c.get('user')`)
    L_.push(`    const id = Number(c.req.param('id'))`)
    if (owned) {
      L_.push(`    const row = db.delete(${T}).where(visibleRow(user, id)).returning().get()`)
    } else {
      L_.push(`    editable(user, id)`)
      L_.push(`    const row = db.delete(${T}).where(${byId('user', 'id')}).returning().get()`)
    }
    L_.push(`    if (!row) notFound('${words(S)}')${log('deleted')}`)
    L_.push(`    return c.json({ ok: true })`)
    L_.push(`  })`)
  }
  const code = L_.join('\n')
  const schemaImports = [...new Set([T, ...e.links.map((L) => L.table), ...(e.flow ? [`${St.constName}_FLOW`] : []), ...e.fields.filter(isChoice).map((f) => f.constName)])].filter((n) => used(code, [n]).length)
  const H = []
  H.push(`// ${pascal(words(T))}: generated by \`crmrails add entity\`. Edit freely; tests in app/test/${T}.test.ts.`)
  H.push(
    owned
      ? `// Every query keeps visibleTo(user, ${T}.ownerId); crmrails check calls these routes as another manager${e.tenants ? ' and as another organization' : ''}.`
      : `// Shared data: everyone signed in reads all rows${e.tenants ? ' of their organization (inOrg)' : ''}${e.ledger ? '' : '; only the creator (createdBy) or an admin may change them'}.`,
  )
  if (e.ledger) H.push(`// A ledger: rows are only added. There is no PATCH or DELETE on purpose; a correction is a new row.`)
  H.push(`import { Hono } from 'hono'`)
  if (code.includes('HTTPException')) H.push(`import { HTTPException } from 'hono/http-exception'`)
  H.push(`import { z } from 'zod'`)
  H.push(`import { ${used(code, ['and', 'desc', 'eq', 'getTableColumns']).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${schemaImports.join(', ')} } from '../db/schema'`)
  H.push(`import { ${used(code, ['requireUser', 'Env', 'SessionUser']).map((n) => (n === 'requireUser' ? n : `type ${n}`)).join(', ')} } from './_guard'`)
  H.push(`import { ${used(code, ['body', 'query']).join(', ')} } from './_validate'`)
  H.push(`import { ${used(code, ['assertVisible', 'inOrg', 'notFound', 'visibleTo']).join(', ')} } from './_owned'`)
  H.push(`import { logActivity } from '${e.logFrom}'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

/** Form state keys and how each becomes JSON. withStatus: the record page also edits the status. */
function formParts(e, { withStatus = false } = {}) {
  const init = []
  const toJson = []
  const fromRow = []
  for (const f of e.fields) {
    if (f.type === 'status' && !withStatus) continue
    const k = f.name
    if (f.type === 'bool') {
      init.push(`${k}: false`)
      toJson.push(`${f.key}: f.${k}`)
      fromRow.push(`${k}: !!r.${f.key}`)
      continue
    }
    init.push(isChoice(f) ? `${k}: ${f.required ? `${f.constName}[0]` : "''"} as string` : `${k}: ''`)
    const val = {
      text: f.required ? `f.${k}` : `f.${k} || null`,
      email: f.required ? `f.${k}` : `f.${k} || null`,
      int: f.required ? `Number(f.${k})` : `f.${k} === '' ? null : Number(f.${k})`,
      money: f.required ? `Math.round(Number(f.${k}) * 100)` : `f.${k} === '' ? null : Math.round(Number(f.${k}) * 100)`,
      date: f.required ? `f.${k}` : `f.${k} || null`,
      // datetime-local is local time without a zone; send the instant.
      datetime: f.required ? `fromLocalInput(f.${k})` : `f.${k} ? fromLocalInput(f.${k}) : null`,
      enum: f.required ? `f.${k} as (typeof ${f.constName})[number]` : `(f.${k} || null) as (typeof ${f.constName})[number] | null`,
      status: `f.${k} as (typeof ${f.constName})[number]`,
      ref: f.required ? `Number(f.${k})` : `f.${k} ? Number(f.${k}) : null`,
    }[f.type]
    toJson.push(`${f.key}: ${val}`)
    const back = {
      text: `r.${f.key} ?? ''`,
      email: `r.${f.key} ?? ''`,
      int: `r.${f.key} == null ? '' : String(r.${f.key})`,
      money: `r.${f.key} == null ? '' : String(r.${f.key} / 100)`,
      date: `r.${f.key} ? String(r.${f.key}).slice(0, 10) : ''`,
      datetime: `toLocalInput(r.${f.key})`,
      enum: `r.${f.key} ?? ''`,
      status: `r.${f.key}`,
      ref: `r.${f.key} == null ? '' : String(r.${f.key})`,
    }[f.type]
    fromRow.push(`${k}: ${back}`)
  }
  if (e.parent) {
    init.push(`${e.parent.key}: ''`)
    toJson.push(`${e.parent.key}: Number(f.${e.parent.key})`)
    fromRow.push(`${e.parent.key}: String(r.${e.parent.key})`)
  }
  return { init, toJson, fromRow }
}

/** Options of a status Select: with a flow, the current value and where it may move. */
const statusOptions = (e, current) => {
  const S = e.status
  const list = e.flow && current ? `[${current} as (typeof ${S.constName})[number], ...${S.constName}_FLOW[${current} as (typeof ${S.constName})[number]]]` : S.constName
  return `${list}.map((v) => ({ value: v, label: t(v) }))`
}

function formFields(e, indent, { withStatus = false, statusFrom = null } = {}) {
  const pad = ' '.repeat(indent)
  const out = []
  const select = (L, key, required) =>
    `<Select value={form.${key}} onChange={set('${key}')}${required ? ' required' : ''} options={[{ value: '', label: '—' }, ...(${L.query}.data ?? []).map((p) => ({ value: p.id, label: String(p.${L.label ?? 'id'}) }))]} />`
  for (const f of e.fields) {
    if (f.type === 'status' && !withStatus) continue
    const req = f.required ? ' required' : ''
    let input
    if (f.type === 'bool') input = `<input type="checkbox" checked={form.${f.name}} onChange={(e) => setForm({ ...form, ${f.name}: e.target.checked })} />`
    else if (f.type === 'status') input = `<Select value={form.${f.name}} onChange={set('${f.name}')} options={${statusOptions(e, statusFrom)}} />`
    else if (f.type === 'enum')
      input = `<Select value={form.${f.name}} onChange={set('${f.name}')} options={[${f.required ? '' : "{ value: '', label: '—' }, "}...${f.constName}.map((v) => ({ value: v, label: t(v) }))]} />`
    else if (f.type === 'ref') input = select(f.link, f.name, f.required)
    else {
      const type = { text: '', email: ' type="email"', int: ' type="number" step="1"', money: ' type="number" step="0.01"', date: ' type="date"', datetime: ' type="datetime-local"' }[f.type]
      input = `<Input${type} value={form.${f.name}} onChange={set('${f.name}')}${req} />`
    }
    out.push(`${pad}<Field label={${tr(labelOf(f))}}>`, `${pad}  ${input}`, `${pad}</Field>`)
  }
  if (e.parent) out.push(`${pad}<Field label={${tr(e.parent.title)}}>`, `${pad}  ${select(e.parent, e.parent.key, true)}`, `${pad}</Field>`)
  return out.join('\n')
}

/** A link to the linked record's page (or its name when it has none). */
const linkCell = (L, row) => {
  const text = L.label ? `${row}.${L.alias}` : `'#' + ${row}.${L.key}`
  return L.hasCard ? `${row}.${L.key} == null ? '' : <a href={link('/${L.url}/:id', { id: ${row}.${L.key} })}>{${text}}</a>` : `${row}.${L.key} == null ? '' : ${text}`
}

function cellOf(f, row) {
  if (f.type === 'ref') return linkCell(f.link, row)
  return {
    text: `${row}.${f.key}`,
    email: `${row}.${f.key}`,
    int: `${row}.${f.key}`,
    money: `${row}.${f.key} == null ? '' : money(${row}.${f.key})`,
    date: `${row}.${f.key} ? date(${row}.${f.key}) : ''`,
    datetime: `${row}.${f.key} ? dateTime(${row}.${f.key}) : ''`,
    bool: `${row}.${f.key} ? t('yes') : t('no')`,
    enum: `${row}.${f.key} ? t(${row}.${f.key}) : ''`,
    status: `<Badge>{t(${row}.${f.key})}</Badge>`,
  }[f.type]
}

const KIT = ['Badge', 'Button', 'Card', 'DetailList', 'ErrorText', 'Field', 'Input', 'Select', 'Table', 'Tabs', 'date', 'dateTime', 'fromLocalInput', 'link', 'money', 'toLocalInput', 'useAction', 'useQuery']
/** The import lines of a page, from what its code uses. */
function pageImports(e, code, { params = false } = {}) {
  const consts = [...e.fields.filter(isChoice).map((f) => f.constName), ...(e.flow ? [`${e.status.constName}_FLOW`] : [])]
  const L = []
  const react = used(code, ['useState', 'FormEvent'])
  if (react.length) L.push(`import { ${react.map((n) => (n === 'FormEvent' ? 'type FormEvent' : n)).join(', ')} } from 'react'`)
  L.push(`import { client, call } from '../api'`)
  if (params) L.push(`import { useParams } from '../App'`)
  L.push(`import { ${used(code, KIT).join(', ')} } from '../kit'`)
  L.push(`import { t } from '../../i18n'`)
  if (used(code, consts).length) L.push(`import { ${used(code, consts).join(', ')} } from '../../db/${e.plural}'`)
  return L.join('\n')
}

/** useQuery lines for the rows a form picks links from, one per linked table. */
function linkQueries(e, pad) {
  const seen = new Set()
  const out = []
  for (const L of e.links) {
    if (seen.has(L.query)) continue
    seen.add(L.query)
    out.push(`${pad}const ${L.query} = useQuery(() => call(client.api.${L.url}.$get(${L.listArgs})))`)
  }
  return out
}

function kanban(e, L) {
  const S = e.status
  const Type = `(typeof ${S.constName})[number]`
  const amount = e.fields.find((f) => f.type === 'money')
  const label = e.labelField ? `r.${e.labelField.key} || '#' + r.id` : "'#' + r.id"
  const names = e.links.filter((l) => l.label).map((l) => `r.${l.alias}`)
  L.push(`        <ErrorText error={rows.error ?? move.error} />`)
  L.push(`        <div className="kanban">`)
  L.push(`          {${S.constName}.map((lane) => {`)
  L.push(`            const items = (rows.data ?? []).filter((r) => r.${S.key} === lane)`)
  L.push(`            return (`)
  L.push(`              <div`)
  L.push(`                key={lane}`)
  L.push(`                className={\`lane \${over === lane ? 'over' : ''}\`}`)
  L.push(`                onDragOver={(e) => {`)
  L.push(`                  e.preventDefault()`)
  L.push(`                  setOver(lane)`)
  L.push(`                }}`)
  L.push(`                onDragLeave={() => setOver(null)}`)
  L.push(`                onDrop={(e) => {`)
  L.push(`                  e.preventDefault()`)
  L.push(`                  setOver(null)`)
  L.push(`                  const id = Number(e.dataTransfer.getData('text/plain'))`)
  L.push(`                  if (rows.data?.find((r) => r.id === id)?.${S.key} !== lane) move.run(id, lane)`)
  L.push(`                }}`)
  L.push(`              >`)
  L.push(`                <div className="lane-head">`)
  L.push(`                  <span>{t(lane)}</span>`)
  if (amount) L.push(`                  <span className="muted">{money(items.reduce((sum, r) => sum + (r.${amount.key} ?? 0), 0))}</span>`)
  L.push(`                </div>`)
  L.push(`                {items.map((r) => (`)
  L.push(`                  <div key={r.id} className="kanban-card" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', String(r.id))}>`)
  L.push(`                    <a href={link('/${e.url}/:id', { id: r.id })}>{${label}}</a>`)
  if (amount) L.push(`                    <div className="muted">{r.${amount.key} == null ? '' : money(r.${amount.key})}</div>`)
  if (names.length) L.push(`                    <div className="muted">{[${names.join(', ')}].filter(Boolean).join(' · ')}</div>`)
  L.push(`                    <Select value={r.${S.key}} onChange={(e) => move.run(r.id, e.target.value as ${Type})} options={${statusOptions(e, `r.${S.key}`)}} />`)
  L.push(`                  </div>`)
  L.push(`                ))}`)
  L.push(`              </div>`)
  L.push(`            )`)
  L.push(`          })}`)
  L.push(`        </div>`)
}

function listPage(e) {
  const { init, toJson } = formParts(e)
  const labelCell = e.labelField ? `r.${e.labelField.key} || '#' + r.id` : "'#' + r.id"
  const cols = [`{ key: 'name', title: ${tr(e.labelField ? labelOf(e.labelField) : e.singularTitle)}, render: (r) => <a href={link('/${e.url}/:id', { id: r.id })}>{${labelCell}}</a> }`]
  for (const f of e.fields.filter((f) => f !== e.labelField)) cols.push(`{ key: '${f.key}', title: ${tr(labelOf(f))}, render: (r) => ${cellOf(f, 'r')} }`)
  if (e.parent) cols.push(`{ key: '${e.parent.key}', title: ${tr(e.parent.title)}, render: (r) => ${linkCell(e.parent, 'r')} }`)
  const L = []
  L.push(`const empty = { ${init.join(', ')} }`)
  L.push('')
  L.push(`export function ${e.Plural}() {`)
  L.push(`  const rows = useQuery(() => call(client.api.${e.url}.$get({ query: {} })))`)
  L.push(...linkQueries(e, '  '))
  L.push(`  const [form, setForm] = useState(empty)`)
  if (e.kanban) {
    L.push(`  const [over, setOver] = useState<string | null>(null)`)
    L.push(`  const move = useAction(async (id: number, to: (typeof ${e.status.constName})[number]) => {`)
    L.push(`    await call(client.api.${e.url}[':id'].$patch({ param: { id: String(id) }, json: { ${e.status.key}: to } }))`)
    L.push(`    rows.reload()`)
    L.push(`  })`)
  }
  L.push(`  const add = useAction(async () => {`)
  L.push(`    const f = form`)
  L.push(`    await call(client.api.${e.url}.$post({ json: { ${toJson.join(', ')} } }))`)
  L.push(`    setForm(empty)`)
  L.push(`    rows.reload()`)
  L.push(`  })`)
  L.push(`  const submit = (e: FormEvent) => {`)
  L.push(`    e.preventDefault()`)
  L.push(`    add.run()`)
  L.push(`  }`)
  L.push(`  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })`)
  L.push('')
  L.push(`  return (`)
  L.push(`    <div className="stack">`)
  L.push(`      <Card title={${tr(e.title)}}>`)
  if (e.kanban) kanban(e, L)
  else {
    L.push(`        <ErrorText error={rows.error} />`)
    L.push(`        <Table`)
    L.push(`          rows={rows.data}`)
    L.push(`          columns={[`)
    for (const c of cols) L.push(`            ${c},`)
    L.push(`          ]}`)
    L.push(`        />`)
  }
  L.push(`      </Card>`)
  L.push(`      <Card title={t('New record')}>`)
  L.push(`        <form onSubmit={submit} className="grid">`)
  L.push(formFields(e, 10))
  L.push(`          <ErrorText error={add.error} />`)
  L.push(`          <Button disabled={add.busy}>{t('Add')}</Button>`)
  L.push(`        </form>`)
  L.push(`      </Card>`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  // A tab on the page of each linked record whose page has a tabs marker.
  for (const Ln of e.links.filter((l) => l.tabs)) {
    const P = pascal(Ln.singular)
    L.push('')
    L.push(`/** The ${words(e.plural)} of one ${words(Ln.singular)}: a tab on its page (app/ui/pages/${P}Card.tsx). */`)
    L.push(`export function ${e.Plural}Of${P}({ ${Ln.key} }: { ${Ln.key}: number }) {`)
    L.push(`  const rows = useQuery(() => call(client.api.${e.url}.$get({ query: { ${Ln.key}: String(${Ln.key}) } })), [${Ln.key}])`)
    L.push(`  return (`)
    L.push(`    <>`)
    L.push(`      <ErrorText error={rows.error} />`)
    L.push(`      <Table`)
    L.push(`        rows={rows.data}`)
    L.push(`        columns={[`)
    for (const c of cols) L.push(`          ${c},`)
    L.push(`        ]}`)
    L.push(`      />`)
    L.push(`    </>`)
    L.push(`  )`)
    L.push(`}`)
  }
  const code = L.join('\n')
  const head = `// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. ${e.kanban ? `Lanes by ${words(e.status.name)} (drag a card or pick in its list)` : 'A table'} and a form; each row opens its record page.`
  return `${head}\n${pageImports(e, code)}\n\n${code}\n`
}

function cardPage(e) {
  const { toJson, fromRow } = formParts(e, { withStatus: true })
  const S = tr(e.singularTitle)
  const title = e.labelField ? `String(r.${e.labelField.key} || ${S} + ' #' + r.id)` : `${S} + ' #' + r.id`
  const items = e.fields.map((f) => `{ label: ${tr(labelOf(f))}, value: ${cellOf(f, 'r')} }`)
  if (e.parent) items.push(`{ label: ${tr(e.parent.title)}, value: ${linkCell(e.parent, 'r')} }`)
  items.push(`{ label: t('Added'), value: date(r.createdAt) }`)
  const edit = !e.ledger
  const L = []
  L.push(`export function ${e.Singular}Card() {`)
  L.push(`  const { id } = useParams<{ id: string }>()`)
  L.push(`  const row = useQuery(() => call(client.api.${e.url}[':id'].$get({ param: { id } })), [id])`)
  if (edit) L.push(...linkQueries(e, '  '))
  L.push(`  const history = useQuery(() => call(client.api.activity.$get({ query: { entity: '${e.singular}', entityId: id } })), [id])`)
  if (edit) {
    L.push(`  const toForm = (r: NonNullable<typeof row.data>) => ({ ${fromRow.join(', ')} })`)
    L.push(`  const [form, setForm] = useState<ReturnType<typeof toForm> | null>(null)`)
    L.push(`  const save = useAction(async () => {`)
    L.push(`    if (!form) return`)
    L.push(`    const f = form`)
    L.push(`    await call(client.api.${e.url}[':id'].$patch({ param: { id }, json: { ${toJson.join(', ')} } }))`)
    L.push(`    setForm(null)`)
    L.push(`    row.reload()`)
    L.push(`    history.reload()`)
    L.push(`  })`)
    L.push(`  const remove = useAction(async () => {`)
    L.push(`    await call(client.api.${e.url}[':id'].$delete({ param: { id } }))`)
    L.push(`    window.location.hash = '/${e.url}'`)
    L.push(`  })`)
    L.push(`  const submit = (e: FormEvent) => {`)
    L.push(`    e.preventDefault()`)
    L.push(`    save.run()`)
    L.push(`  }`)
  }
  L.push('')
  L.push(`  const r = row.data`)
  L.push(`  if (!r) return <Card title={${S}}>{row.error ? <ErrorText error={row.error} /> : <p className="muted">{t('Loading…')}</p>}</Card>`)
  if (edit) L.push(`  const set = (k: keyof ReturnType<typeof toForm>) => (e: { target: { value: string } }) => form && setForm({ ...form, [k]: e.target.value })`)
  L.push('')
  L.push(`  return (`)
  L.push(`    <div className="stack">`)
  L.push(`      <p>`)
  L.push(`        <a href={link('/${e.url}')}>← {${tr(e.title)}}</a>`)
  L.push(`      </p>`)
  const details = (pad) => [`${pad}<DetailList`, `${pad}  items={[`, ...items.map((i) => `${pad}    ${i},`), `${pad}  ]}`, `${pad}/>`]
  if (edit) {
    L.push(`      <Card`)
    L.push(`        title={${title}}`)
    L.push(`        actions={`)
    L.push(`          !form && (`)
    L.push(`            <>`)
    L.push(`              <Button variant="ghost" onClick={() => setForm(toForm(r))}>`)
    L.push(`                {t('Edit')}`)
    L.push(`              </Button>`)
    L.push(`              <Button variant="ghost" onClick={() => remove.run()}>`)
    L.push(`                {t('Delete')}`)
    L.push(`              </Button>`)
    L.push(`            </>`)
    L.push(`          )`)
    L.push(`        }`)
    L.push(`      >`)
    L.push(`        <ErrorText error={remove.error} />`)
    L.push(`        {form ? (`)
    L.push(`          <form onSubmit={submit} className="grid">`)
    L.push(formFields(e, 12, { withStatus: true, statusFrom: e.status ? `r.${e.status.key}` : null }))
    L.push(`            <ErrorText error={save.error} />`)
    L.push(`            <div className="row">`)
    L.push(`              <Button disabled={save.busy}>{t('Save')}</Button>`)
    L.push(`              <Button type="button" variant="ghost" onClick={() => setForm(null)}>`)
    L.push(`                {t('Cancel')}`)
    L.push(`              </Button>`)
    L.push(`            </div>`)
    L.push(`          </form>`)
    L.push(`        ) : (`)
    L.push(...details('          '))
    L.push(`        )}`)
    L.push(`      </Card>`)
  } else {
    L.push(`      {/* A ledger row is never edited or deleted; a correction is a new row. */}`)
    L.push(`      <Card title={${title}}>`)
    L.push(...details('        '))
    L.push(`      </Card>`)
  }
  L.push(`      <Card>`)
  L.push(`        <Tabs`)
  L.push(`          tabs={[`)
  L.push(`            // crmrails:${e.singular}-tabs`)
  L.push(`            {`)
  L.push(`              key: 'history',`)
  L.push(`              title: t('History'),`)
  L.push(`              content: (`)
  L.push(`                <Table`)
  L.push(`                  rows={history.data}`)
  L.push(`                  empty={t('No changes yet')}`)
  L.push(`                  columns={[`)
  L.push(`                    { key: 'when', title: t('When'), render: (a) => dateTime(a.createdAt) },`)
  L.push(`                    { key: 'who', title: t('Who'), render: (a) => a.userName },`)
  L.push(`                    { key: 'what', title: t('What'), render: (a) => \`\${t(a.action)}: \${a.summary}\` },`)
  L.push(`                  ]}`)
  L.push(`                />`)
  L.push(`              ),`)
  L.push(`            },`)
  L.push(`          ]}`)
  L.push(`        />`)
  L.push(`      </Card>`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  const code = L.join('\n')
  const head = `// One ${words(e.singular)}: /#/${e.url}/<id>. Generated by \`crmrails add entity\`; linked records add their tabs at the marker.`
  return `${head}\n${pageImports(e, code, { params: true })}\n// crmrails:${e.singular}-imports\n\n${code}\n`
}

/** A value the API accepts for field f in a generated test; n makes unique values differ between tests. */
export function sampleOf(f, n) {
  if (f.unique && (f.type === 'text' || f.type === 'enum')) return f.type === 'text' ? lit(`TEST-${n}`) : lit(f.values[0])
  return {
    text: lit('Test'),
    email: lit(f.unique ? `test${n}@example.com` : 'test@example.com'),
    int: f.unique ? String(1000 + n) : '1',
    money: f.unique ? String(100000 + n) : '100',
    date: lit('2026-05-01'),
    datetime: lit('2026-05-01T10:30:00.000Z'),
    bool: 'true',
    enum: lit(f.values?.[0]),
  }[f.type]
}

function testFile(e) {
  const url = `/${e.url}`
  const required = e.links.filter((L) => L.required)
  const bodyOf = (n, extra = {}) => {
    const parts = e.fields.filter((f) => (f.required || f.unique) && f.type !== 'ref' && f.type !== 'status').map((f) => `${f.key}: ${extra[f.key] ?? sampleOf(f, n)}`)
    for (const L of required) parts.push(`${L.key}: ${L.name}Row.id`)
    return `{ ${parts.join(', ')} }`
  }
  const ownerOf = (L, who) => (L.owned ? `, { ownerId: ${who}.user.id }` : L.createdBy ? `, { createdBy: ${who}.user.id }` : '')
  const linkLines = (who) => required.map((L) => `  const ${L.name}Row = seed(${L.table}${ownerOf(L, who)})\n`).join('')
  const T = []
  const owned = !e.shared
  T.push(`test('a manager adds a ${words(e.singular)}${owned ? `; another manager gets 404 on it` : ' and everyone signed in sees it'}', async () => {`)
  T.push(`  const a = as('manager')`)
  T.push(`  const b = as('manager')`)
  T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(1)})`)
  T.push(`  expect(created.status).toBe(200)`)
  T.push(`  expect((await a.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(200)`)
  T.push(`  expect((await b.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(${owned ? 404 : 200})`)
  T.push(`})`)
  T.push('')
  T.push(`test('signed-out visitors get 401', async () => {`)
  T.push(`  expect((await anon().request('GET', '${url}')).status).toBe(401)`)
  T.push(`  expect((await anon().request('POST', '${url}', {})).status).toBe(401)`)
  T.push(`})`)
  const foreign = e.links.find((L) => L.owned)
  if (foreign) {
    T.push('')
    T.push(`test('nobody links a ${words(e.singular)} to a ${words(foreign.singular)} they cannot see', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + `  const theirs = seed(${foreign.table}, { ownerId: b.user.id })`)
    T.push(`  expect((await a.request('POST', '${url}', { ...${bodyOf(5)}, ${foreign.key}: theirs.id })).status).toBe(404)`)
    T.push(`})`)
  }
  const uniques = e.fields.filter((f) => f.unique)
  if (uniques.length) {
    T.push('')
    T.push(`test('the same ${uniques.map((f) => words(f.name)).join(' and ')} twice is refused with 409', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const row = ${bodyOf(2)}`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(200)`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(409)`)
    T.push(`})`)
  }
  if (e.flow) {
    const S = e.status
    const first = S.values[0]
    const allowed = e.flow[first][0]
    const refused = S.values.find((v) => v !== first && !e.flow[first].includes(v))
    if (allowed || refused) {
      T.push('')
      T.push(`test('${words(S.name)} starts at ${first} and moves only as ${S.constName}_FLOW allows', async () => {`)
      T.push(`  const a = as('manager')`)
      T.push(linkLines('a') + `  const created = (await a.request('POST', '${url}', ${bodyOf(6)})).body`)
      T.push(`  expect(created.${S.key}).toBe(${lit(first)})`)
      if (refused) T.push(`  expect((await a.request('PATCH', \`${url}/\${created.id}\`, { ${S.key}: ${lit(refused)} })).status).toBe(409)`)
      if (allowed) T.push(`  expect((await a.request('PATCH', \`${url}/\${created.id}\`, { ${S.key}: ${lit(allowed)} })).body.${S.key}).toBe(${lit(allowed)})`)
      T.push(`})`)
    }
  }
  if (e.ledger) {
    T.push('')
    T.push(`test('${words(e.plural)} are only added: no PATCH, no DELETE', async () => {`)
    T.push(`  const a = as('admin')`)
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(3)})`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  expect((await a.request('PATCH', \`${url}/\${created.body.id}\`, {})).status).toBe(404)`)
    T.push(`  expect((await a.request('DELETE', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
    T.push(`})`)
    const pos = e.fields.find((f) => f.positive)
    if (pos) {
      T.push('')
      T.push(`test('${words(pos.name)} must be above zero', async () => {`)
      T.push(`  const a = as('manager')`)
      T.push(linkLines('a') + `  expect((await a.request('POST', '${url}', ${bodyOf(4, { [pos.key]: '0' })})).status).toBe(400)`)
      T.push(`})`)
    }
  }
  if (e.tenants) {
    // A field and value for a PATCH that the route accepts (an empty body would not reach the organization filter).
    const edit = e.fields.find((f) => f.type !== 'ref' && f.type !== 'status' && sampleOf(f, 9) !== undefined)
    T.push('')
    T.push(`test('nobody in another organization sees or changes a ${words(e.singular)}, not even its admin', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const other = as('admin', { org: newOrg().id })`)
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(7)})`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  expect((await other.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
    T.push(`  expect((await other.request('GET', '${url}')).body.some((r: { id: number }) => r.id === created.body.id)).toBe(false)`)
    if (!e.ledger) {
      if (edit) T.push(`  expect((await other.request('PATCH', \`${url}/\${created.body.id}\`, { ${edit.key}: ${sampleOf(edit, 9)} })).status).toBe(404)`)
      T.push(`  expect((await other.request('DELETE', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
      T.push(`  expect((await a.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(200)`)
    }
    T.push(`})`)
    T.push('')
    T.push(`test('orgId comes from the session, not from the request', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', { ...${bodyOf(8)}, orgId: newOrg().id })`)
    T.push(`  expect(created.body.orgId).toBe(a.user.orgId)`)
    T.push(`})`)
  }
  const code = T.join('\n')
  const H = []
  H.push(`// ${pascal(words(e.plural))}: tests written by \`crmrails add entity\`. crmrails check runs them.`)
  H.push(`// Add the business rules of ${words(e.plural)} here: what must be refused, what must add up.`)
  H.push(`import { expect, test } from 'bun:test'`)
  const tables = [...new Set([...required, ...(foreign ? [foreign] : [])].map((L) => L.table))]
  if (tables.length) H.push(`import { ${tables.join(', ')} } from '../db/schema'`)
  H.push(`import { ${used(code, ['anon', 'as', 'newOrg', 'seed']).join(', ')} } from './harness'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- command

/**
 * Where generated code logs changes from. The first entity of an app brings the activity log
 * (template/activity: table, logActivity, GET /api/activity, the Activity page); the frozen crm pack has its own.
 */
export function ensureActivity(root) {
  if (existsSync(join(root, 'app', 'api', '_activity.ts'))) return { from: './_activity', installed: false }
  if (existsSync(join(root, 'app', 'api', '_crm.ts'))) return { from: './_crm', installed: false }
  if (findTable(root, 'activities')) throw new Error('app/db already has a table named activities; rename it or add app/api/_activity.ts exporting logActivity')
  copyDir(ACTIVITY_DIR, root)
  // In an app with organizations the log has orgId too.
  if (loadConfig(root).tenants) copyDir(join(TENANTS_DIR, 'activity'), root, { overwrite: true })
  for (const ins of [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './activity'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { activityRoutes } from './activity'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/activity', activityRoutes)` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { Activity } from './pages/Activity'` },
    // After the generated pages; apps made before the pages-end marker existed get it at the pages marker.
    { file: 'app/ui/pages.ts', marker: readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8').includes('// crmrails:pages-end') ? 'pages-end' : 'pages', line: `{ path: '/activity', title: t('Activity'), component: Activity },` },
  ]) {
    insertAtMarker(root, ins)
  }
  return { from: './_activity', installed: true }
}

/** A table this entity links to (--parent or a ref field): where it lives, what to show of it, whether it is owned. */
function resolveLink(root, config, { table, kind, name, key, required, title }) {
  const found = findTable(root, table)
  const flag = kind === 'parent' ? `--parent ${table}` : `${name}:ref:${table}`
  if (!found) throw new Error(`${flag}: no table "export const ${table} = sqliteTable(" in app/db; add it first (crmrails add entity ${table} ...)`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (!indexText.includes(`'/${table}'`)) throw new Error(`${flag}: there is no /api/${table} endpoint to pick from`)
  const singular = config.entities?.[table]?.singular ?? singularOf(table)
  const apiPath = join(root, 'app', 'api', `${table}.ts`)
  const apiText = existsSync(apiPath) ? readFileSync(apiPath, 'utf8') : ''
  const pagesText = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  const label = config.entities?.[table]?.label ?? (/\bname: text\(/.test(found.text) ? 'name' : (found.text.match(/\n\s+(\w+): text\(/)?.[1] ?? null))
  const cardPath = join(root, 'app', 'ui', 'pages', `${pascal(singular)}Card.tsx`)
  const tabs = existsSync(cardPath) && readFileSync(cardPath, 'utf8').includes(`// crmrails:${singular}-tabs`)
  return {
    kind,
    name,
    key,
    required,
    table,
    file: found.file,
    singular,
    url: table,
    label,
    alias: `${name}Name`,
    query: `${table}List`,
    title,
    listArgs: /\.get\(\s*'\/'\s*,\s*query\(/.test(apiText) ? '{ query: {} }' : '',
    hasCard: pagesText.includes(`'/${table}/:id'`),
    owned: /\bownerId\s*:/.test(found.text),
    orgScoped: /\borgId\s*:/.test(found.text),
    createdBy: /\bcreatedBy\s*:/.test(found.text),
    tabs: tabs ? { file: `app/ui/pages/${pascal(singular)}Card.tsx`, marker: `${singular}-tabs`, imports: `${singular}-imports` } : null,
  }
}

/**
 * crmrails add entity. Options for scripts (the crm example): snapshot: false skips the snapshot,
 * migrate: false leaves the migration to one `crmrails db` at the end, quiet: true prints nothing.
 */
export async function addEntity(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  const plural = opts.plural
  const singular = opts.singular ?? singularOf(plural)
  if (!/^[a-z][a-zA-Z0-9]*$/.test(singular) || singular === plural) throw new Error(`cannot make a singular of "${plural}"; pass --singular <name>`)
  const status = opts.fields.find((f) => f.type === 'status') ?? null
  const e = {
    plural,
    singular,
    Plural: pascal(plural),
    Singular: pascal(singular),
    sql: snake(plural),
    url: plural,
    routes: `${singular}Routes`,
    shared: opts.shared,
    tenants: !!config.tenants,
    ownerKey: opts.shared ? 'createdBy' : 'ownerId',
    ledger: opts.ledger,
    external: opts.external,
    kanban: opts.kanban,
    flow: opts.flow,
    title: opts.title ?? pascal(words(plural)),
    singularTitle: opts.singularTitle ?? opts.title ?? pascal(words(singular)),
    fields: opts.fields.map((f) => ({
      ...f,
      positive: opts.ledger && (f.type === 'int' || f.type === 'money') && !opts.signed.includes(f.name),
      constName: `${snake(singular).toUpperCase()}_${snake(f.name).toUpperCase()}`,
    })),
    parent: null,
    links: [],
  }
  e.status = status ? e.fields.find((f) => f.name === status.name) : null
  const seen = new Set()
  for (const f of e.fields) {
    if (e.tenants && f.key === 'orgId') throw new Error(`"${f.name}": orgId is added automatically in an app with organizations; pick another field name`)
    if (seen.has(f.key)) throw new Error(`field "${f.name}" is listed twice`)
    seen.add(f.key)
  }
  e.labelField = e.fields.find((f) => f.type === 'text' && f.required) ?? e.fields.find((f) => f.type === 'text' || f.type === 'email') ?? null

  // Refuse anything that already exists.
  const taken = [`app/db/${plural}.ts`, `app/api/${plural}.ts`, `app/ui/pages/${e.Plural}.tsx`, `app/ui/pages/${e.Singular}Card.tsx`, `app/test/${plural}.test.ts`].filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${plural} already exists (${taken.join(', ')}); pick another name or edit those files`)
  if (findTable(root, plural)) throw new Error(`a table named ${plural} already exists in app/db; pick another name`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (indexText.includes(`'/${plural}'`) || indexText.includes(` ${e.routes} `) || indexText.includes(`{ ${e.routes} }`)) throw new Error(`/api/${plural} is already mounted in app/api/index.ts; pick another name`)

  for (const f of e.fields.filter((f) => f.type === 'ref')) {
    if (f.refTable === plural) throw new Error(`${f.name}:ref:${plural}: a link to the same table is not generated; add it by hand`)
    f.link = resolveLink(root, config, { table: f.refTable, kind: 'ref', name: f.name, key: f.key, required: f.required, title: labelOf(f) })
    e.links.push(f.link)
  }
  if (opts.parent) {
    const parentSingular = config.entities?.[opts.parent]?.singular ?? singularOf(opts.parent)
    const key = `${parentSingular}Id`
    if (e.fields.some((f) => f.key === key)) throw new Error(`"${key}" is added by --parent; remove it from the fields`)
    e.parent = resolveLink(root, config, { table: opts.parent, kind: 'parent', name: parentSingular, key, required: true, title: pascal(words(parentSingular)) })
    e.links.push(e.parent)
  }
  for (const L of e.links) if (e.fields.some((f) => f.key === L.alias)) throw new Error(`field "${L.alias}" clashes with the name of the linked ${L.singular}; rename it`)
  // Two links to one table: only the first gets the tab on that table's page.
  const tabbed = new Set()
  for (const L of e.links) {
    if (L.tabs && tabbed.has(L.table)) L.tabs = null
    if (L.tabs) tabbed.add(L.table)
  }

  const snap = snapshot ? takeSnapshot(root, `before add entity ${plural}`) : null
  const activity = ensureActivity(root)
  e.logFrom = activity.from
  const files = {
    [`app/db/${plural}.ts`]: dbFile(e),
    [`app/api/${plural}.ts`]: apiFile(e),
    [`app/ui/pages/${e.Plural}.tsx`]: listPage(e),
    [`app/ui/pages/${e.Singular}Card.tsx`]: cardPage(e),
    [`app/test/${plural}.test.ts`]: testFile(e),
  }
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text)
  const inserts = [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${plural}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${e.routes} } from './${plural}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${e.url}', ${e.routes})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${e.Plural} } from './pages/${e.Plural}'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${e.Singular}Card } from './pages/${e.Singular}Card'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${e.url}', title: ${tr(e.title)}, component: ${e.Plural} },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${e.url}/:id', title: ${tr(e.singularTitle)}, component: ${e.Singular}Card },` },
  ]
  const tabs = []
  for (const L of e.links.filter((l) => l.tabs)) {
    const comp = `${e.Plural}Of${pascal(L.singular)}`
    inserts.push(
      { file: L.tabs.file, marker: L.tabs.imports, line: `import { ${comp} } from './${e.Plural}'` },
      // A generated record page has the row as r; the frozen crm contact page passes contactId.
      { file: L.tabs.file, marker: L.tabs.marker, line: `{ key: '${e.url}', title: ${tr(e.title)}, content: <${comp} ${L.key}={${config.entities?.[L.table] ? 'r.id' : L.key}} /> },` },
    )
    tabs.push(`/#/${L.url}/:id`)
  }
  for (const ins of inserts) insertAtMarker(root, ins)
  const todo = config.lang === 'ru' ? addTranslationStubs(root, e) : []

  // What crmrails add form (and the next add entity) need to know about this entity.
  const fresh = loadConfig(root)
  fresh.entities = {
    ...fresh.entities,
    [plural]: {
      singular,
      label: e.labelField?.key ?? null,
      shared: e.shared,
      ledger: e.ledger,
      parent: e.parent?.table ?? null,
      fields: e.fields.map((f) => ({ name: f.name, type: f.type, key: f.key, required: f.required, ...(f.unique ? { unique: true } : {}), ...(f.label ? { label: f.label } : {}), ...(f.refTable ? { ref: f.refTable } : {}), ...(f.values.length ? { values: f.values } : {}) })),
    },
  }
  saveConfig(root, fresh)

  const out = entitySummary(e, Object.keys(files), tabs, activity.installed)
  if (snap) out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(`translate in app/locales/ru.ts (// TODO translate): ${todo.map((x) => `'${x}'`).join(', ')}`)
  if (migrate) {
    if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
    else out.push('next: bunx crmrails db')
  }
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

/** How a field travels in JSON, for the summary: "make* text", "priceCents int cents", "contactId id of contacts". */
function jsonOf(f) {
  const what = {
    text: 'text',
    email: 'email',
    int: 'int',
    money: 'int cents',
    date: "date '2026-05-01'",
    datetime: 'ISO time',
    bool: 'true/false',
    enum: f.values.join('|'),
    status: `${f.values.join('|')}, starts at ${f.values[0]}, PATCH only`,
    ref: `id of ${f.refTable}`,
  }[f.type]
  return `${f.key}${f.required && f.type !== 'status' ? '*' : ''} ${what}${f.unique ? ' unique' : ''}`
}

/**
 * What `add entity` made, in a few lines, so an agent need not open the files to learn it:
 * routes with methods, the JSON body, pages, files, and where business rules go.
 */
function entitySummary(e, files, tabs, activityAdded) {
  const T = e.url
  const kind = e.shared ? 'shared: everyone signed in reads' + (e.ledger ? '' : '; the creator or an admin edits') : 'owned: managers see their own, admins all' + (e.parent?.owned ? `; rows follow their ${words(e.parent.singular)}'s owner` : '')
  const out = [`added ${e.plural} (${kind}${e.ledger ? '; ledger: rows are only added' : ''}${e.tenants ? '; inside one organization' : ''})`]
  const filters = e.links.length ? `; list filters ${e.links.map((L) => `?${L.key}=`).join(' ')}` : ''
  out.push(`  api    GET POST /api/${T} · ${e.ledger ? 'GET' : 'GET PATCH DELETE'} /api/${T}/:id${filters}`)
  const body = [...e.fields.map(jsonOf), ...(e.parent ? [`${e.parent.key}* id of ${e.parent.table}`] : [])]
  out.push(`  json   ${body.join(', ')}${body.some((b) => /^\w+\*/.test(b)) ? ' (* required)' : ''}${e.tenants ? '; orgId comes from the session' : ''}`)
  const pages = [`/#/${T} (list${e.kanban ? ', lanes' : ''})`, `/#/${T}/:id (record)`, ...tabs.map((t) => `tab on ${t}`)]
  if (activityAdded) pages.push('/#/activity (activity log, new)')
  out.push(`  pages  ${pages.join(', ')}`)
  out.push(`  files  ${files.join(' ')}`)
  const flow = e.flow ? `; allowed ${words(e.status.name)} moves: ${e.status.constName}_FLOW in app/db/${T}.ts` : ''
  out.push(`  rules  business rules go in app/api/${T}.ts (${e.ledger ? '.post' : '.post / .patch'}, before the db call)${flow}; a test for each in app/test/${T}.test.ts`)
  return out
}

/** Keys of every app/locales/ru*.ts dictionary. */
export function localeKeys(root) {
  const dir = join(root, 'app', 'locales')
  const keys = new Set()
  for (const f of listFiles(dir).filter((f) => /^ru(\.[\w-]+)?\.ts$/.test(f))) {
    for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:/gm)) keys.add(m[2].replace(/\\(.)/g, '$1'))
  }
  return keys
}

/** In a Russian app: English texts the pages show, added to app/locales/ru.ts with a TODO, unless translated already. */
export function addTranslationStubs(root, e) {
  const english = []
  const ascii = (s) => !/[^\x00-\x7f]/.test(s)
  if (ascii(e.title)) english.push(e.title)
  if (ascii(e.singularTitle)) english.push(e.singularTitle)
  for (const f of e.fields) {
    if (!f.label) english.push(labelOf(f))
    if (isChoice(f)) english.push(...f.values)
  }
  if (e.parent && ascii(e.parent.title)) english.push(e.parent.title)
  const have = localeKeys(root)
  const added = []
  // Server messages name the record in English ("car not found"); the browser translates the name.
  const name = words(e.singular)
  if (!have.has(name)) {
    if (ascii(e.singularTitle)) english.push(name)
    else insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(name)}: ${lit(e.singularTitle.toLowerCase())},` })
  }
  for (const text of new Set(english)) {
    if (have.has(text)) continue
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(text)}: ${lit(text)}, // TODO translate` })
    added.push(text)
  }
  return added
}
