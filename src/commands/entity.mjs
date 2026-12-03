// crmrails add entity <plural> [field:type[!][,unique][=Label] ...] [--parent <table>] [--shared] [--ledger] ...
// Writes plain Drizzle/Hono/React files (and a test) for a new kind of record and wires them in at the markers.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, listFiles, loadConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { EXTERNAL_COLUMNS, EXTERNAL_COMMENT, externalIndex } from './external.mjs'

const USAGE = `usage: crmrails add entity <plural> [field:type[!][,unique][=Label] ...] [--parent <table>] [--shared] [--ledger [--signed a,b]] [--external]
                                    [--singular <name>] [--title <plural label>] [--singular-title <label>]
  types: text, int, money, date, datetime (day and time), bool, enum(a|b|c); "!" = required
  ,unique  = no two rows with the same value (per owner on owned tables, global with --shared); a duplicate answers 409
  =Label   = what people see, e.g. make:text!=Марка (default: the field name in English words)
  --ledger = append-only rows (stock moves, payments): no edit or delete; int and money must be above zero unless listed in --signed
  --external = externalSource/externalId columns for crmrails import (updates rows it imported before)
  example: crmrails add entity cars make:text! model:text vin:text,unique year:int price:money --parent contacts`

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

/** "make:text!" → { name: 'make', type: 'text', required: true, key: 'make', column: 'make' }; "vin:text,unique=VIN" adds unique and label. */
export function parseField(spec) {
  const m = spec.match(/^([a-z][a-zA-Z0-9]*):(text|int|money|datetime|date|bool|enum\(([^)]*)\))(!?)(,unique)?(?:=([\s\S]+))?$/)
  if (!m) throw new Error(`cannot read field "${spec}". Write name:type, e.g. make:text! year:int vin:text!,unique price:money=Цена status:enum(new|done)\n${USAGE}`)
  const [, name, rawType, enumList, bang, uniq, label] = m
  const type = rawType.startsWith('enum') ? 'enum' : rawType
  const values = type === 'enum' ? enumList.split('|').map((v) => v.trim()).filter(Boolean) : []
  if (type === 'enum' && (!values.length || values.some((v) => !/^[A-Za-z0-9_ -]+$/.test(v)))) throw new Error(`enum values for "${name}" must be letters, digits, space, _ or -, separated by |`)
  const key = type === 'money' ? `${name}Cents` : name
  if (RESERVED.has(key)) throw new Error(`"${name}" is added automatically; pick another field name`)
  if (uniq && type === 'bool') throw new Error(`"${name}": a yes/no field cannot be unique`)
  if (label !== undefined && !label.trim()) throw new Error(`"${name}": the label after = is empty`)
  return { name, type, values, required: bang === '!', unique: !!uniq, label: label?.trim() ?? null, key, column: snake(key) }
}

function parseArgs(argv) {
  const out = { plural: null, fields: [], parent: null, shared: false, singular: null, ledger: false, signed: [], title: null, singularTitle: null, external: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--ledger') out.ledger = true
    else if (a === '--external') out.external = true
    else if (a === '--signed') out.signed = (argv[++i] ?? '').split(',').filter(Boolean)
    else if (a.startsWith('--signed=')) out.signed = a.slice(9).split(',').filter(Boolean)
    else if (a === '--title') out.title = argv[++i]
    else if (a.startsWith('--title=')) out.title = a.slice(8)
    else if (a === '--singular-title') out.singularTitle = argv[++i]
    else if (a.startsWith('--singular-title=')) out.singularTitle = a.slice(17)
    else if (a === '--parent') out.parent = argv[++i]
    else if (a.startsWith('--parent=')) out.parent = a.slice(9)
    else if (a === '--singular') out.singular = argv[++i]
    else if (a.startsWith('--singular=')) out.singular = a.slice(11)
    else if (a === '--shared') out.shared = true
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}\n${USAGE}`)
    else if (!out.plural) out.plural = a
    else out.fields.push(parseField(a))
  }
  if (!out.plural) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*s$/.test(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. cars, invoices, serviceOrders`)
  if (out.parent !== null && !/^[a-z][a-zA-Z0-9]*$/.test(out.parent ?? '')) throw new Error(`--parent needs a table name, e.g. --parent contacts`)
  for (const n of out.signed) if (!out.fields.some((f) => f.name === n)) throw new Error(`--signed ${n}: there is no field "${n}"`)
  if (out.signed.length && !out.ledger) throw new Error('--signed only makes sense with --ledger')
  if (out.title !== null && !out.title?.trim()) throw new Error('--title needs a label, e.g. --title Автомобили')
  if (out.singularTitle !== null && !out.singularTitle?.trim()) throw new Error('--singular-title needs a label, e.g. --singular-title Автомобиль')
  return out
}

/** Find `export const <name> = sqliteTable(` in app/db/*.ts. */
function findTable(root, name) {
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
const lit = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
/** t('...') for text people see (app/i18n.ts). */
const tr = (s) => `t(${lit(s)})`
/** What people see for a field: its =Label, or the field name in English words. */
const labelOf = (f) => f.label ?? pascal(words(f.name))

/** Names from `candidates` that the generated code uses (so imports list only what is needed). */
const used = (code, candidates) => candidates.filter((n) => new RegExp(`(^|[^\\w.$'])${n.replace('$', '\\$')}\\b`).test(code))

function dbFile(e) {
  const lines = []
  for (const f of e.fields.filter((f) => f.type === 'enum')) {
    lines.push(`export const ${f.constName} = [${f.values.map((v) => lit(v)).join(', ')}] as const`)
  }
  if (e.fields.some((f) => f.type === 'enum')) lines.push('')
  lines.push(`export const ${e.plural} = sqliteTable(`)
  lines.push(`  '${e.sql}',`)
  lines.push(`  {`)
  lines.push(`    id: integer('id').primaryKey({ autoIncrement: true }),`)
  for (const f of e.fields) {
    const nn = f.required ? '.notNull()' : ''
    const col = {
      text: `text('${f.column}')${nn}`,
      int: `integer('${f.column}')${nn}`,
      money: `integer('${f.column}')${nn}`,
      date: `integer('${f.column}', { mode: 'timestamp' })${nn}`,
      datetime: `integer('${f.column}', { mode: 'timestamp' })${nn}`,
      bool: `integer('${f.column}', { mode: 'boolean' })${f.required ? '.notNull().default(false)' : ''}`,
      enum: `text('${f.column}', { enum: ${f.constName} })${nn}`,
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
  lines.push(`    createdAt: integer('created_at', { mode: 'timestamp' })`)
  lines.push(`      .notNull()`)
  lines.push(`      .$defaultFn(() => new Date()),`)
  lines.push(`  },`)
  const idx = [`index('${e.sql}_${snake(e.ownerKey).replace(/_id$/, '')}').on(t.${e.ownerKey})`]
  if (e.parent) idx.push(`index('${e.sql}_${snake(e.parent.key).replace(/_id$/, '')}').on(t.${e.parent.key})`)
  for (const f of e.fields.filter((f) => f.unique)) {
    // Owned rows: unique per owner, so a 409 never tells a manager what another manager stored.
    idx.push(e.shared ? `uniqueIndex('${e.sql}_${f.column}').on(t.${f.key})` : `uniqueIndex('${e.sql}_${f.column}_owner').on(t.${e.ownerKey}, t.${f.key})`)
  }
  if (e.external) idx.push(externalIndex(e.sql))
  if (idx.length > 2) {
    lines.push(`  (t) => [`)
    for (const i of idx) lines.push(`    ${i},`)
    lines.push(`  ],`)
  } else lines.push(`  (t) => [${idx.join(', ')}],`)
  lines.push(`)`)
  const body = lines.join('\n')
  const head = []
  head.push(`// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. Edit freely, then run bunx crmrails db.`)
  head.push(e.shared ? `// Shared data: every signed-in user sees all rows; only the creator or an admin may change them.` : `// Every row has an owner: managers see only their own rows, admins see all.`)
  if (e.ledger) head.push(`// A ledger: rows are only ever added (no edit, no delete); corrections are new rows.`)
  head.push(`import { ${used(body, ['sqliteTable', 'text', 'integer', 'index', 'uniqueIndex']).join(', ')} } from 'drizzle-orm/sqlite-core'`)
  head.push(`import { users } from './auth'`)
  if (e.parent) head.push(`import { ${e.parent.table} } from './${e.parent.file}'`)
  return head.join('\n') + '\n\n' + body + '\n'
}

function zodOf(f) {
  let base = {
    text: f.required ? 'z.string().trim().min(1)' : 'z.string().trim()',
    // Bounded so that sums over many rows (stock balance, totals) stay exact in JS and never overflow SQLite.
    int: 'z.number().int().min(-1_000_000_000).max(1_000_000_000)',
    money: 'z.number().int().min(-1_000_000_000_000).max(1_000_000_000_000)',
    date: 'z.coerce.date()',
    datetime: 'z.coerce.date()',
    bool: 'z.boolean()',
    enum: `z.enum(${f.constName})`,
  }[f.type]
  if (f.positive) base += '.positive()'
  if (f.required) return base
  return `${base}.nullable().optional()`
}

function apiFile(e) {
  const S = e.singular
  const P = e.parent
  const owned = !e.shared
  // A row of an owned table under an owned parent belongs to the parent's owner (see ownerOf below).
  const inherit = owned && !!P?.owned
  const uniques = e.fields.filter((f) => f.unique)
  const label = e.labelField ? `String(row.${e.labelField.key} ?? '#' + row.id)` : '`#${row.id}`'
  const log = (action) => (e.crm ? `\n    logActivity(user, '${S}', row.id, '${action}', ${label})` : '')
  const write = (expr) => (uniques.length ? `refuseDuplicates(() =>\n      ${expr.replace(/\n/g, '\n  ')},\n    )` : expr)
  const ownerFn = P ? `ownerOf${pascal(P.singular)}` : ''
  const L = []
  L.push(`const input = z.object({`)
  for (const f of e.fields) L.push(`  ${f.key}: ${zodOf(f)},`)
  if (P) L.push(`  ${P.key}: z.number().int(),`)
  L.push(`})`)
  L.push('')
  if (!owned && !e.ledger) {
    L.push(`/** The row, if it exists and this user may change it (its creator or an admin). */`)
    L.push(`function editable(user: SessionUser, id: number) {`)
    L.push(`  const row = db.select().from(${e.plural}).where(eq(${e.plural}.id, id)).get()`)
    L.push(`  if (!row) notFound('${words(S)}')`)
    L.push(`  if (user.role !== 'admin' && row.createdBy !== user.id) throw new HTTPException(403, { message: 'only the person who added it or an admin can change this' })`)
    L.push(`  return row`)
    L.push(`}`)
    L.push('')
  }
  if (owned) {
    L.push(`/** Row \`id\`, if this user may see it. */`)
    L.push(`const visibleRow = (user: SessionUser, id: number) => and(eq(${e.plural}.id, id), visibleTo(user, ${e.plural}.ownerId))`)
    L.push('')
  }
  if (inherit) {
    L.push(`/**`)
    L.push(` * The owner of ${P.singular} \`id\`, if this user may see it (404 otherwise).`)
    L.push(` * New ${words(e.plural)} belong to their ${words(P.singular)}'s owner, not to whoever typed them in: when an admin`)
    L.push(` * adds one to a manager's ${words(P.singular)}, that manager sees it.`)
    L.push(` */`)
    L.push(`function ${ownerFn}(user: SessionUser, id: number) {`)
    L.push(`  const parent = db`)
    L.push(`    .select({ ownerId: ${P.table}.ownerId })`)
    L.push(`    .from(${P.table})`)
    L.push(`    .where(and(eq(${P.table}.id, id), visibleTo(user, ${P.table}.ownerId)))`)
    L.push(`    .get()`)
    L.push(`  if (!parent) notFound('${words(P.singular)}')`)
    L.push(`  return parent.ownerId`)
    L.push(`}`)
    L.push('')
  }
  if (uniques.length) {
    L.push(`/** A second row with the same ${uniques.map((f) => words(f.name)).join(' or ')} answers 409 instead of a server error. */`)
    L.push(`function refuseDuplicates<T>(save: () => T): T {`)
    L.push(`  try {`)
    L.push(`    return save()`)
    L.push(`  } catch (e) {`)
    L.push(`    const text = \`\${(e as Error).message} \${String((e as { cause?: unknown }).cause ?? '')}\``)
    for (const f of uniques) {
      L.push(`    if (text.includes('UNIQUE constraint failed') && text.includes('${e.sql}.${f.column}')) throw new HTTPException(409, { message: '${words(f.name)} already exists' })`)
    }
    L.push(`    throw e`)
    L.push(`  }`)
    L.push(`}`)
    L.push('')
  }
  L.push(`export const ${e.routes} = new Hono<Env>()`)
  L.push(`  .use('*', requireUser)`)
  if (P) L.push(`  // ?${P.key}= — only the ${words(e.plural)} of one ${words(P.singular)} (for its record page)`)
  const q = P ? `z.object({ ${P.key}: z.coerce.number().int().optional() })` : `z.object({})`
  L.push(`  .get('/', query(${q}), (c) => {`)
  if (P) L.push(`    const { ${P.key} } = c.req.valid('query')`)
  const filters = [...(owned ? [`visibleTo(c.get('user'), ${e.plural}.ownerId)`] : []), ...(P ? [`${P.key} === undefined ? undefined : eq(${e.plural}.${P.key}, ${P.key})`] : [])]
  const where = filters.length === 0 ? '' : filters.length === 1 ? `\n      .where(${filters[0]})` : `\n      .where(and(${filters.join(', ')}))`
  L.push(`    const rows = db\n      .select()\n      .from(${e.plural})${where}\n      .orderBy(desc(${e.plural}.id))\n      .all()`)
  L.push(`    return c.json(rows)`)
  L.push(`  })`)
  L.push(`  .get('/:id', (c) => {`)
  L.push(
    owned
      ? `    const row = db.select().from(${e.plural}).where(visibleRow(c.get('user'), Number(c.req.param('id')))).get()`
      : `    const row = db.select().from(${e.plural}).where(eq(${e.plural}.id, Number(c.req.param('id')))).get()`,
  )
  L.push(`    if (!row) notFound('${words(S)}')`)
  L.push(`    return c.json(row)`)
  L.push(`  })`)
  L.push(`  .post('/', body(input), (c) => {`)
  L.push(`    const user = c.get('user')`)
  L.push(`    const data = c.req.valid('json')`)
  if (inherit) {
    L.push(`    const ownerId = ${ownerFn}(user, data.${P.key})`)
    L.push(`    const row = ${write(`db\n      .insert(${e.plural})\n      .values({ ...data, ownerId })\n      .returning()\n      .get()`)}${log('created')}`)
  } else {
    if (P) L.push(`    assertVisible(user, ${P.table}, data.${P.key}, '${words(P.singular)}')`)
    L.push(`    const row = ${write(`db\n      .insert(${e.plural})\n      .values({ ...data, ${e.ownerKey}: user.id })\n      .returning()\n      .get()`)}${log('created')}`)
  }
  L.push(`    return c.json(row)`)
  L.push(`  })`)
  if (!e.ledger) {
    L.push(`  .patch('/:id', body(input.partial()), (c) => {`)
    L.push(`    const user = c.get('user')`)
    L.push(`    const id = Number(c.req.param('id'))`)
    L.push(`    const data = c.req.valid('json')`)
    if (inherit) {
      L.push(`    // Moved to another ${words(P.singular)}: it now belongs to that ${words(P.singular)}'s owner.`)
      L.push(`    const owner = data.${P.key} === undefined ? {} : { ownerId: ${ownerFn}(user, data.${P.key}) }`)
      L.push(`    const row = ${write(`db.update(${e.plural}).set({ ...data, ...owner }).where(visibleRow(user, id)).returning().get()`)}`)
      L.push(`    if (!row) notFound('${words(S)}')${log('updated')}`)
    } else {
      if (P) L.push(`    assertVisible(user, ${P.table}, data.${P.key}, '${words(P.singular)}')`)
      if (owned) {
        L.push(`    const row = ${write(`db.update(${e.plural}).set(data).where(visibleRow(user, id)).returning().get()`)}`)
        L.push(`    if (!row) notFound('${words(S)}')${log('updated')}`)
      } else {
        L.push(`    editable(user, id)`)
        L.push(`    const row = ${write(`db.update(${e.plural}).set(data).where(eq(${e.plural}.id, id)).returning().get()`)}`)
        L.push(`    if (!row) notFound('${words(S)}')${log('updated')}`)
      }
    }
    L.push(`    return c.json(row)`)
    L.push(`  })`)
    L.push(`  .delete('/:id', (c) => {`)
    L.push(`    const user = c.get('user')`)
    L.push(`    const id = Number(c.req.param('id'))`)
    if (owned) {
      L.push(`    const row = db.delete(${e.plural}).where(visibleRow(user, id)).returning().get()`)
      L.push(`    if (!row) notFound('${words(S)}')${log('deleted')}`)
    } else {
      L.push(`    editable(user, id)`)
      L.push(`    const row = db.delete(${e.plural}).where(eq(${e.plural}.id, id)).returning().get()`)
      L.push(`    if (!row) notFound('${words(S)}')${log('deleted')}`)
    }
    L.push(`    return c.json({ ok: true })`)
    L.push(`  })`)
  }
  const code = L.join('\n')
  const schemaImports = [e.plural, ...(P ? [P.table] : []), ...e.fields.filter((f) => f.type === 'enum').map((f) => f.constName)]
  const H = []
  H.push(`// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. Edit freely; tests in app/test/${e.plural}.test.ts.`)
  H.push(
    owned
      ? `// Every query keeps visibleTo(user, ${e.plural}.ownerId); crmrails check calls these routes as another manager.`
      : `// Shared data: everyone signed in reads all rows${e.ledger ? '' : '; only the creator (createdBy) or an admin may change them'}.`,
  )
  if (e.ledger) H.push(`// A ledger: rows are only added. There is no PATCH or DELETE on purpose; a correction is a new row.`)
  H.push(`import { Hono } from 'hono'`)
  if (code.includes('HTTPException')) H.push(`import { HTTPException } from 'hono/http-exception'`)
  H.push(`import { z } from 'zod'`)
  H.push(`import { ${used(code, ['and', 'desc', 'eq']).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${schemaImports.join(', ')} } from '../db/schema'`)
  H.push(`import { ${used(code, ['requireUser', 'type Env', 'type SessionUser'].map((x) => x.replace('type ', ''))).map((n) => (n === 'requireUser' ? n : `type ${n}`)).join(', ')} } from './_guard'`)
  H.push(`import { ${used(code, ['body', 'query']).join(', ')} } from './_validate'`)
  H.push(`import { ${used(code, ['assertVisible', 'notFound', 'visibleTo']).join(', ')} } from './_owned'`)
  if (e.crm) H.push(`import { logActivity } from './_crm'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

/** Form state keys and how each becomes JSON. */
function formParts(e) {
  const init = []
  const toJson = []
  const fromRow = []
  for (const f of e.fields) {
    const k = f.name
    if (f.type === 'bool') {
      init.push(`${k}: false`)
      toJson.push(`${f.key}: f.${k}`)
      fromRow.push(`${k}: !!r.${f.key}`)
      continue
    }
    init.push(f.type === 'enum' ? `${k}: ${f.required ? `${f.constName}[0]` : "''"} as string` : `${k}: ''`)
    const val = {
      text: f.required ? `f.${k}` : `f.${k} || null`,
      int: f.required ? `Number(f.${k})` : `f.${k} === '' ? null : Number(f.${k})`,
      money: f.required ? `Math.round(Number(f.${k}) * 100)` : `f.${k} === '' ? null : Math.round(Number(f.${k}) * 100)`,
      date: f.required ? `f.${k}` : `f.${k} || null`,
      // datetime-local is local time without a zone; send the instant.
      datetime: f.required ? `fromLocalInput(f.${k})` : `f.${k} ? fromLocalInput(f.${k}) : null`,
      enum: f.required ? `f.${k} as (typeof ${f.constName})[number]` : `(f.${k} || null) as (typeof ${f.constName})[number] | null`,
    }[f.type]
    toJson.push(`${f.key}: ${val}`)
    const back = {
      text: `r.${f.key} ?? ''`,
      int: `r.${f.key} == null ? '' : String(r.${f.key})`,
      money: `r.${f.key} == null ? '' : String(r.${f.key} / 100)`,
      date: `r.${f.key} ? String(r.${f.key}).slice(0, 10) : ''`,
      datetime: `toLocalInput(r.${f.key})`,
      enum: `r.${f.key} ?? ''`,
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

function formFields(e, indent) {
  const pad = ' '.repeat(indent)
  const out = []
  for (const f of e.fields) {
    const req = f.required ? ' required' : ''
    let input
    if (f.type === 'bool') input = `<input type="checkbox" checked={form.${f.name}} onChange={(e) => setForm({ ...form, ${f.name}: e.target.checked })} />`
    else if (f.type === 'enum')
      input = `<Select value={form.${f.name}} onChange={set('${f.name}')} options={[${f.required ? '' : "{ value: '', label: '—' }, "}...${f.constName}.map((v) => ({ value: v, label: t(v) }))]} />`
    else {
      const type = { text: '', int: ' type="number" step="1"', money: ' type="number" step="0.01"', date: ' type="date"', datetime: ' type="datetime-local"' }[f.type]
      input = `<Input${type} value={form.${f.name}} onChange={set('${f.name}')}${req} />`
    }
    out.push(`${pad}<Field label={${tr(labelOf(f))}}>`, `${pad}  ${input}`, `${pad}</Field>`)
  }
  if (e.parent) {
    out.push(
      `${pad}<Field label={${tr(e.parent.title)}}>`,
      `${pad}  <Select value={form.${e.parent.key}} onChange={set('${e.parent.key}')} required options={[{ value: '', label: '—' }, ...(parents.data ?? []).map((p) => ({ value: p.id, label: String(p.${e.parent.label}) }))]} />`,
      `${pad}</Field>`,
    )
  }
  return out.join('\n')
}

function cellOf(f, row) {
  return {
    text: `${row}.${f.key}`,
    int: `${row}.${f.key}`,
    money: `${row}.${f.key} == null ? '' : money(${row}.${f.key})`,
    date: `${row}.${f.key} ? date(${row}.${f.key}) : ''`,
    datetime: `${row}.${f.key} ? dateTime(${row}.${f.key}) : ''`,
    bool: `${row}.${f.key} ? t('yes') : t('no')`,
    enum: `${row}.${f.key} ? t(${row}.${f.key}) : ''`,
  }[f.type]
}

const KIT = ['Button', 'Card', 'DetailList', 'ErrorText', 'Field', 'Input', 'Select', 'Table', 'date', 'dateTime', 'fromLocalInput', 'link', 'money', 'toLocalInput', 'useAction', 'useQuery']
/** The import lines of a page, from what its code uses. */
function pageImports(e, code, { params = false } = {}) {
  const enums = e.fields.filter((f) => f.type === 'enum').map((f) => f.constName)
  const L = []
  const react = used(code, ['useState', 'FormEvent'])
  if (react.length) L.push(`import { ${react.map((n) => (n === 'FormEvent' ? 'type FormEvent' : n)).join(', ')} } from 'react'`)
  L.push(`import { client, call } from '../api'`)
  if (params) L.push(`import { useParams } from '../App'`)
  L.push(`import { ${used(code, KIT).join(', ')} } from '../kit'`)
  L.push(`import { t } from '../../i18n'`)
  if (enums.length && used(code, enums).length) L.push(`import { ${used(code, enums).join(', ')} } from '../../db/${e.plural}'`)
  return L.join('\n')
}

function listPage(e) {
  const { init, toJson } = formParts(e)
  const labelCell = e.labelField ? `r.${e.labelField.key} || '#' + r.id` : "'#' + r.id"
  const cols = [`{ key: 'name', title: ${tr(e.labelField ? labelOf(e.labelField) : e.singularTitle)}, render: (r) => <a href={link('/${e.url}/:id', { id: r.id })}>{${labelCell}}</a> }`]
  for (const f of e.fields.filter((f) => f !== e.labelField)) cols.push(`{ key: '${f.key}', title: ${tr(labelOf(f))}, render: (r) => ${cellOf(f, 'r')} }`)
  const L = []
  L.push(`const empty = { ${init.join(', ')} }`)
  L.push('')
  L.push(`export function ${e.Plural}() {`)
  L.push(`  const rows = useQuery(() => call(client.api.${e.url}.$get({ query: {} })))`)
  if (e.parent) L.push(`  const parents = useQuery(() => call(client.api.${e.parent.url}.$get(${e.parent.listArgs})))`)
  L.push(`  const [form, setForm] = useState(empty)`)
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
  L.push(`        <ErrorText error={rows.error} />`)
  L.push(`        <Table`)
  L.push(`          rows={rows.data}`)
  L.push(`          columns={[`)
  for (const c of cols) L.push(`            ${c},`)
  L.push(`          ]}`)
  L.push(`        />`)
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
  if (e.parent?.tabs) {
    const P = pascal(e.parent.singular)
    L.push('')
    L.push(`/** The ${words(e.plural)} of one ${words(e.parent.singular)}: a tab on its page (app/ui/pages/${P}Card.tsx). */`)
    L.push(`export function ${e.Plural}Of${P}({ ${e.parent.key} }: { ${e.parent.key}: number }) {`)
    L.push(`  const rows = useQuery(() => call(client.api.${e.url}.$get({ query: { ${e.parent.key}: String(${e.parent.key}) } })), [${e.parent.key}])`)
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
  const head = `// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. A table and a form; each row opens its record page.`
  return `${head}\n${pageImports(e, code)}\n\n${code}\n`
}

function cardPage(e) {
  const { toJson, fromRow } = formParts(e)
  const S = tr(e.singularTitle)
  const title = e.labelField ? `String(r.${e.labelField.key} || ${S} + ' #' + r.id)` : `${S} + ' #' + r.id`
  const items = e.fields.map((f) => `{ label: ${tr(labelOf(f))}, value: ${cellOf(f, 'r')} }`)
  if (e.parent) {
    const value = e.parent.hasCard ? `<a href={link('/${e.parent.url}/:id', { id: r.${e.parent.key} })}>{${tr(e.parent.title)}} #{r.${e.parent.key}}</a>` : `r.${e.parent.key}`
    items.push(`{ label: ${tr(e.parent.title)}, value: ${value} }`)
  }
  items.push(`{ label: t('Added'), value: date(r.createdAt) }`)
  const edit = !e.ledger
  const L = []
  L.push(`export function ${e.Singular}Card() {`)
  L.push(`  const { id } = useParams<{ id: string }>()`)
  L.push(`  const row = useQuery(() => call(client.api.${e.url}[':id'].$get({ param: { id } })), [id])`)
  if (e.parent && edit) L.push(`  const parents = useQuery(() => call(client.api.${e.parent.url}.$get(${e.parent.listArgs})))`)
  if (e.crm) L.push(`  const history = useQuery(() => call(client.api.activity.$get({ query: { entity: '${e.singular}', entityId: id } })), [id])`)
  if (edit) {
    L.push(`  const toForm = (r: NonNullable<typeof row.data>) => ({ ${fromRow.join(', ')} })`)
    L.push(`  const [form, setForm] = useState<ReturnType<typeof toForm> | null>(null)`)
    L.push(`  const save = useAction(async () => {`)
    L.push(`    if (!form) return`)
    L.push(`    const f = form`)
    L.push(`    await call(client.api.${e.url}[':id'].$patch({ param: { id }, json: { ${toJson.join(', ')} } }))`)
    L.push(`    setForm(null)`)
    L.push(`    row.reload()`)
    if (e.crm) L.push(`    history.reload()`)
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
    L.push(formFields(e, 12))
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
  if (e.crm) {
    L.push(`      <Card title={t('History')}>`)
    L.push(`        <Table`)
    L.push(`          rows={history.data}`)
    L.push(`          empty={t('No changes yet')}`)
    L.push(`          columns={[`)
    L.push(`            { key: 'when', title: t('When'), render: (a) => dateTime(a.createdAt) },`)
    L.push(`            { key: 'who', title: t('Who'), render: (a) => a.userName },`)
    L.push(`            { key: 'what', title: t('What'), render: (a) => \`\${t(a.action)}: \${a.summary}\` },`)
    L.push(`          ]}`)
    L.push(`        />`)
    L.push(`      </Card>`)
  }
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  const code = L.join('\n')
  const head = `// One ${words(e.singular)}: /#/${e.url}/<id>. Generated by \`crmrails add entity\`; add tabs for related records here.`
  return `${head}\n${pageImports(e, code, { params: true })}\n\n${code}\n`
}

/** A value the API accepts for field f in a generated test; n makes unique values differ between tests. */
function sampleOf(f, n) {
  if (f.unique && (f.type === 'text' || f.type === 'enum')) return f.type === 'text' ? lit(`TEST-${n}`) : lit(f.values[0])
  return {
    text: lit('Test'),
    int: f.unique ? String(1000 + n) : '1',
    money: f.unique ? String(100000 + n) : '100',
    date: lit('2026-05-01'),
    datetime: lit('2026-05-01T10:30:00.000Z'),
    bool: 'true',
    enum: lit(f.values[0]),
  }[f.type]
}

function testFile(e) {
  const P = e.parent
  const url = `/${e.url}`
  const bodyOf = (n, extra = {}) => {
    const parts = e.fields.filter((f) => f.required || f.unique).map((f) => `${f.key}: ${extra[f.key] ?? sampleOf(f, n)}`)
    if (P) parts.push(`${P.key}: ${P.singular}.id`)
    return `{ ${parts.join(', ')} }`
  }
  const parentLine = (who) => (P ? `  const ${P.singular} = seed(${P.table}${P.owned ? `, { ownerId: ${who}.user.id }` : P.createdBy ? `, { createdBy: ${who}.user.id }` : ''})\n` : '')
  const T = []
  const owned = !e.shared
  T.push(`test('a manager adds a ${words(e.singular)}${owned ? `; another manager gets 404 on it` : ' and everyone signed in sees it'}', async () => {`)
  T.push(`  const a = as('manager')`)
  T.push(`  const b = as('manager')`)
  T.push(parentLine('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(1)})`)
  T.push(`  expect(created.status).toBe(200)`)
  T.push(`  expect((await a.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(200)`)
  T.push(`  expect((await b.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(${owned ? 404 : 200})`)
  T.push(`})`)
  T.push('')
  T.push(`test('signed-out visitors get 401', async () => {`)
  T.push(`  expect((await anon().request('GET', '${url}')).status).toBe(401)`)
  T.push(`  expect((await anon().request('POST', '${url}', {})).status).toBe(401)`)
  T.push(`})`)
  const uniques = e.fields.filter((f) => f.unique)
  if (uniques.length) {
    T.push('')
    T.push(`test('the same ${uniques.map((f) => words(f.name)).join(' and ')} twice is refused with 409', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(parentLine('a') + `  const row = ${bodyOf(2)}`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(200)`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(409)`)
    T.push(`})`)
  }
  if (e.ledger) {
    T.push('')
    T.push(`test('${words(e.plural)} are only added: no PATCH, no DELETE', async () => {`)
    T.push(`  const a = as('admin')`)
    T.push(parentLine('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(3)})`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  expect((await a.request('PATCH', \`${url}/\${created.body.id}\`, {})).status).toBe(404)`)
    T.push(`  expect((await a.request('DELETE', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
    T.push(`})`)
    const pos = e.fields.find((f) => f.positive)
    if (pos) {
      T.push('')
      T.push(`test('${words(pos.name)} must be above zero', async () => {`)
      T.push(`  const a = as('manager')`)
      T.push(parentLine('a') + `  expect((await a.request('POST', '${url}', ${bodyOf(4, { [pos.key]: '0' })})).status).toBe(400)`)
      T.push(`})`)
    }
  }
  const code = T.join('\n')
  const H = []
  H.push(`// ${pascal(words(e.plural))}: tests written by \`crmrails add entity\`. crmrails check runs them.`)
  H.push(`// Add the business rules of ${words(e.plural)} here: what must be refused, what must add up.`)
  H.push(`import { expect, test } from 'bun:test'`)
  if (P) H.push(`import { ${P.table} } from '../db/schema'`)
  H.push(`import { ${used(code, ['anon', 'as', 'seed']).join(', ')} } from './harness'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- command

export async function addEntity(argv) {
  const opts = parseArgs(argv)
  const root = findRoot()
  const config = loadConfig(root)
  const crm = config.packs.includes('crm')
  const plural = opts.plural
  const singular = opts.singular ?? singularOf(plural)
  if (!/^[a-z][a-zA-Z0-9]*$/.test(singular) || singular === plural) throw new Error(`cannot make a singular of "${plural}"; pass --singular <name>`)
  const e = {
    plural,
    singular,
    Plural: pascal(plural),
    Singular: pascal(singular),
    sql: snake(plural),
    url: plural,
    routes: `${singular}Routes`,
    shared: opts.shared,
    ownerKey: opts.shared ? 'createdBy' : 'ownerId',
    ledger: opts.ledger,
    external: opts.external,
    crm,
    title: opts.title ?? pascal(words(plural)),
    singularTitle: opts.singularTitle ?? opts.title ?? pascal(words(singular)),
    fields: opts.fields.map((f) => ({
      ...f,
      positive: opts.ledger && (f.type === 'int' || f.type === 'money') && !opts.signed.includes(f.name),
      constName: `${snake(singular).toUpperCase()}_${snake(f.name).toUpperCase()}`,
    })),
    parent: null,
  }
  const seen = new Set()
  for (const f of e.fields) {
    if (seen.has(f.key)) throw new Error(`field "${f.name}" is listed twice`)
    seen.add(f.key)
  }
  e.labelField = e.fields.find((f) => f.type === 'text' && f.required) ?? e.fields.find((f) => f.type === 'text') ?? null

  // Refuse anything that already exists.
  const taken = [
    `app/db/${plural}.ts`,
    `app/api/${plural}.ts`,
    `app/ui/pages/${e.Plural}.tsx`,
    `app/ui/pages/${e.Singular}Card.tsx`,
    `app/test/${plural}.test.ts`,
  ].filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${plural} already exists (${taken.join(', ')}); pick another name or edit those files`)
  if (findTable(root, plural)) throw new Error(`a table named ${plural} already exists in app/db; pick another name`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (indexText.includes(`'/${plural}'`) || indexText.includes(` ${e.routes} `) || indexText.includes(`{ ${e.routes} }`)) throw new Error(`/api/${plural} is already mounted in app/api/index.ts; pick another name`)

  if (opts.parent) {
    const found = findTable(root, opts.parent)
    if (!found) throw new Error(`--parent ${opts.parent}: no table "export const ${opts.parent} = sqliteTable(" in app/db`)
    const parentSingular = singularOf(opts.parent)
    const label = /\bname: text\(/.test(found.text) ? 'name' : (found.text.match(/\n\s+(\w+): text\(/)?.[1] ?? 'id')
    const apiPath = join(root, 'app', 'api', `${opts.parent}.ts`)
    const apiText = existsSync(apiPath) ? readFileSync(apiPath, 'utf8') : ''
    if (!indexText.includes(`'/${opts.parent}'`)) throw new Error(`--parent ${opts.parent}: there is no /api/${opts.parent} endpoint to pick a ${parentSingular} from`)
    const pagesText = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
    e.parent = {
      table: opts.parent,
      file: found.file,
      singular: parentSingular,
      key: `${parentSingular}Id`,
      url: opts.parent,
      label,
      listArgs: /\.get\(\s*'\/'\s*,\s*query\(/.test(apiText) ? '{ query: {} }' : '',
      hasCard: pagesText.includes(`'/${opts.parent}/:id'`),
      title: pascal(words(parentSingular)),
      // Owned parent: its rows' owner is copied to the new rows (see ownerOf<Parent> in the API file).
      owned: /\bownerId\s*:/.test(found.text),
      createdBy: /\bcreatedBy\s*:/.test(found.text),
      tabs: null,
    }
    // A parent whose record page has a "// crmrails:<singular>-tabs" marker gets a tab with the children.
    const cardPath = join(root, 'app', 'ui', 'pages', `${pascal(parentSingular)}Card.tsx`)
    if (existsSync(cardPath) && readFileSync(cardPath, 'utf8').includes(`// crmrails:${parentSingular}-tabs`)) {
      e.parent.tabs = { file: `app/ui/pages/${pascal(parentSingular)}Card.tsx`, marker: `${parentSingular}-tabs`, imports: `${parentSingular}-imports` }
    }
    if (e.fields.some((f) => f.key === e.parent.key)) throw new Error(`"${e.parent.key}" is added by --parent; remove it from the fields`)
  }

  const snap = takeSnapshot(root, `before add entity ${plural}`)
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
  if (e.parent?.tabs) {
    const comp = `${e.Plural}Of${pascal(e.parent.singular)}`
    inserts.push(
      { file: e.parent.tabs.file, marker: e.parent.tabs.imports, line: `import { ${comp} } from './${e.Plural}'` },
      { file: e.parent.tabs.file, marker: e.parent.tabs.marker, line: `{ key: '${e.url}', title: ${tr(e.title)}, content: <${comp} ${e.parent.key}={${e.parent.key}} /> },` },
    )
  }
  for (const ins of inserts) insertAtMarker(root, ins)
  const todo = config.lang === 'ru' ? addTranslationStubs(root, e) : []

  const kind = e.shared ? 'shared: everyone reads' + (e.ledger ? '' : ', creator or admin edits') : 'owned: managers see their own' + (e.parent?.owned ? `, rows follow their ${words(e.parent.singular)}'s owner` : '')
  const out = [`added entity ${plural} (${kind}${e.ledger ? '; ledger: add only, no edit or delete' : ''})`, `snapshot: ${snap} (undo with "crmrails undo")`]
  out.push(`files: ${Object.keys(files).join(', ')}`)
  if (todo.length) out.push(`translate: ${todo.map((x) => `'${x}'`).join(', ')} added to app/locales/ru.ts marked // TODO translate (or pass labels: field:type=Метка, --title)`)
  out.push(`wired: app/db/schema.ts, app/api/index.ts (/api/${e.url}), app/ui/pages.ts (/#/${e.url}, /#/${e.url}/:id)`)
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
  else out.push('next: bunx crmrails db')
  if (e.parent?.tabs) {
    out.push(`tab: ${e.parent.tabs.file} shows the ${words(plural)} of each ${words(e.parent.singular)} (${e.Plural}Of${pascal(e.parent.singular)} in app/ui/pages/${e.Plural}.tsx, filtered by ?${e.parent.key}=)`)
  } else if (e.parent) {
    const Card = `${pascal(e.parent.singular)}Card`
    out.push(
      '',
      `To list ${words(plural)} on the ${words(e.parent.singular)}'s page${e.parent.hasCard ? ` (app/ui/pages/${Card}.tsx)` : ''}:`,
      `  const ${plural} = useQuery(() => call(client.api.${e.url}.$get({ query: { ${e.parent.key}: id } })), [id])`,
      `  <Table rows={${plural}.data} columns={[{ key: 'x', title: '${pascal(words(singular))}', render: (r) => <a href={link('/${e.url}/:id', { id: r.id })}>${e.labelField ? `{r.${e.labelField.key}}` : '#{r.id}'}</a> }]} />`,
      `  (e.g. as another entry in its <Tabs>)`,
    )
  }
  out.push('', `next: add the business rules of ${words(plural)} to app/test/${plural}.test.ts, then bunx crmrails check`)
  console.log(out.join('\n'))
  return 0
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

/** In a Russian app: English texts the generated pages show, added to app/locales/ru.ts with a TODO, unless translated already. */
function addTranslationStubs(root, e) {
  const english = []
  if (!/[^\x00-\x7f]/.test(e.title)) english.push(e.title)
  if (!/[^\x00-\x7f]/.test(e.singularTitle)) english.push(e.singularTitle)
  for (const f of e.fields) {
    if (!f.label) english.push(labelOf(f))
    if (f.type === 'enum') english.push(...f.values)
  }
  const have = localeKeys(root)
  const added = []
  for (const text of new Set(english)) {
    if (have.has(text)) continue
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(text)}: ${lit(text)}, // TODO translate` })
    added.push(text)
  }
  return added
}
