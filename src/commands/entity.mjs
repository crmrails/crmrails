// crmrails add entity <plural> [name:type[:required][:unique[:global]][:label=Text] ...] [--parent <table>] [--shared] [--ledger] [--kanban] [--flow ...] [--owner-from <link>|creator]
// Writes plain Drizzle/Hono/React files (and a test) for a new kind of record and wires them in at the markers.
// What it wrote is recorded in crmrails.json ("entities"), so `crmrails add form` knows the fields.
import { TABLE_FN, dialectOf } from '../lib/dialect.mjs'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyDir, findRoot, listFiles, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { ACTIVITY_DIR, TEMPLATE_DIR, TENANTS_DIR } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { EXTERNAL_COLUMNS, EXTERNAL_COMMENT, externalIndex } from './external.mjs'
import { ensureKitParts, ensureTemplateFiles } from '../lib/upgrade.mjs'
import { addGlobalUnique, addTableRight, ensureRights } from '../lib/rights.mjs'
import { addTexts, appLang, localeKeys, lit as quoted, localeFile, todoLine, written } from '../lib/i18n.mjs'

const USAGE = `usage: crmrails add entity <plural> [name:type[:required][:unique[:global]][:label=Text] ...] [--parent <table>] [--shared] [--ledger [--kind in,out] [--signed a,b]] [--external]
                                    [--kanban] [--flow a:b,c/b:c] [--owner-from <field>|creator] [--assign] [--calendar <date field>] [--singular <name>] [--title <label>] [--singular-title <label>]
  types: text email int money date datetime bool enum:a,b status:a,b,c ref:<table> file
  file          = contract:file (one file) or photos:file:many; :types=pdf,jpg,png,webp,gif,txt,csv (or images), :max=10mb;
                  uploaded and downloaded on the record page through routes that check the row's access (crmrails help files)
  status:a,b,c  = starts at a, changed by PATCH; --flow lists the allowed moves (a:b,c = from a to b or c); --kanban shows the list as lanes
  --external    = externalSource/externalId columns for crmrails import (updates rows it imported before)
  --kind in,out = (with --ledger) a required kind column; in crmrails add total the first kind adds, the others subtract
                  (in,return/out,writeoff: the kinds before / add, the ones after subtract)
  ref:<table>   = optional link (set null when the row goes); ref:<table>:required = required link (delete refused)
  :unique       = 409 on a second row with the same value of the same owner; :unique:global = across all owners (VIN, SKU)
  --owner-from  = which required link decides the owner of a new row (default: --parent, else the first required link
                  to an owned table); creator = whoever adds it
  --assign      = the owner is picked in the form (ownerId in the body: anyone on the team, for roles with reassign; default whoever adds it);
                  after a hand-over only the new owner and admins see the row (tasks are made so)
  --calendar f  = a month calendar of the rows by the date field f (crmrails add calendar <plural>.<f>)
  example: crmrails add entity deals title:text:required amount:money stage:status:new,won,lost contact:ref:contacts --kanban --flow new:won,lost
  (the older form title:text! stage:status(new|won) contact:ref(contacts) still works inside quotes)`

const RESERVED = new Set(['id', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')

/** Nouns with no plural that a table may be named by (staff, kitchenStaff); the singular is the name and one more word. */
const UNCOUNTABLE = { staff: 'Member', personnel: 'Member', equipment: 'Item', inventory: 'Item' }
const lastWord = (s) => snake(s).split('_').pop()

/** A table name the generators take: camelCase, a plural (cars, serviceOrders) or an uncountable noun (staff, equipment). */
export function validPlural(name) {
  return /^[a-z][a-zA-Z0-9]*$/.test(name ?? '') && (/s$/.test(name) || lastWord(name) in UNCOUNTABLE)
}

/** 'a' or 'an' before a word: an employee, an hour, a user, a unit. */
export function an(word) {
  const w = String(word).toLowerCase()
  const vowel = /^[aeio]/.test(w) ? !/^(?:eu|ewe|one|once)/.test(w) : /^u/.test(w) ? !/^u(?:ni|s[aeiu]|tens|ti|r[aeiou]|ku)/.test(w) : /^(?:hour|honest|honou?r|heir)/.test(w)
  return `${vowel ? 'an' : 'a'} ${word}`
}

export function singularOf(plural) {
  if (UNCOUNTABLE[lastWord(plural)]) return plural + UNCOUNTABLE[lastWord(plural)]
  if (/ies$/.test(plural)) return plural.slice(0, -3) + 'y'
  if (/(sses|xes|zes|ches|shes)$/.test(plural)) return plural.slice(0, -2)
  if (/s$/.test(plural) && !/ss$/.test(plural)) return plural.slice(0, -1)
  return plural
}

const TYPES = ['text', 'email', 'int', 'money', 'datetime', 'date', 'bool', 'enum', 'status', 'ref', 'file']
const FIELD_HELP = 'write name:type[:required][:unique[:global]][:label=Text], e.g. make:text:required:label=Марка price:money stage:status:new,won,lost company:ref:companies:required contract:file:types=pdf'

/**
 * File kinds a file field may accept (types=…): the MIME type saveUpload recognises by the first bytes, or, for text
 * files that have no signature, the extension (app/api/_files.ts serves those as a download only).
 */
export const FILE_KINDS = { pdf: 'application/pdf', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', txt: '.txt', csv: '.csv' }
const FILE_DEFAULT_TYPES = ['pdf', 'jpg', 'png', 'webp', 'gif']
const FILE_DEFAULT_MAX = 10 * 1024 * 1024
const FILE_MAX_MAX = 100 * 1024 * 1024

/** 'pdf,images' → ['pdf', 'jpg', 'png', 'webp', 'gif']; jpeg is jpg. */
function parseFileTypes(text, spec) {
  const out = []
  for (const raw of text.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    const kinds = raw === 'images' ? ['jpg', 'png', 'webp', 'gif'] : [raw === 'jpeg' ? 'jpg' : raw]
    for (const k of kinds) {
      if (!FILE_KINDS[k]) throw new Error(`"${spec}": "${raw}" is not a file type here; use ${Object.keys(FILE_KINDS).join(', ')} or images`)
      if (!out.includes(k)) out.push(k)
    }
  }
  if (!out.length) throw new Error(`"${spec}": list the types after types=, e.g. types=pdf,jpg`)
  return out
}

/** '10mb', '500kb' → bytes. */
function parseFileMax(text, spec) {
  const m = String(text).toLowerCase().match(/^(\d+)(kb|mb)$/)
  const bytes = m ? Number(m[1]) * (m[2] === 'kb' ? 1024 : 1024 * 1024) : NaN
  if (!m || bytes < 1 || bytes > FILE_MAX_MAX) throw new Error(`"${spec}": max=${text}: write a size like max=10mb or max=500kb (at most 100mb)`)
  return bytes
}

/**
 * The shell-safe form (no quoting needed in bash or zsh), the one the docs use:
 *   make:text:required:label=Марка   vin:text:required:unique   stage:status:new,won,lost   client:ref:clients:required
 * The older form still works when quoted: make:text!=Марка  vin:text!,unique  stage:status(new|won)  client:ref(clients)!
 * Returns the parts: name, type, values or table, required, unique, global (unique across owners), label.
 */
function readFieldSpec(spec) {
  const old = spec.match(/^([a-z][a-zA-Z0-9]*):(text|email|int|money|datetime|date|bool|enum\(([^)]*)\)|status\(([^)]*)\)|ref\(([a-z][a-zA-Z0-9]*)\))(!?)(,unique(:global)?)?(?:=([\s\S]+))?$/)
  if (old) {
    const [, name, rawType, enumList, statusList, refTable, bang, uniq, global, label] = old
    const type = rawType.replace(/\(.*$/, '')
    return { name, type, list: type === 'enum' ? enumList.split('|') : type === 'status' ? statusList.split('|') : [], refTable: refTable ?? null, required: bang === '!', unique: !!uniq, global: !!global, label }
  }
  const parts = spec.split(':')
  const [name, type] = parts
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name ?? '') || !TYPES.includes(type)) throw new Error(`cannot read field "${spec}"; ${FIELD_HELP}`)
  const out = { name, type, list: [], refTable: null, required: false, unique: false, global: false, label: undefined, many: false, fileTypes: null, maxBytes: null }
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
    if (type === 'file' && p === 'many') out.many = true
    else if (type === 'file' && p.startsWith('types=')) out.fileTypes = parseFileTypes(p.slice(6), spec)
    else if (type === 'file' && p.startsWith('max=')) out.maxBytes = parseFileMax(p.slice(4), spec)
    else if (type === 'file' && (p === 'required' || p === 'unique')) throw new Error(`"${spec}": a file field cannot be ${p}; files are added on the record page once the row exists`)
    else if (p === 'required') out.required = true
    else if (p === 'unique') out.unique = true
    else if (p === 'global' && parts[i - 1] === 'unique') out.global = true
    else if (p.startsWith('label=')) {
      // The label is the rest of the spec, colons included.
      out.label = [p.slice(6), ...parts.slice(i + 1)].join(':')
      break
    } else throw new Error(`"${spec}": unknown "${p}"; after the type come ${type === 'file' ? 'many, types=pdf,jpg, max=10mb' : 'required, unique (or unique:global)'} or label=Text`)
  }
  return out
}

/**
 * "make:text:required" (or "make:text!") → { name: 'make', type: 'text', required: true, key: 'make', column: 'make' }; ":unique" and ":label=VIN" add unique and label.
 * ":unique" on an owned table means unique among one owner's rows; ":unique:global" means unique in the whole table (global: true).
 */
export function parseField(spec) {
  const { name, type, list, refTable, required, unique: uniq, global, label, many, fileTypes, maxBytes } = readFieldSpec(spec)
  const values = list
  if ((type === 'enum' || type === 'status') && (values.length === 0 || values.some((v) => !/^[A-Za-z0-9_ -]+$/.test(v.trim())))) {
    throw new Error(`${type} values for "${name}" must be letters, digits, space, _ or -`)
  }
  const key = type === 'money' ? `${name}Cents` : type === 'ref' ? `${name}Id` : name
  if (RESERVED.has(key)) throw new Error(`"${name}" is added automatically; pick another field name`)
  if (uniq && (type === 'bool' || type === 'status' || type === 'ref')) throw new Error(`"${name}": ${an(type)} field cannot be unique`)
  if (label !== undefined && !label.trim()) throw new Error(`"${name}": the label after = is empty`)
  return {
    name,
    type,
    values: values.map((v) => v.trim()),
    // A status always has a value (the first one until it is moved).
    required: type === 'status' ? true : required,
    unique: !!uniq,
    global: !!global,
    label: label?.trim() ?? null,
    key,
    column: snake(key),
    refTable: refTable ?? null,
    ...(type === 'file' ? { many: !!many, fileTypes: fileTypes ?? FILE_DEFAULT_TYPES, maxBytes: maxBytes ?? FILE_DEFAULT_MAX } : {}),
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

/**
 * Which values of an enum add and which subtract: "in,out" → { plus: ['in'], minus: ['out'] } (the first adds, the rest
 * subtract); "in,return/out,writeoff" → the values before / add, the ones after subtract.
 */
export function parseKinds(text, flag, known = null) {
  const groups = text.split('/')
  const list = (s) => s.split(',').map((v) => v.trim()).filter(Boolean)
  if (groups.length > 2) throw new Error(`${flag} ${text}: one / at most (adding kinds / subtracting kinds)`)
  const [plus, minus] = groups.length === 2 ? [list(groups[0]), list(groups[1])] : [list(groups[0]).slice(0, 1), list(groups[0]).slice(1)]
  if (!plus.length || !minus.length) throw new Error(`${flag} ${text}: name a kind that adds and one that subtracts, e.g. ${flag} in,out`)
  const all = [...plus, ...minus]
  if (new Set(all).size !== all.length) throw new Error(`${flag} ${text}: a kind is listed twice`)
  for (const v of all) {
    if (!/^[A-Za-z0-9_ -]+$/.test(v)) throw new Error(`${flag}: kinds must be letters, digits, space, _ or -`)
    if (known && !known.includes(v)) throw new Error(`${flag}: "${v}" is not one of ${known.join(', ')}`)
  }
  if (known) {
    const left = known.filter((v) => !all.includes(v))
    if (left.length) throw new Error(`${flag} ${text}: say whether ${left.join(', ')} adds or subtracts (the values before / add, the ones after subtract)`)
  }
  return { plus, minus }
}

function parseArgs(argv) {
  const out = { plural: null, fields: [], parent: null, shared: false, singular: null, ledger: false, signed: [], kind: null, title: null, singularTitle: null, kanban: false, flow: null, external: false, ownerFrom: null, assign: false, calendar: null }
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
    else if (opt === 'assign') out.assign = true
    else if (['signed', 'kind', 'title', 'singular-title', 'parent', 'singular', 'flow', 'owner-from', 'calendar'].includes(opt)) {
      let v
      ;[v, i] = value(a, i, opt)
      if (opt === 'signed') out.signed = (v ?? '').split(',').filter(Boolean)
      else if (opt === 'singular-title') out.singularTitle = v
      else if (opt === 'owner-from') out.ownerFrom = v ?? ''
      else out[opt] = v
    } else throw new Error(`unknown option ${a}\n${USAGE}`)
  }
  if (!out.plural) throw new Error(USAGE)
  if (!validPlural(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. cars, invoices, serviceOrders (or staff, personnel, equipment, inventory)`)
  if (out.parent !== null && !/^[a-z][a-zA-Z0-9]*$/.test(out.parent ?? '')) throw new Error(`--parent needs a table name, e.g. --parent contacts`)
  for (const n of out.signed) if (!out.fields.some((f) => f.name === n)) throw new Error(`--signed ${n}: there is no field "${n}"`)
  if (out.signed.length && !out.ledger) throw new Error('--signed only makes sense with --ledger')
  if (out.kind !== null) {
    if (!out.ledger) throw new Error('--kind only makes sense with --ledger; on other entities use kind:enum:in,out and crmrails add total --sign kind')
    if (out.fields.some((f) => f.name === 'kind')) throw new Error('--kind adds the field "kind"; remove kind from the fields')
    out.kind = parseKinds(out.kind ?? '', '--kind')
    out.fields.push(parseField(`kind:enum:${[...out.kind.plus, ...out.kind.minus].join(',')}:required`))
  }
  if (out.title !== null && !out.title?.trim()) throw new Error('--title needs a label, e.g. --title Автомобили')
  if (out.singularTitle !== null && !out.singularTitle?.trim()) throw new Error('--singular-title needs a label, e.g. --singular-title Автомобиль')
  if (out.ownerFrom !== null && !/^[a-z][a-zA-Z0-9]*$/.test(out.ownerFrom)) throw new Error('--owner-from needs a link field name (e.g. --owner-from client) or creator')
  if (out.ownerFrom !== null && out.shared) throw new Error('--owner-from is for owned rows; a --shared table has no owner (only createdBy)')
  if (out.assign && (out.shared || out.ledger)) throw new Error('--assign picks who owns a row; a --shared or --ledger table has no owner to pick')
  if (out.assign && out.ownerFrom !== null && out.ownerFrom !== 'creator') throw new Error('--assign: the owner is the person picked (by default whoever adds it), so it cannot also come from a link; drop --owner-from')
  if (out.assign) out.ownerFrom = 'creator'
  if (out.fields.some((f) => f.name === 'added')) throw new Error('"added" is a list filter of every entity (?addedFrom=, ?addedTo=: when the row was added); pick another field name')
  if (out.calendar !== null) {
    const f = out.fields.find((x) => x.name === out.calendar)
    if (!f || (f.type !== 'date' && f.type !== 'datetime')) throw new Error(`--calendar ${out.calendar ?? ''}: name a date or datetime field of this entity, e.g. --calendar due with due:datetime`)
  }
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

/** Find `export const <name> = sqliteTable(` (or pgTable) in app/db/*.ts. */
export function findTable(root, name) {
  const dir = join(root, 'app', 'db')
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const text = readFileSync(join(dir, f), 'utf8')
    const at = text.search(new RegExp(`export const ${name}\\s*=\\s*${TABLE_FN}\\(`))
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
/** Texts of the list and record pages since 0.10 (the form at the top, its checks, the filters line), in template ru.ts. */
export const FIRST_LOOK_TEXTS = ['New {thing}', 'Filter: {field}', 'Filtered by: {names}', 'Reset filters', 'Added: {name}', 'Open', 'Add', 'Cancel', 'Close', 'Clear filters', 'Fill this in', 'Enter an e-mail address, like name@example.com', 'Enter a number', 'Check this value', '{what} not found or not yours']

/** Generated code without its comments, for `used` (a comment that says "and" imports nothing). */
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** Names from `candidates` that the generated code uses (so imports list only what is needed). */
export const used = (code, candidates) => candidates.filter((n) => new RegExp(`(^|[^\\w.$']|\\.\\.\\.)${n.replace('$', '\\$')}\\b`).test(code))

export const isChoice = (f) => f.type === 'enum' || f.type === 'status'
const isFile = (f) => f.type === 'file'
/** Fields sent as JSON (files go through their own upload routes). */
const isJson = (f) => f.type !== 'file'
/** What the file field accepts, for saveUpload: { types: MIME types, extensions, accept: the <input accept> list }. */
export function fileRules(f) {
  const kinds = f.fileTypes.map((k) => FILE_KINDS[k])
  return { types: [...new Set(kinds.filter((k) => !k.startsWith('.')))], extensions: kinds.filter((k) => k.startsWith('.')), accept: f.fileTypes.map((k) => `.${k}`).join(',') }
}
const sizeText = (bytes) => (bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MB` : `${Math.round(bytes / 1024)} KB`)
/** Fields the list endpoint filters by: ?stage=won, ?clientId=5, ?boughtOnFrom=…&boughtOnTo=… */
const isFilter = (f) => isChoice(f) || f.type === 'ref' || f.type === 'date' || f.type === 'datetime'
/** Fields ?q= searches. */
const isSearched = (f) => f.type === 'text' || f.type === 'email'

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
    if (f.type === 'file') {
      lines.push(`    // ${f.many ? 'Files' : 'A file'} ({ path, name, mime, size }); the bytes are in UPLOADS_DIR, sent only by GET /api/${e.url}/:id/${f.key}${f.many ? '/:n' : ''}.`)
      lines.push(`    ${f.key}: text('${f.column}', { mode: 'json' }).$type<${f.many ? 'Stored[]' : 'Stored'}>(),`)
      continue
    }
    if (f.type === 'datetime') lines.push(`    // A moment (day and time), stored as a timestamp; the pages show it in the viewer's time zone.`)
    lines.push(`    ${f.key}: ${col},`)
  }
  if (e.parent) {
    lines.push(`    // Deleting ${an(e.parent.singular)} that still has ${words(e.plural)} is refused (409), never cascaded.`)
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
  // The list filters by these (?stage=, ?boughtOnFrom=); a unique index below serves its field already.
  for (const f of e.fields.filter((f) => isFilter(f) && f.type !== 'ref' && !f.unique)) idx.push(`index('${e.sql}_${f.column}').on(t.${f.key})`)
  for (const f of e.fields.filter((f) => f.unique)) {
    // Owned rows: unique per owner, so a 409 never tells a manager what another manager stored.
    // :unique:global (and shared rows): one row per value in the whole table, or per organization in an app with organizations;
    // the 409 then says that the value exists, nothing more.
    if (e.shared || f.global) idx.push(e.tenants ? `uniqueIndex('${e.sql}_${f.column}_org').on(t.orgId, t.${f.key})` : `uniqueIndex('${e.sql}_${f.column}').on(t.${f.key})`)
    else idx.push(`uniqueIndex('${e.sql}_${f.column}_owner').on(t.${e.ownerKey}, t.${f.key})`)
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
  const files = e.fields.filter(isFile)
  // crmrails check plants a file in these columns and fails if another manager or a visitor can download it.
  if (files.length) head.push(`// crmrails:files: ${files.map((f) => `${e.plural}.${f.key}${f.many ? '[]' : ''}`).join(', ')}`)
  head.push(`import { ${used(body, ['sqliteTable', 'text', 'integer', 'index', 'uniqueIndex']).join(', ')} } from 'drizzle-orm/sqlite-core'`)
  if (files.length) head.push(`import type { Stored } from '../api/_files'`)
  head.push(`import { ${e.tenants ? 'organizations, users' : 'users'} } from './auth'`)
  const byFile = new Map()
  // users (a link to a person on the team) comes from ./auth, imported above.
  for (const L of e.links.filter((l) => l.table !== 'users')) byFile.set(L.file, [...new Set([...(byFile.get(L.file) ?? []), L.table])])
  for (const [file, tables] of byFile) head.push(`import { ${tables.join(', ')} } from './${file}'`)
  return head.join('\n') + '\n\n' + body + '\n'
}

export function zodOf(f) {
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

/** The columns of GET /export: what the list shows, money in units (not cents), names of linked records. */
function exportColumns(e) {
  const col = (title, value, kind = null) => `{ title: ${title}, value: (r) => ${value}${kind ? `, kind: '${kind}'` : ''} }`
  const out = [col(`t('ID')`, 'r.id')]
  const link = (L) => (L.label ? `r.${L.alias} ?? r.${L.key}` : `r.${L.key}`)
  for (const f of e.fields) {
    const title = tr(labelOf(f))
    if (f.type === 'ref') out.push(col(title, link(f.link)))
    else if (f.type === 'money') out.push(col(title, `(r.${f.key} == null ? null : r.${f.key} / 100)`, 'money'))
    else if (f.type === 'date' || f.type === 'datetime') out.push(col(title, `r.${f.key}`, f.type))
    else if (f.type === 'bool') out.push(col(title, `(r.${f.key} == null ? null : r.${f.key} ? t('yes') : t('no'))`))
    else if (isChoice(f)) out.push(col(title, `(r.${f.key} == null ? null : t(r.${f.key}))`))
    // A file field exports the file's name (names, for several), never its path on disk.
    else if (isFile(f)) out.push(col(title, f.many ? `(r.${f.key} ?? []).map((x) => x.name).join(', ')` : `r.${f.key}?.name ?? null`))
    else out.push(col(title, `r.${f.key}`))
  }
  if (e.parent) out.push(col(tr(e.parent.title), link(e.parent)))
  out.push(col(`t('Added')`, 'r.createdAt', 'datetime'))
  return out
}

/** The most rows one list request returns (?limit=); pages ask for PAGE_SIZE, link pickers for this many. */
export const LIST_MAX = 500

function apiFile(e) {
  const S = e.singular
  const T = e.plural
  const owned = !e.shared
  // The link whose row decides the owner of a new row (--parent or a required link to an owned table; see ownerOf below).
  const O = e.ownerLink
  const uniques = e.fields.filter((f) => f.unique)
  const St = e.status
  const label = e.labelField ? `String(row.${e.labelField.key} ?? '#' + row.id)` : '`#${row.id}`'
  const log = (action, summary = label) => `\n    await logActivity(user, '${S}', row.id, '${action}', ${summary})`
  const write = (expr) => `await ${uniques.length ? `refuseDuplicates(() =>\n      ${expr.replace(/\n/g, '\n  ')},\n    )` : expr}`
  const ownerFn = O ? `ownerOf${pascal(O.name)}` : ''
  // Links that are checked with assertVisible before saving (the owner link is checked by ownerOf).
  const asserted = e.links.filter((L) => L !== O)
  const joined = e.links.filter((L) => L.label)
  const from = joined.length ? 'selectRows(user)' : `db.select().from(${T})`
  const searched = e.fields.filter(isSearched)
  const choices = e.fields.filter(isChoice)
  const dates = e.fields.filter((f) => f.type === 'date' || f.type === 'datetime')
  const L_ = []
  L_.push(`const input = z.object({`)
  for (const f of e.fields.filter((f) => f.type !== 'status' && isJson(f))) L_.push(`  ${f.key}: ${zodOf(f)},`)
  if (e.parent) L_.push(`  ${e.parent.key}: z.number().int(),`)
  // --assign: who the row is for (its owner), anyone on the team; whoever adds it when left out.
  if (e.assign) L_.push(`  ownerId: z.number().int().optional(),`)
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
  L_.push(`/**`)
  L_.push(` * GET / takes these; every one is optional. limit/offset page through the rows (newest first),`)
  L_.push(` * and the answer is { rows, total }, total counting every match.`)
  if (searched.length) L_.push(` * q: a part of ${searched.map((f) => words(f.name)).join(', ')} (${e.dialect === 'postgres' ? 'ILIKE: any case' : 'SQLite LIKE: case is ignored for Latin letters only'}).`)
  if (dates.length) {
    L_.push(` * <field>From / <field>To: from and to that moment, both included.`)
    L_.push(` * <field>Before / <field>After: before / after that day: today, today+7d, today-30d, week, month, year, now or 2026-05-01.`)
    L_.push(` * <field>Within: today and the next days (7d, 2w, 1mo), or the last ones (-30d). overdue=<field>: before today (a moment: before now).`)
  }
  L_.push(` * addedFrom / addedTo: when the row was added${owned ? '; ownerId: the rows of one person (a manager sees only their own anyway)' : ''}.`)
  L_.push(` */`)
  L_.push(`const listQuery = z.object({`)
  if (searched.length) L_.push(`  q: z.string().trim().max(200).optional(),`)
  for (const L of e.links) L_.push(`  ${L.key}: z.coerce.number().int().optional(),`)
  for (const f of choices) L_.push(`  ${f.key}: z.enum(${f.constName}).optional(),`)
  for (const f of dates) {
    L_.push(`  ${f.key}From: z.coerce.date().optional(),`, `  ${f.key}To: z.coerce.date().optional(),`)
    L_.push(`  ${f.key}Before: relDay.optional(),`, `  ${f.key}After: relDay.optional(),`, `  ${f.key}Within: span.optional(),`)
  }
  if (dates.length && !e.fields.some((f) => f.key === 'overdue')) L_.push(`  overdue: z.enum([${dates.map((f) => lit(f.key)).join(', ')}]).optional(),`)
  if (owned) L_.push(`  ownerId: z.coerce.number().int().optional(),`)
  L_.push(`  addedFrom: z.coerce.date().optional(),`, `  addedTo: z.coerce.date().optional(),`)
  L_.push(`  limit: z.coerce.number().int().min(1).max(${LIST_MAX}).default(50),`)
  L_.push(`  offset: z.coerce.number().int().min(0).default(0),`)
  L_.push(`})`)
  L_.push(`/** GET /export takes the list's filters (not the page) and the file format. */`)
  L_.push(`const exportQuery = listQuery.omit({ limit: true, offset: true }).extend({ format: z.enum(['csv', 'xlsx']).default('csv') })`)
  L_.push('')
  const files = e.fields.filter(isFile)
  if (files.length) {
    L_.push(`// What each file field accepts. saveUpload (app/api/_files.ts) decides the type by the file's first bytes, never by its name.`)
    for (const f of files) {
      const r = fileRules(f)
      L_.push(`const ${f.uploadConst} = { area: '${e.sql.replace(/_/g, '-')}', maxBytes: ${f.maxBytes % (1024 * 1024) === 0 ? `${f.maxBytes / 1024 / 1024} * 1024 * 1024` : `${f.maxBytes / 1024} * 1024`}, types: [${r.types.map(lit).join(', ')}], extensions: [${r.extensions.map(lit).join(', ')}] }`)
    }
    if (files.some((f) => f.many)) L_.push(`/** The most files one ${words(S)} keeps in a field that takes several. */`, `const MAX_FILES = 20`)
    L_.push(`/** A multipart form with one file in the field "file" (the record page sends it so). */`)
    L_.push(`const oneFile = zValidator('form', z.object({ file: z.file() }), (r) => {`)
    L_.push(`  if (!r.success) throw new HTTPException(400, { message: 'send one file in the form field "file"' })`)
    L_.push(`})`)
    L_.push('')
  }
  // The owner filter and the list's filters, shared by GET / and GET /export so a file never holds more than the list.
  const conds = []
  if (owned) conds.push(`visibleTo(user, ${T}.ownerId)`)
  else if (e.tenants) conds.push(`inOrg(user, ${T}.orgId)`)
  if (searched.length === 1) conds.push(`f.q ? like(${T}.${searched[0].key}, \`%\${f.q}%\`) : undefined`)
  else if (searched.length) conds.push(`f.q ? or(${searched.map((x) => `like(${T}.${x.key}, \`%\${f.q}%\`)`).join(', ')}) : undefined`)
  for (const L of e.links) conds.push(`f.${L.key} === undefined ? undefined : eq(${T}.${L.key}, f.${L.key})`)
  for (const x of choices) conds.push(`f.${x.key} === undefined ? undefined : eq(${T}.${x.key}, f.${x.key})`)
  for (const x of dates) {
    // A datetime is a moment: its days are taken in APP_TZ (the `true` below).
    const local = x.type === 'datetime' ? ', true' : ''
    conds.push(`f.${x.key}From === undefined ? undefined : gte(${T}.${x.key}, f.${x.key}From)`, `f.${x.key}To === undefined ? undefined : lte(${T}.${x.key}, f.${x.key}To)`)
    conds.push(`f.${x.key}Before === undefined ? undefined : before(${T}.${x.key}, f.${x.key}Before${local})`, `f.${x.key}After === undefined ? undefined : after(${T}.${x.key}, f.${x.key}After${local})`)
    conds.push(`f.${x.key}Within === undefined ? undefined : within(${T}.${x.key}, f.${x.key}Within${local})`)
    if (!e.fields.some((f) => f.key === 'overdue')) conds.push(`f.overdue === '${x.key}' ? overdue(${T}.${x.key}${local}) : undefined`)
  }
  if (owned) conds.push(`f.ownerId === undefined ? undefined : eq(${T}.ownerId, f.ownerId)`)
  conds.push(`f.addedFrom === undefined ? undefined : gte(${T}.createdAt, f.addedFrom)`, `f.addedTo === undefined ? undefined : lte(${T}.createdAt, f.addedTo)`)
  const whereNeedsUser = owned || e.tenants
  const whereOf = (u) => (!conds.length ? 'undefined' : whereNeedsUser ? `listWhere(${u}, f)` : 'listWhere(f)')
  if (conds.length) {
    L_.push(`/** The rows ${owned ? 'this user may see' : e.tenants ? "of this user's organization" : 'of the list'}, narrowed by the list's filters: GET / and GET /export both use it. */`)
    L_.push(`function listWhere(${whereNeedsUser ? 'user: SessionUser, ' : ''}f: Omit<z.infer<typeof listQuery>, 'limit' | 'offset'>) {`)
    L_.push(`  return and(\n    ${conds.join(',\n    ')},\n  )`)
    L_.push(`}`)
    L_.push('')
  }
  if (!owned && !e.ledger) {
    L_.push(`/** The row, if it exists and this user may change it (its creator or an admin). */`)
    L_.push(`async function editable(user: SessionUser, id: number) {`)
    L_.push(`  const [row] = await db.select().from(${T}).where(${byId('user', 'id')})`)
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
  if (O) {
    L_.push(`/**`)
    L_.push(` * The owner of ${O.singular} \`id\`, if this user may see it (404 otherwise).`)
    L_.push(` * New ${words(T)} belong to their ${words(O.name)}'s owner, not to whoever typed them in: when an admin`)
    L_.push(` * adds one to a manager's ${words(O.singular)}, that manager sees it. (\`--owner-from creator\` generates the other way.)`)
    L_.push(` */`)
    L_.push(`async function ${ownerFn}(user: SessionUser, id: number) {`)
    L_.push(`  const [linked] = await db`)
    L_.push(`    .select({ ownerId: ${O.table}.ownerId })`)
    L_.push(`    .from(${O.table})`)
    L_.push(`    .where(and(eq(${O.table}.id, id), visibleTo(user, ${O.table}.ownerId)))`)
    L_.push(`  if (!linked) notFound('${words(O.singular)}')`)
    L_.push(`  return linked.ownerId`)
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
    const scope = owned ? uniques.map((f) => `${words(f.name)}: ${f.global ? 'across all owners' : 'among one owner\'s rows'}`).join('; ') : 'in the whole table'
    L_.push(`/**`)
    L_.push(` * A second row with the same ${uniques.map((f) => words(f.name)).join(' or ')} answers 409 instead of a server error (unique ${scope}).`)
    L_.push(` * The message names only the field: never the other row, its id or its owner.`)
    L_.push(` */`)
    L_.push(`async function refuseDuplicates<T>(save: () => PromiseLike<T>): Promise<T> {`)
    L_.push(`  try {`)
    L_.push(`    return await save()`)
    L_.push(`  } catch (e) {`)
    L_.push(`    const broke = uniqueViolation(e)`)
    for (const f of uniques) {
      L_.push(`    if (broke?.includes('${e.sql}.${f.column}')) throw new HTTPException(409, { message: '${words(f.name)} already exists' })`)
    }
    L_.push(`    throw e`)
    L_.push(`  }`)
    L_.push(`}`)
    L_.push('')
  }
  L_.push(`export const ${e.routes} = new Hono<Env>()`)
  // app/rights.ts: a role gets only what it gives (403 otherwise), and loses its hidden fields.
  L_.push(`  .use('*', requireUser, allow('${T}'))`)
  L_.push(`  .get('/', query(listQuery), async (c) => {`)
  if (joined.length || owned || e.tenants) L_.push(`    const user = c.get('user')`)
  L_.push(`    const f = c.req.valid('query')`)
  L_.push(`    const where = ${whereOf('user')}`)
  L_.push(`    const rows = await ${from}.where(where).orderBy(desc(${T}.id)).limit(f.limit).offset(f.offset)`)
  L_.push(`    const [{ total }] = await db.select({ total: count() }).from(${T}).where(where)`)
  L_.push(`    return c.json({ rows, total })`)
  L_.push(`  })`)
  L_.push(`  // The list as a file (?format=csv or xlsx) with the same filters and owner filter as GET /; at most EXPORT_MAX rows.`)
  L_.push(`  .get('/export', query(exportQuery), async (c) => {`)
  if (joined.length || whereNeedsUser) L_.push(`    const user = c.get('user')`)
  L_.push(`    const f = c.req.valid('query')`)
  L_.push(`    const rows = await ${from}.where(${whereOf('user')}).orderBy(desc(${T}.id)).limit(EXPORT_MAX)`)
  L_.push(`    return sendTable(c, f.format, '${T}', rows, [`)
  for (const col of exportColumns(e)) L_.push(`      ${col},`)
  L_.push(`    ])`)
  L_.push(`  })`)
  L_.push(`  .get('/:id', async (c) => {`)
  if (joined.length) L_.push(`    const user = c.get('user')`)
  const userExpr = joined.length ? 'user' : `c.get('user')`
  L_.push(owned ? `    const [row] = await ${from}.where(visibleRow(${userExpr}, Number(c.req.param('id'))))` : `    const [row] = await ${from}.where(${byId(userExpr, "Number(c.req.param('id'))")})`)
  L_.push(`    if (!row) notFound('${words(S)}')`)
  L_.push(`    return c.json(row)`)
  L_.push(`  })`)
  const assertLines = (src) => asserted.map((L) => `    await assertVisible(user, ${L.table}, ${src}.${L.key}, '${words(L.singular)}')`)
  const org = e.tenants ? ', orgId: user.orgId' : ''
  L_.push(`  .post('/', body(input), async (c) => {`)
  L_.push(`    const user = c.get('user')`)
  L_.push(`    const data = c.req.valid('json')`)
  L_.push(...assertLines('data'))
  if (O) {
    L_.push(`    const ownerId = await ${ownerFn}(user, data.${O.key})`)
    // ownerOf<Parent> gives the row to the parent's owner: a role that sees other people's parents (rows: 'all') hands it to them.
    if (owned) {
      L_.push(`    // Under another person's ${words(O.name)}, the new ${words(S)} is that person's: handing it over needs reassign (admins have it).`)
      L_.push(`    if (handsOver(user, '${T}', { ...data, ownerId }) && !can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
    }
    L_.push(`    const [row] = ${write(`db\n      .insert(${T})\n      .values({ ...data, ownerId${org} })\n      .returning()`)}${log('created')}`)
  } else if (e.assign) {
    L_.push(`    // Handed to someone on the team (with reassign in app/rights.ts), or kept by whoever adds it.`)
    L_.push(`    const ownerId = data.ownerId ?? user.id`)
    L_.push(`    if (handsOver(user, '${T}', data) && !can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
    L_.push(`    await assertTeamMember(user, ownerId)`)
    L_.push(`    const [row] = ${write(`db\n      .insert(${T})\n      .values({ ...data, ownerId${org} })\n      .returning()`)}${log('created')}`)
  } else {
    if (owned && e.links.some((L) => L.table === 'users')) L_.push(`    if (handsOver(user, '${T}', data) && !can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
    L_.push(`    const [row] = ${write(`db\n      .insert(${T})\n      .values({ ...data, ${e.ownerKey}: user.id${org} })\n      .returning()`)}${log('created')}`)
  }
  L_.push(`    return c.json(row)`)
  L_.push(`  })`)
  if (!e.ledger) {
    // changesOf (app/api/_activity.ts) writes what the edit changed: "stage lead → won, amount 100.00 → 250.00".
    const moved = e.changes ? `${label} + changesOf(before, row, '${T}')` : St ? `${label} + (row.${St.key} !== before.${St.key} ? \` → \${row.${St.key}}\` : '')` : label
    // A write that sets ownerId (--assign) or a link to users (an assignee) may hand the row to someone else: reassign.
    const handing = owned && (e.assign || e.links.some((L) => L.table === 'users'))
    // A row that takes its owner from a link (O) changes owner when the link moves: needs before and reassign too.
    const needBefore = !!St || e.changes || handing || (owned && !!O)
    L_.push(`  .patch('/:id', body(${patchInput}), async (c) => {`)
    L_.push(`    const user = c.get('user')`)
    L_.push(`    const id = Number(c.req.param('id'))`)
    L_.push(`    const data = c.req.valid('json')`)
    L_.push(`    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })`)
    L_.push(...assertLines('data'))
    if (e.assign) L_.push(`    if (data.ownerId !== undefined) await assertTeamMember(user, data.ownerId)`)
    if (owned) {
      if (needBefore) {
        L_.push(`    const [before] = await db.select().from(${T}).where(visibleRow(user, id))`)
        L_.push(`    if (!before) notFound('${words(S)}')`)
        if (e.flow) L_.push(`    checkMove(before.${St.key}, data.${St.key})`)
        if (handing && !O) L_.push(`    if (handsOver(user, '${T}', data, before) && !can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
      }
      if (O) {
        L_.push(`    // Moved to another ${words(O.name)}: it now belongs to that ${words(O.name)}'s owner; a move that hands it to another person needs reassign.`)
        L_.push(`    const owner = data.${O.key} === undefined ? {} : { ownerId: await ${ownerFn}(user, data.${O.key}) }`)
        L_.push(`    if (handsOver(user, '${T}', { ...data, ...owner }, before) && !can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
        L_.push(`    const [row] = ${write(`db.update(${T}).set({ ...data, ...owner }).where(visibleRow(user, id)).returning()`)}`)
      } else if (e.assign) {
        L_.push(`    // Handed to another person: the rows that take their owner from it go along (add entity adds later tables at the marker).`)
        L_.push(`    const [row] = ${write(`db.transaction(async (tx) => {
      const rows = await tx.update(${T}).set(data).where(visibleRow(user, id)).returning()
      if (rows[0] && rows[0].ownerId !== before.ownerId) {
        // crmrails:${T}-handover-moves
      }
      return rows
    })`)}`)
      } else {
        L_.push(`    const [row] = ${write(`db.update(${T}).set(data).where(visibleRow(user, id)).returning()`)}`)
      }
    } else {
      L_.push(`    ${needBefore ? 'const before = ' : ''}await editable(user, id)`)
      if (e.flow) L_.push(`    checkMove(before.${St.key}, data.${St.key})`)
      L_.push(`    const [row] = ${write(`db.update(${T}).set(data).where(${byId('user', 'id')}).returning()`)}`)
    }
    L_.push(`    if (!row) notFound('${words(S)}')${log('updated', moved)}`)
    L_.push(`    return c.json(row)`)
    L_.push(`  })`)
    L_.push(`  .delete('/:id', async (c) => {`)
    L_.push(`    const user = c.get('user')`)
    L_.push(`    const id = Number(c.req.param('id'))`)
    if (owned) {
      L_.push(`    const [row] = await db.delete(${T}).where(visibleRow(user, id)).returning()`)
    } else {
      L_.push(`    await editable(user, id)`)
      L_.push(`    const [row] = await db.delete(${T}).where(${byId('user', 'id')}).returning()`)
    }
    L_.push(`    if (!row) notFound('${words(S)}')${log('deleted')}`)
    for (const f of files) {
      if (f.many) L_.push(`    for (const file of row.${f.key} ?? []) removeStored(file.path)`)
      else L_.push(`    if (row.${f.key}) removeStored(row.${f.key}.path)`)
    }
    L_.push(`    return c.json({ ok: true })`)
    L_.push(`  })`)
    L_.push(...fileRoutes(e, { owned, byId, label }))
  }
  // Generators that add routes to this router (crmrails add bulk, add comments) put them above this line.
  L_.push(`  // crmrails:${e.singular}-routes`)
  const code = L_.join('\n')
  const bare = stripComments(code)
  const schemaImports = [...new Set([T, ...e.links.map((L) => L.table), ...(e.flow ? [`${St.constName}_FLOW`] : []), ...e.fields.filter(isChoice).map((f) => f.constName)])].filter((n) => used(bare, [n]).length)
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
  if (files.length) H.push(`import { zValidator } from '@hono/zod-validator'`)
  H.push(`import { ${['and', 'count', 'desc', 'eq', 'getTableColumns', 'gte', 'like', 'lte', 'or'].filter((n) => new RegExp(`(^|[^\\w.$]|\\.\\.\\.)${n}\\(`).test(bare)).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { ${used(bare, ['db', 'uniqueViolation']).join(', ')} } from '../db/client'`)
  H.push(`import { ${schemaImports.join(', ')} } from '../db/schema'`)
  H.push(`import { ${used(bare, ['requireUser', 'Env', 'SessionUser']).map((n) => (n === 'requireUser' ? n : `type ${n}`)).join(', ')} } from './_guard'`)
  H.push(`import { ${used(bare, ['body', 'query']).join(', ')} } from './_validate'`)
  H.push(`import { ${used(bare, ['assertVisible', 'inOrg', 'notFound', 'visibleTo']).join(', ')} } from './_owned'`)
  H.push(`import { ${['allow', 'can', 'handsOver'].filter((n) => n === 'allow' || new RegExp(`(^|[^\\w.$])${n}\\(`).test(bare)).join(', ')} } from './_rights'`)
  if (files.length) H.push(`import { ${used(bare, ['removeStored', 'saveUpload', 'sendStored']).join(', ')} } from './_files'`)
  if (e.assign) H.push(`import { assertTeamMember } from './_team'`)
  H.push(`import { ${e.changes ? 'changesOf, logActivity' : 'logActivity'} } from '${e.logFrom}'`)
  H.push(`import { EXPORT_MAX, sendTable } from './_export'`)
  if (dates.length) H.push(`import { ${used(bare, ['after', 'before', 'overdue', 'relDay', 'span', 'within']).join(', ')} } from './_dates'`)
  H.push(`import { t } from '../i18n'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

/**
 * Routes of the file fields: GET sends a file to whoever may see the row (the same filter as GET /:id), POST (multipart, field
 * "file") stores one (a single file replaces the old one, a many field appends), DELETE removes one. Edits need the same
 * right as PATCH. The row is read again after the upload: it may have changed or gone while the file was being written.
 */
function fileRoutes(e, { owned, byId, label }) {
  const T = e.plural
  const S = words(e.singular)
  const out = []
  const read = (user) => (owned ? `visibleRow(${user}, id)` : byId(user, 'id'))
  // Shared rows: everyone signed in reads; editable() returns the row only to its creator or an admin (403 otherwise).
  const editRow = (name) => (owned ? [`    const [${name}] = await db.select().from(${T}).where(visibleRow(user, id))`, `    if (!${name}) notFound('${S}')`] : [`    const ${name} = await editable(user, id)`])
  const mayEdit = owned ? [`    if (!(await db.select({ id: ${T}.id }).from(${T}).where(visibleRow(user, id))).length) notFound('${S}')`] : [`    await editable(user, id)`]
  const log = (summary) => `    await logActivity(user, '${e.singular}', id, 'updated', ${label} + ${summary})`
  const head = [`    const user = c.get('user')`, `    const id = Number(c.req.param('id'))`]
  // A shared table outside an app with organizations reads a row by id alone: no user needed.
  const readHead = /\buser\b/.test(read('user')) ? head : head.slice(1)
  for (const f of e.fields.filter(isFile)) {
    const base = `/:id/${f.key}`
    const one = f.many ? `${base}/:n` : base
    out.push(`  // ${pascal(words(f.name))}: sent only to whoever may see the ${S}.`)
    out.push(`  .get('${one}', async (c) => {`)
    out.push(...readHead)
    out.push(`    const [row] = await db.select({ files: ${T}.${f.key} }).from(${T}).where(${read('user')})`)
    out.push(f.many ? `    const file = row?.files?.[Number(c.req.param('n'))]` : `    const file = row?.files`)
    out.push(`    if (!file) notFound('file')`)
    out.push(`    return sendStored(c, file.path, { name: file.name, mime: file.mime, inline: true })`)
    out.push(`  })`)
    out.push(`  .post('${base}', oneFile, async (c) => {`)
    out.push(...head)
    if (f.many) {
      out.push(...editRow('before'))
      out.push(`    if ((before.${f.key} ?? []).length >= MAX_FILES) throw new HTTPException(409, { message: \`no more than \${MAX_FILES} files here\` })`)
    } else out.push(...mayEdit)
    out.push(`    const stored = await saveUpload(c.req.valid('form').file, ${f.uploadConst})`)
    out.push(`    const [row] = await db.select().from(${T}).where(${read('user')})`)
    out.push(`    if (!row) {`)
    out.push(`      removeStored(stored.path)`)
    out.push(`      notFound('${S}')`)
    out.push(`    }`)
    if (f.many) {
      out.push(`    await db.update(${T}).set({ ${f.key}: [...(row.${f.key} ?? []), stored] }).where(eq(${T}.id, id))`)
    } else {
      out.push(`    await db.update(${T}).set({ ${f.key}: stored }).where(eq(${T}.id, id))`)
      out.push(`    if (row.${f.key}) removeStored(row.${f.key}.path)`)
    }
    out.push(log(`' · + ' + stored.name`))
    out.push(`    return c.json(stored)`)
    out.push(`  })`)
    out.push(`  .delete('${one}', async (c) => {`)
    out.push(...head, ...editRow('row'))
    if (f.many) {
      out.push(`    const n = Number(c.req.param('n'))`)
      out.push(`    const file = row.${f.key}?.[n]`)
      out.push(`    if (!file) notFound('file')`)
      out.push(`    await db.update(${T}).set({ ${f.key}: (row.${f.key} ?? []).filter((_, i) => i !== n) }).where(eq(${T}.id, id))`)
    } else {
      out.push(`    const file = row.${f.key}`)
      out.push(`    if (!file) notFound('file')`)
      out.push(`    await db.update(${T}).set({ ${f.key}: null }).where(eq(${T}.id, id))`)
    }
    out.push(`    removeStored(file.path)`)
    out.push(log(`' · − ' + file.name`))
    out.push(`    return c.json({ ok: true })`)
    out.push(`  })`)
  }
  return out
}

/** Form state keys and how each becomes JSON. withStatus: the record page also edits the status. */
export function formParts(e, { withStatus = false } = {}) {
  const init = []
  const toJson = []
  const fromRow = []
  for (const f of e.fields) {
    if ((f.type === 'status' && !withStatus) || isFile(f)) continue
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
  // --assign: the person the row is for; empty on a new row = whoever adds it.
  if (e.assign) {
    init.push(`ownerId: ''`)
    toJson.push(`ownerId: f.ownerId ? Number(f.ownerId) : undefined`)
    fromRow.push(`ownerId: String(r.ownerId)`)
  }
  return { init, toJson, fromRow }
}

/** Options of a status Select: with a flow, the current value and where it may move. */
const statusOptions = (e, current) => {
  const S = e.status
  const list = e.flow && current ? `[${current} as (typeof ${S.constName})[number], ...${S.constName}_FLOW[${current} as (typeof ${S.constName})[number]]]` : S.constName
  return `${list}.map((v) => ({ value: v, label: valueLabel(v) }))`
}

/**
 * The inputs of a form. checked: each input has a name and its Field shows bad.<name> (invalidFields of the kit, with
 * <form noValidate>), so a missing or wrong value is said under the field in the app's language.
 */
export function formFields(e, indent, { withStatus = false, statusFrom = null, checked = false } = {}) {
  const pad = ' '.repeat(indent)
  const out = []
  const nameOf = (key) => (checked ? ` name="${key}"` : '')
  const select = (L, key, required) =>
    `<Select${nameOf(key)} value={form.${key}} onChange={set('${key}')}${required ? ' required' : ''} options={[{ value: '', label: '—' }, ...(${L.items} ?? []).map((p) => ({ value: p.id, label: String(p.${L.label ?? 'id'}) }))]} />`
  const field = (label, key, required) => `${pad}<Field label={${label}}${required ? ' required' : ''}${checked ? ` error={bad.${key}}` : ''}>`
  for (const f of e.fields) {
    if ((f.type === 'status' && !withStatus) || isFile(f)) continue
    const req = f.required ? ' required' : ''
    let input
    const n = nameOf(f.name)
    if (f.type === 'bool') input = `<input type="checkbox"${n} checked={form.${f.name}} onChange={(e) => setForm({ ...form, ${f.name}: e.target.checked })} />`
    else if (f.type === 'status') input = `<Select${n} value={form.${f.name}} onChange={set('${f.name}')} options={${statusOptions(e, statusFrom)}} />`
    else if (f.type === 'enum')
      input = `<Select${n} value={form.${f.name}} onChange={set('${f.name}')}${req} options={[${f.required ? '' : "{ value: '', label: '—' }, "}...${f.constName}.map((v) => ({ value: v, label: valueLabel(v) }))]} />`
    else if (f.type === 'ref') input = select(f.link, f.name, f.required)
    else {
      const type = { text: '', email: ' type="email"', int: ' type="number" step="1"', money: ' type="number" step="0.01"', date: ' type="date"', datetime: ' type="datetime-local"' }[f.type]
      input = `<Input${type}${n} value={form.${f.name}} onChange={set('${f.name}')}${req} />`
    }
    out.push(field(tr(labelOf(f)), f.name, f.required && f.type !== 'bool' && f.type !== 'status'), `${pad}  ${input}`, `${pad}</Field>`)
  }
  if (e.parent) out.push(field(tr(e.parent.title), e.parent.key, true), `${pad}  ${select(e.parent, e.parent.key, true)}`, `${pad}</Field>`)
  if (e.assign) {
    out.push(`${pad}<Field label={t('Assignee')}>`, `${pad}  <Select value={form.ownerId} onChange={set('ownerId')} options={[{ value: '', label: t('Me') }, ...(usersList.data ?? []).map((p) => ({ value: p.id, label: p.name }))]} />`, `${pad}</Field>`)
  }
  return out.join('\n')
}

/** A link to the linked record's page (or its name when it has none). */
const linkCell = (L, row) => {
  const text = L.label ? `${row}.${L.alias}` : `'#' + ${row}.${L.key}`
  return L.hasCard ? `${row}.${L.key} == null ? '' : <a href={link('/${L.url}/:id', { id: ${row}.${L.key} })}>{${text}}</a>` : `${row}.${L.key} == null ? '' : ${text}`
}

/** The API route that sends file n of field f of the row (it checks the row's access). */
export const fileHref = (e, f, row, n = null) => `\`/api/${e.url}/\${${row}.id}/${f.key}${f.many ? (n === null ? '/0' : `/\${${n}}`) : ''}\``

export function cellOf(f, row, e) {
  if (f.type === 'ref') return linkCell(f.link, row)
  if (f.type === 'file') {
    return f.many
      ? `${row}.${f.key}?.length ? <FileLink href={${fileHref(e, f, row)}} file={${row}.${f.key}[0]} more={${row}.${f.key}.length - 1} /> : ''`
      : `${row}.${f.key} ? <FileLink href={${fileHref(e, f, row)}} file={${row}.${f.key}} /> : ''`
  }
  return {
    text: `${row}.${f.key}`,
    email: `${row}.${f.key}`,
    int: `${row}.${f.key}`,
    money: `${row}.${f.key} == null ? '' : money(${row}.${f.key})`,
    date: `${row}.${f.key} ? date(${row}.${f.key}) : ''`,
    datetime: `${row}.${f.key} ? dateTime(${row}.${f.key}) : ''`,
    bool: `${row}.${f.key} ? t('yes') : t('no')`,
    enum: `valueLabel(${row}.${f.key})`,
    // The stage colour follows the value's place in the field (the const is imported by pages of the entity itself).
    status: `<Badge tone={stageTone(${row}.${f.key}${e?.fields && f.constName ? `, ${f.constName}` : ''})}>{valueLabel(${row}.${f.key})}</Badge>`,
  }[f.type]
}

const KIT = ['Badge', 'Button', 'Card', 'ConfirmButton', 'DetailList', 'ErrorText', 'Field', 'FileField', 'FileLink', 'FiltersOn', 'FormCard', 'Icon', 'Input', 'PageHeader', 'Pager', 'SearchInput', 'Skeleton', 'exportLink', 'Select', 'Table', 'Tabs', 'date', 'dateTime', 'fromLocalInput', 'invalidFields', 'link', 'money', 'stageTone', 'toast', 'toLocalInput', 'useAction', 'useQuery', 'valueLabel', 'whenOptions']
/** The import lines of a page, from what its code uses. */
export function pageImports(e, code, { params = false } = {}) {
  const consts = [...e.fields.filter(isChoice).map((f) => f.constName), ...(e.flow ? [`${e.status.constName}_FLOW`] : [])]
  const L = []
  const react = used(code, ['useState', 'FormEvent'])
  if (react.length) L.push(`import { ${react.map((n) => (n === 'FormEvent' ? 'type FormEvent' : n)).join(', ')} } from 'react'`)
  L.push(`import { client, call } from '../api'`)
  const app = [...(params ? ['useParams'] : []), ...used(code, ['useUser'])]
  if (app.length) L.push(`import { ${app.join(', ')} } from '../App'`)
  L.push(`import { ${used(code, KIT).join(', ')} } from '../kit'`)
  L.push(`import { t } from '../../i18n'`)
  if (used(code, consts).length) L.push(`import { ${used(code, consts).join(', ')} } from '../../db/${e.plural}'`)
  return L.join('\n')
}

/** useQuery lines for the rows a form picks links from, one per linked table. */
export function linkQueries(e, pad) {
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
  L.push(`      <ErrorText error={rows.error ?? move.error} />`)
  L.push(`      <div className="cr-kanban">`)
  L.push(`        {${S.constName}.map((lane) => {`)
  L.push(`          const items = (rows.data?.rows ?? []).filter((r) => r.${S.key} === lane)`)
  L.push(`          return (`)
  L.push(`            <section`)
  L.push(`              key={lane}`)
  L.push(`              aria-label={t(lane)}`)
  L.push(`              className={\`cr-lane\${over === lane ? ' cr-lane--over' : ''}\`}`)
  L.push(`              onDragOver={(e) => {`)
  L.push(`                e.preventDefault()`)
  L.push(`                setOver(lane)`)
  L.push(`              }}`)
  L.push(`              onDragLeave={() => setOver(null)}`)
  L.push(`              onDrop={(e) => {`)
  L.push(`                e.preventDefault()`)
  L.push(`                setOver(null)`)
  L.push(`                const id = Number(e.dataTransfer.getData('text/plain'))`)
  L.push(`                if (rows.data?.rows.find((r) => r.id === id)?.${S.key} !== lane) move.run(id, lane)`)
  L.push(`              }}`)
  L.push(`            >`)
  L.push(`              <div className="cr-lane__head">`)
  L.push(`                <span className="cr-row">`)
  L.push(`                  <Badge tone={stageTone(lane, ${S.constName})}>{valueLabel(lane)}</Badge>`)
  L.push(`                  <span className="cr-count">{items.length}</span>`)
  L.push(`                </span>`)
  if (amount) L.push(`                <span className="cr-lane__sum">{money(items.reduce((sum, r) => sum + (r.${amount.key} ?? 0), 0))}</span>`)
  L.push(`              </div>`)
  L.push(`              {items.map((r) => (`)
  L.push(`                <div key={r.id} className="cr-kcard" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', String(r.id))}>`)
  L.push(`                  <a className="cr-kcard__title" href={link('/${e.url}/:id', { id: r.id })}>{${label}}</a>`)
  if (amount || names.length) {
    L.push(`                  <div className="cr-kcard__meta">`)
    L.push(`                    <span>{${names.length ? `[${names.join(', ')}].filter(Boolean).join(' · ')` : "''"}}</span>`)
    if (amount) L.push(`                    <span>{r.${amount.key} == null ? '' : money(r.${amount.key})}</span>`)
    L.push(`                  </div>`)
  }
  L.push(`                  <Select aria-label={${tr(labelOf(S))}} value={r.${S.key}} onChange={(e) => move.run(r.id, e.target.value as ${Type})} options={${statusOptions(e, `r.${S.key}`)}} />`)
  L.push(`                </div>`)
  L.push(`              ))}`)
  L.push(`            </section>`)
  L.push(`          )`)
  L.push(`        })}`)
  L.push(`      </div>`)
}

/**
 * The filter bar of a list page: state keys (the names GET /api/<plural> takes), how each goes into the query, and the inputs.
 * Text fields share one search box (?q=); enums, statuses and links get a select; dates a from/to pair.
 */
function listFilters(e) {
  const init = []
  const query = []
  const bar = []
  // key → its name in the line "Filtered by: …" over the list.
  const names = []
  const all = `{ value: '', label: t('All') }`
  const field = (label, input) => [`<Field label={${label}}>`, `  ${input}`, `</Field>`]
  // A filter's label is never the same as a field of the form ("Filter: Company"), so a choice is not made in the wrong one.
  const filterOf = (label) => `t('Filter: {field}', { field: ${label} })`
  if (e.fields.some(isSearched)) {
    init.push(`q: ''`)
    query.push(`q: filter.q || undefined`)
    bar.push(`<SearchInput value={filter.q} onChange={narrow('q')} placeholder={t('Search')} />`)
    names.push(`q: t('Search')`)
  }
  for (const L of e.links) {
    init.push(`${L.key}: ''`)
    query.push(`${L.key}: filter.${L.key} || undefined`)
    bar.push(...field(filterOf(tr(L.title)), `<Select value={filter.${L.key}} onChange={narrow('${L.key}')} options={[${all}, ...(${L.items} ?? []).map((p) => ({ value: p.id, label: String(p.${L.label ?? 'id'}) }))]} />`))
    names.push(`${L.key}: ${tr(L.title)}`)
  }
  for (const f of e.fields.filter(isChoice)) {
    init.push(`${f.key}: ''`)
    query.push(`${f.key}: (filter.${f.key} || undefined) as (typeof ${f.constName})[number] | undefined`)
    bar.push(...field(filterOf(tr(labelOf(f))), `<Select value={filter.${f.key}} onChange={narrow('${f.key}')} options={[${all}, ...${f.constName}.map((v) => ({ value: v, label: valueLabel(v) }))]} />`))
    names.push(`${f.key}: ${tr(labelOf(f))}`)
  }
  for (const f of e.fields.filter((f) => f.type === 'date' || f.type === 'datetime')) {
    // Days relative to today: before today (?<field>Before=today), today and the next days or the last ones (?<field>Within=).
    const k = `${f.key}When`
    init.push(`${k}: ''`)
    query.push(`${f.key}Before: filter.${k} === 'past' ? 'today' : undefined`)
    query.push(`${f.key}Within: filter.${k} && filter.${k} !== 'past' ? filter.${k} : undefined`)
    bar.push(...field(filterOf(tr(labelOf(f))), `<Select value={filter.${k}} onChange={narrow('${k}')} options={whenOptions()} />`))
    names.push(`${k}: ${tr(labelOf(f))}`)
    const type = f.type === 'date' ? 'date' : 'datetime-local'
    for (const [end, text] of [
      ['From', '{field} from'],
      ['To', '{field} to'],
    ]) {
      const k = `${f.key}${end}`
      init.push(`${k}: ''`)
      // datetime-local is local time without a zone; send the instant.
      query.push(f.type === 'date' ? `${k}: filter.${k} || undefined` : `${k}: filter.${k} ? fromLocalInput(filter.${k}) : undefined`)
      bar.push(...field(`t(${lit(text)}, { field: ${tr(labelOf(f))} })`, `<Input type="${type}" value={filter.${k}} onChange={narrow('${k}')} />`))
      names.push(`${k}: t(${lit(text)}, { field: ${tr(labelOf(f))} })`)
    }
  }
  // Every list: whose rows (admins pick a person; a manager has only their own) and when they were added (whole local days).
  if (!e.shared) {
    init.push(`ownerId: ''`)
    query.push(`ownerId: filter.ownerId || undefined`)
    bar.push(`{me.role === 'admin' && (`, `  <Field label={${filterOf(tr(e.assign ? 'Assignee' : 'Owner'))}}>`, `    <Select value={filter.ownerId} onChange={narrow('ownerId')} options={[${all}, ...(usersList.data ?? []).map((p) => ({ value: p.id, label: p.name }))]} />`, `  </Field>`, `)}`)
    names.push(`ownerId: ${tr(e.assign ? 'Assignee' : 'Owner')}`)
  }
  for (const [end, text, time] of [
    ['From', '{field} from', 'T00:00'],
    ['To', '{field} to', 'T23:59:59.999'],
  ]) {
    init.push(`added${end}: ''`)
    query.push(`added${end}: filter.added${end} ? fromLocalInput(filter.added${end} + '${time}') : undefined`)
    bar.push(...field(`t(${lit(text)}, { field: t('Added') })`, `<Input type="date" value={filter.added${end}} onChange={narrow('added${end}')} />`))
    names.push(`added${end}: t(${lit(text)}, { field: t('Added') })`)
  }
  return { init, query, bar, names }
}

function listPage(e) {
  const { init, toJson } = formParts(e)
  // "New Contact" in the app's language: the framework's 'New {thing}' with the record's own name, which pages translate anyway.
  const NEW = `t('New {thing}', { thing: ${tr(e.singularTitle)} })`
  const labelCell = e.labelField ? `r.${e.labelField.key} || '#' + r.id` : "'#' + r.id"
  const cols = [`{ key: 'name', title: ${tr(e.labelField ? labelOf(e.labelField) : e.singularTitle)}, render: (r) => <a href={link('/${e.url}/:id', { id: r.id })}>{${labelCell}}</a> }`]
  for (const f of e.fields.filter((f) => f !== e.labelField)) cols.push(`{ key: '${f.key}', title: ${tr(labelOf(f))}, render: (r) => ${cellOf(f, 'r', e)}${f.type === 'money' || f.type === 'int' ? ', numeric: true' : ''} }`)
  if (e.parent) cols.push(`{ key: '${e.parent.key}', title: ${tr(e.parent.title)}, render: (r) => ${linkCell(e.parent, 'r')} }`)
  // The tabs on linked pages (below) have no team list loaded, so only the page's own table names the assignee.
  const tabCols = [...cols]
  if (e.assign) cols.push(`{ key: 'ownerId', title: t('Assignee'), render: (r) => usersList.data?.find((u) => u.id === r.ownerId)?.name ?? '' }`)
  const filters = listFilters(e)
  const L = []
  L.push(`/** Rows per page of the ${e.kanban ? 'board' : 'list'} (the API allows up to ${LIST_MAX}). */`)
  L.push(`const PAGE = ${e.kanban ? 200 : 50}`)
  L.push(`const empty = { ${init.join(', ')} }`)
  const filtered = filters.init.length > 0
  if (filtered) L.push(`const noFilter = { ${filters.init.join(', ')} }`)
  L.push('')
  L.push(`export function ${e.Plural}() {`)
  if (filtered) L.push(`  const [filter, setFilter] = useState(noFilter)`)
  L.push(`  const [offset, setOffset] = useState(0)`)
  if (filtered) {
    L.push(`  /** The filters as GET /api/${e.url} takes them; the CSV and Excel links send the same. */`)
    L.push(`  const filterQuery = {`)
    for (const q of filters.query) L.push(`    ${q},`)
    L.push(`  }`)
  }
  if (!e.shared) L.push(`  const me = useUser()`)
  L.push(`  const rows = useQuery(`)
  L.push(`    () =>`)
  L.push(`      call(`)
  L.push(`        client.api.${e.url}.$get({`)
  L.push(`          query: {`)
  if (filtered) L.push(`            ...filterQuery,`)
  L.push(`            limit: String(PAGE),`)
  L.push(`            offset: String(offset),`)
  L.push(`          },`)
  L.push(`        }),`)
  L.push(`      ),`)
  L.push(`    [${filtered ? 'filter, ' : ''}offset],`)
  L.push(`  )`)
  L.push(...linkQueries(e, '  '))
  // The owner filter (and --assign's picker) lists the team; a link to users already loads it.
  if ((!e.shared || e.assign) && !e.links.some((l) => l.table === 'users')) L.push(`  const usersList = useQuery(() => call(client.api.users.names.$get()))`)
  L.push(`  const [form, setForm] = useState(empty)`)
  L.push(`  /** The form shows at the top after the "New" button; the row just added is marked in the list. */`)
  L.push(`  const [adding, setAdding] = useState(false)`)
  L.push(`  const [added, setAdded] = useState<number | null>(null)`)
  L.push(`  const [bad, setBad] = useState<Record<string, string>>({})`)
  if (e.kanban) {
    L.push(`  const [over, setOver] = useState<string | null>(null)`)
    L.push(`  const move = useAction(async (id: number, to: (typeof ${e.status.constName})[number]) => {`)
    L.push(`    await call(client.api.${e.url}[':id'].$patch({ param: { id: String(id) }, json: { ${e.status.key}: to } }))`)
    L.push(`    rows.reload()`)
    L.push(`  })`)
  }
  const shownName = e.labelField ? `String(row.${e.labelField.key} || '#' + row.id)` : `'#' + row.id`
  L.push(`  const add = useAction(async () => {`)
  L.push(`    const f = form`)
  L.push(`    const row = await call(client.api.${e.url}.$post({ json: { ${toJson.join(', ')} } }))`)
  L.push(`    setForm(empty)`)
  L.push(`    setAdding(false)`)
  L.push(`    setAdded(row.id)`)
  L.push(`    toast(t('Added: {name}', { name: ${shownName} }), { action: { label: t('Open'), run: () => (window.location.hash = link('/${e.url}/:id', { id: row.id })) } })`)
  L.push(`    rows.reload()`)
  L.push(`  })`)
  L.push(`  const submit = (e: FormEvent<HTMLFormElement>) => {`)
  L.push(`    e.preventDefault()`)
  L.push(`    // Missing and wrong values are said under their fields, in the app's language (not the browser's bubbles).`)
  L.push(`    const found = invalidFields(e.currentTarget)`)
  L.push(`    setBad(found)`)
  L.push(`    if (!Object.keys(found).length) add.run()`)
  L.push(`  }`)
  L.push(`  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })`)
  if (filtered) {
    L.push(`  /** A changed filter starts again from the first page. */`)
    L.push(`  const narrow = (k: keyof typeof noFilter) => (e: { target: { value: string } }) => {`)
    L.push(`    setFilter({ ...filter, [k]: e.target.value })`)
    L.push(`    setOffset(0)`)
    L.push(`  }`)
  }
  L.push('')
  if (filtered) {
    L.push(`  /** The filters that are on, by name: shown over the list with Reset, so rows never seem to vanish. */`)
    L.push(`  const FILTER_NAMES: Record<keyof typeof noFilter, string> = { ${filters.names.join(', ')} }`)
    L.push(`  const filtersOn = (Object.keys(noFilter) as (keyof typeof noFilter)[]).filter((k) => filter[k] !== noFilter[k]).map((k) => FILTER_NAMES[k])`)
    L.push(`  const filterSet = filtersOn.length > 0`)
  }
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  L.push(`      <PageHeader`)
  L.push(`        title={${tr(e.title)}}`)
  L.push(`        count={rows.data?.total}`)
  L.push(`        actions={`)
  L.push(`          <>`)
  for (const [fmt, text] of [['csv', 'CSV'], ['xlsx', 'Excel']]) {
    L.push(`            <a className="cr-btn" href={exportLink('/api/${e.url}/export', ${filtered ? 'filterQuery' : '{}'}, '${fmt}')}>`)
    L.push(`              <Icon name="download" />`)
    L.push(`              {t('${text}')}`)
    L.push(`            </a>`)
  }
  L.push(`            <Button icon="plus" onClick={() => setAdding(true)}>`)
  L.push(`              {${NEW}}`)
  L.push(`            </Button>`)
  L.push(`          </>`)
  L.push(`        }`)
  L.push(`      />`)
  L.push(`      {adding && (`)
  L.push(`        <FormCard title={${NEW}} onClose={() => setAdding(false)}>`)
  L.push(`          <form onSubmit={submit} noValidate className="cr-form-grid">`)
  L.push(formFields(e, 12, { checked: true }))
  L.push(`            <ErrorText error={add.error} />`)
  L.push(`            <div className="cr-actions">`)
  L.push(`              <Button icon="plus" busy={add.busy}>{t('Add')}</Button>`)
  L.push(`              <Button type="button" variant="secondary" onClick={() => setAdding(false)}>`)
  L.push(`                {t('Cancel')}`)
  L.push(`              </Button>`)
  L.push(`            </div>`)
  L.push(`          </form>`)
  L.push(`        </FormCard>`)
  L.push(`      )}`)
  if (filters.bar.length) {
    L.push(`      <div className="cr-toolbar">`)
    for (const b of filters.bar) L.push(`        ${b}`)
    L.push(`      </div>`)
  }
  if (filtered) L.push(`      <FiltersOn names={filtersOn} onReset={() => setFilter(noFilter)} />`)
  if (e.kanban) kanban(e, L)
  else {
    L.push(`      <ErrorText error={rows.error} />`)
    L.push(`      <Table`)
    L.push(`        rows={rows.data?.rows}`)
    L.push(`        highlight={added}`)
    if (filtered) {
      L.push(`        empty={filterSet ? t('Nothing matches these filters') : t('Nothing here yet')}`)
      L.push(`        emptyActions={filterSet ? <Button variant="secondary" onClick={() => setFilter(noFilter)}>{t('Clear filters')}</Button> : <Button icon="plus" onClick={() => setAdding(true)}>{${NEW}}</Button>}`)
    } else L.push(`        emptyActions={<Button icon="plus" onClick={() => setAdding(true)}>{${NEW}}</Button>}`)
    L.push(`        columns={[`)
    for (const c of cols) L.push(`          ${c},`)
    L.push(`        ]}`)
    L.push(`      />`)
  }
  L.push(`      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  // A tab on the page of each linked record whose page has a tabs marker.
  for (const Ln of e.links.filter((l) => l.tabs)) {
    const P = pascal(Ln.singular)
    L.push('')
    L.push(`/** The ${words(e.plural)} of one ${words(Ln.singular)}: a tab on its page (app/ui/pages/${P}Card.tsx). */`)
    L.push(`export function ${e.Plural}Of${P}({ ${Ln.key} }: { ${Ln.key}: number }) {`)
    L.push(`  const [offset, setOffset] = useState(0)`)
    L.push(`  const rows = useQuery(() => call(client.api.${e.url}.$get({ query: { ${Ln.key}: String(${Ln.key}), limit: String(PAGE), offset: String(offset) } })), [${Ln.key}, offset])`)
    L.push(`  return (`)
    L.push(`    <>`)
    L.push(`      <ErrorText error={rows.error} />`)
    L.push(`      <Table`)
    L.push(`        rows={rows.data?.rows}`)
    L.push(`        columns={[`)
    for (const c of tabCols) L.push(`          ${c},`)
    L.push(`        ]}`)
    L.push(`      />`)
    L.push(`      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`)
    L.push(`    </>`)
    L.push(`  )`)
    L.push(`}`)
  }
  const code = L.join('\n')
  const what = e.kanban ? `Lanes by ${words(e.status.name)} (drag a card or pick in its list)` : 'A table'
  const head = `// ${pascal(words(e.plural))}: generated by \`crmrails add entity\`. ${what} with search, filters and pages, and a form; each row opens its record page.`
  return `${head}\n${pageImports(e, code)}\n\n${code}\n`
}

/** The History tab of a record page (the record's own actions in the activity log); crmrails add comments replaces it. */
export const HISTORY_TAB = [
  `            {`,
  `              key: 'history',`,
  `              title: t('History'),`,
  `              content: (`,
  `                <Table`,
  `                  rows={history.data}`,
  `                  empty={t('No changes yet')}`,
  `                  columns={[`,
  `                    { key: 'when', title: t('When'), render: (a) => dateTime(a.createdAt) },`,
  `                    { key: 'who', title: t('Who'), render: (a) => a.userName },`,
  `                    { key: 'what', title: t('What'), render: (a) => \`\${t(a.action)}: \${a.summary}\` },`,
  `                  ]}`,
  `                />`,
  `              ),`,
  `            },`,
].join('\n')

function cardPage(e) {
  const { toJson, fromRow } = formParts(e, { withStatus: true })
  const S = tr(e.singularTitle)
  const title = e.labelField ? `String(r.${e.labelField.key} || ${S} + ' #' + r.id)` : `${S} + ' #' + r.id`
  const edit = !e.ledger
  const files = e.fields.filter(isFile)
  /** A file field on the record page: its files (images as a preview), Remove, and a picker that uploads at once. */
  const fileValue = (f) => {
    const P = pascal(f.name)
    const list = f.many ? `r.${f.key} ?? []` : `r.${f.key} ? [r.${f.key}] : []`
    const href = f.many ? `(n) => ${fileHref(e, f, 'r', 'n')}` : `() => ${fileHref(e, f, 'r')}`
    const acts = edit ? ` accept="${fileRules(f).accept}" onUpload={(file) => upload${P}.run(file)} onRemove={(${f.many ? 'n' : ''}) => remove${P}.run(${f.many ? 'n' : ''})} error={upload${P}.error ?? remove${P}.error}` : ''
    return `<FileField files={${list}} href={${href}}${acts} />`
  }
  const items = e.fields.map((f) => `{ label: ${tr(labelOf(f))}, value: ${isFile(f) ? fileValue(f) : cellOf(f, 'r', e)} }`)
  if (e.parent) items.push(`{ label: ${tr(e.parent.title)}, value: ${linkCell(e.parent, 'r')} }`)
  if (e.assign) items.push(`{ label: t('Assignee'), value: usersList.data?.find((u) => u.id === r.ownerId)?.name ?? '' }`)
  items.push(`{ label: t('Added'), value: date(r.createdAt) }`)
  const L = []
  L.push(`export function ${e.Singular}Card() {`)
  L.push(`  const { id } = useParams<{ id: string }>()`)
  L.push(`  const row = useQuery(() => call(client.api.${e.url}[':id'].$get({ param: { id } })), [id])`)
  if (edit) L.push(...linkQueries(e, '  '))
  if (e.assign && !e.links.some((l) => l.table === 'users')) L.push(`  const usersList = useQuery(() => call(client.api.users.names.$get()))`)
  L.push(`  const history = useQuery(() => call(client.api.activity.$get({ query: { entity: '${e.singular}', entityId: id } })), [id])`)
  if (edit) {
    L.push(`  const toForm = (r: NonNullable<typeof row.data>) => ({ ${fromRow.join(', ')} })`)
    L.push(`  const [form, setForm] = useState<ReturnType<typeof toForm> | null>(null)`)
    L.push(`  const save = useAction(async () => {`)
    L.push(`    if (!form) return`)
    L.push(`    const f = form`)
    L.push(`    await call(client.api.${e.url}[':id'].$patch({ param: { id }, json: { ${toJson.join(', ')} } }))`)
    L.push(`    setForm(null)`)
    L.push(`    toast(t('Saved'))`)
    L.push(`    row.reload()`)
    L.push(`    history.reload()`)
    L.push(`  })`)
    L.push(`  const remove = useAction(async () => {`)
    L.push(`    await call(client.api.${e.url}[':id'].$delete({ param: { id } }))`)
    L.push(`    window.location.hash = '/${e.url}'`)
    L.push(`  })`)
    for (const f of files) {
      const P = pascal(f.name)
      const at = `client.api.${e.url}[':id'].${f.key}`
      L.push(`  const upload${P} = useAction(async (file: File) => {`)
      L.push(`    await call(${at}.$post({ param: { id }, form: { file } }))`)
      L.push(`    row.reload()`)
      L.push(`    history.reload()`)
      L.push(`  })`)
      L.push(`  const remove${P} = useAction(async (${f.many ? 'n: number' : ''}) => {`)
      L.push(f.many ? `    await call(${at}[':n'].$delete({ param: { id, n: String(n) } }))` : `    await call(${at}.$delete({ param: { id } }))`)
      L.push(`    row.reload()`)
      L.push(`    history.reload()`)
      L.push(`  })`)
    }
    L.push(`  const [bad, setBad] = useState<Record<string, string>>({})`)
    L.push(`  const submit = (e: FormEvent<HTMLFormElement>) => {`)
    L.push(`    e.preventDefault()`)
    L.push(`    const found = invalidFields(e.currentTarget)`)
    L.push(`    setBad(found)`)
    L.push(`    if (!Object.keys(found).length) save.run()`)
    L.push(`  }`)
  }
  L.push('')
  L.push(`  const r = row.data`)
  L.push(`  if (!r) return <Card title={${S}}>{row.error ? <ErrorText error={row.error} /> : <Skeleton />}</Card>`)
  if (edit) L.push(`  const set = (k: keyof ReturnType<typeof toForm>) => (e: { target: { value: string } }) => form && setForm({ ...form, [k]: e.target.value })`)
  L.push('')
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  const details = (pad) => [`${pad}<DetailList`, `${pad}  items={[`, ...items.map((i) => `${pad}    ${i},`), `${pad}  ]}`, `${pad}/>`]
  L.push(`      <PageHeader`)
  L.push(`        back={{ href: link('/${e.url}'), label: ${tr(e.title)} }}`)
  L.push(`        title={${title}}`)
  if (e.status) L.push(`        badge={<Badge tone={stageTone(r.${e.status.key}, ${e.status.constName})}>{valueLabel(r.${e.status.key})}</Badge>}`)
  if (edit) {
    L.push(`        actions={`)
    L.push(`          !form && (`)
    L.push(`            <>`)
    L.push(`              <Button variant="secondary" icon="pencil" onClick={() => setForm(toForm(r))}>`)
    L.push(`                {t('Edit')}`)
    L.push(`              </Button>`)
    L.push(`              <ConfirmButton title={t('Delete this record?')} text={t('It cannot be restored.')} confirm={t('Delete')} onConfirm={() => remove.run()}>`)
    L.push(`                {t('Delete')}`)
    L.push(`              </ConfirmButton>`)
    L.push(`            </>`)
    L.push(`          )`)
    L.push(`        }`)
  }
  L.push(`      />`)
  if (edit) {
    L.push(`      <ErrorText error={remove.error} />`)
    L.push(`      <Card title={form ? t('Edit') : t('Details')}>`)
    L.push(`        {form ? (`)
    L.push(`          <form onSubmit={submit} noValidate className="cr-form-grid">`)
    L.push(formFields(e, 12, { withStatus: true, statusFrom: e.status ? `r.${e.status.key}` : null, checked: true }))
    L.push(`            <ErrorText error={save.error} />`)
    L.push(`            <div className="cr-actions">`)
    L.push(`              <Button busy={save.busy}>{t('Save')}</Button>`)
    L.push(`              <Button type="button" variant="secondary" onClick={() => setForm(null)}>`)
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
    L.push(`      <Card title={t('Details')}>`)
    L.push(...details('        '))
    L.push(`      </Card>`)
  }
  L.push(`      <Card>`)
  L.push(`        <Tabs`)
  L.push(`          tabs={[`)
  L.push(`            // crmrails:${e.singular}-tabs`)
  L.push(HISTORY_TAB)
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

/**
 * A value for field f that looks like a real one, so a format rule added later (a phone or VIN pattern, a URL)
 * usually still accepts it: { value(n): the value, code: the same as a TypeScript expression of n }.
 * n keeps values apart (unique fields, search). Used by the generated tests, the form tests and crmrails try.
 */
export function sample(f) {
  const name = f.name.toLowerCase()
  const padded = (prefix, width) => ({ value: (n) => `${prefix}${String(n).padStart(width, '0')}`, code: `\`${prefix}\${String(n).padStart(${width}, '0')}\`` })
  switch (f.type) {
    case 'email':
      return { value: (n) => `test${n}@example.com`, code: '`test${n}@example.com`' }
    case 'int':
      return /year/.test(name) ? { value: (n) => 2000 + n, code: '2000 + n' } : { value: (n) => n, code: 'n' }
    case 'money':
      return { value: (n) => 10000 + n, code: '10000 + n' }
    case 'date':
      return { value: () => '2026-05-01', code: lit('2026-05-01') }
    case 'datetime':
      return { value: () => '2026-05-01T10:30:00.000Z', code: lit('2026-05-01T10:30:00.000Z') }
    case 'bool':
      return { value: () => true, code: 'true' }
    case 'enum':
    case 'status': {
      const values = f.values ?? []
      if (!f.unique || values.length < 2) return { value: () => values[0], code: lit(values[0]) }
      return { value: (n) => values[n % values.length], code: `([${values.map(lit).join(', ')}] as const)[n % ${values.length}]` }
    }
  }
  if (/phone|tel|mobile/.test(name)) return padded('+1555010', 4)
  if (/vin/.test(name)) return padded('1HGCM8263', 8)
  if (/url|website|site|link/.test(name)) return { value: (n) => `https://example.com/${n}`, code: '`https://example.com/${n}`' }
  if (/zip|post/.test(name)) return { value: (n) => String(10000 + n), code: 'String(10000 + n)' }
  const text = `Test ${words(f.name)} `
  return { value: (n) => `${text}${n}`, code: `\`${text}\${n}\`` }
}

/** sample(f).value(n) as a literal, for code that needs one fixed value (the form test). */
export const sampleOf = (f, n) => {
  const v = sample(f).value(n)
  return typeof v === 'string' ? lit(v) : String(v)
}

function testFile(e) {
  const url = `/${e.url}`
  const owned = !e.shared
  const required = e.links.filter((L) => L.required)
  const valid = `valid${e.Singular}`
  const validFields = e.fields.filter((f) => (f.required || f.unique) && f.type !== 'ref' && f.type !== 'status')
  /** The body of a new row: valid<Name>(n), the required links (rows seeded per test), then `extra` ({ key: code }). */
  const bodyOf = (n, extra = {}, suffix = '') => {
    const parts = [`...${valid}(${n})`, ...required.filter((L) => !(L.key in extra)).map((L) => `${L.key}: ${L.name}Row${suffix}.id`), ...Object.entries(extra).map(([k, v]) => `${k}: ${v}`)]
    return parts.length === 1 ? `${valid}(${n})` : `{ ${parts.join(', ')} }`
  }
  const ownerOf = (L, who) => (L.owned ? `, { ownerId: ${who}.user.id }` : L.createdBy ? `, { createdBy: ${who}.user.id }` : '')
  // A required link to a person on the team points at the test's own user.
  const linkLines = (who, suffix = '') => required.map((L) => (L.table === 'users' ? `  const ${L.name}Row${suffix} = ${who}.user\n` : `  const ${L.name}Row${suffix} = seed(${L.table}${ownerOf(L, who)})\n`)).join('')
  const T = []
  T.push(`/**`)
  T.push(` * A ${words(e.singular)} the API accepts; every test below builds its bodies from here. When you add a format rule`)
  T.push(` * (a VIN or phone pattern, a range), change the values here once. n keeps unique values apart.`)
  T.push(` */`)
  T.push(validFields.length ? `const ${valid} = (n: number) => ({ ${validFields.map((f) => `${f.key}: ${sample(f).code}`).join(', ')} })` : `const ${valid} = (_n: number) => ({})`)
  T.push('')
  T.push(`test('a manager adds ${an(words(e.singular))}${owned ? `; another manager gets 404 on it` : ' and everyone signed in sees it'}', async () => {`)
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
  T.push('')
  // Newest first; owned rows of a new manager are exactly the three made here, shared ones include other tests' rows.
  const searchField = validFields.find(isSearched)
  // A unique enum has too few values for three more rows.
  const listable = !validFields.some((f) => f.unique && isChoice(f))
  if (listable) {
    T.push(`test('the list pages through ${words(e.plural)} newest first${searchField ? ` and finds one by ${words(searchField.name)}` : ''}', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const ids: number[] = []`)
    T.push(`  for (const n of [21, 22, 23]) ids.push((await a.request('POST', '${url}', ${bodyOf('n')})).body.id)`)
    T.push(`  const first = (await a.request('GET', '${url}?limit=2')).body`)
    T.push(`  expect(first.rows.map((r: { id: number }) => r.id)).toEqual([ids[2], ids[1]])`)
    T.push(owned ? `  expect(first.total).toBe(3)` : `  expect(first.total).toBeGreaterThanOrEqual(3)`)
    if (owned) T.push(`  expect((await a.request('GET', '${url}?limit=2&offset=2')).body.rows.map((r: { id: number }) => r.id)).toEqual([ids[0]])`)
    if (searchField) {
      T.push(`  const found = (await a.request('GET', \`${url}?q=\${encodeURIComponent(${valid}(22).${searchField.key})}\`)).body`)
      T.push(`  expect(found.rows.map((r: { id: number }) => r.id)).toEqual([ids[1]])`)
    }
    T.push(`})`)
    T.push('')
    T.push(`test('the CSV and Excel export hold what the list shows: ${owned ? "own rows only, " : ''}with its filters', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + linkLines('b', 'B') + `  const mine = (await a.request('POST', '${url}', ${bodyOf(41)})).body`)
    T.push(`  const theirs = (await b.request('POST', '${url}', ${bodyOf(42, {}, 'B')})).body`)
    T.push(`  /** The ids in the first column of a CSV export, under its header line. */`)
    T.push(`  const idsOf = async (query: string) => String((await a.request('GET', \`${url}/export?\${query}\`)).body).trim().split('\\r\\n').slice(1).map((line) => Number(line.split(',')[0]))`)
    T.push(`  const all = await idsOf('format=csv')`)
    T.push(`  expect(all).toContain(mine.id)`)
    T.push(owned ? `  expect(all).not.toContain(theirs.id)` : `  expect(all).toContain(theirs.id)`)
    if (searchField) T.push(`  expect(await idsOf(\`q=\${encodeURIComponent(${valid}(41).${searchField.key})}\`)).toEqual([mine.id])`)
    T.push(`  const xlsx = await a.request('GET', '${url}/export?format=xlsx')`)
    T.push(`  expect(xlsx.status).toBe(200)`)
    T.push(`  expect(String(xlsx.body).startsWith('PK')).toBe(true)`)
    T.push(`  expect((await anon().request('GET', '${url}/export')).status).toBe(401)`)
    T.push(`})`)
  }
  if (owned && listable) {
    T.push('')
    T.push(`test('an admin narrows the list to one owner and to when rows were added', async () => {`)
    T.push(`  const admin = as('admin')`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + linkLines('b', 'B') + `  const mine = (await a.request('POST', '${url}', ${bodyOf(51)})).body`)
    T.push(`  const theirs = (await b.request('POST', '${url}', ${bodyOf(52, {}, 'B')})).body`)
    T.push(`  const ids = async (query: string) => (await admin.request('GET', \`${url}?limit=500&\${query}\`)).body.rows.map((r: { id: number }) => r.id)`)
    T.push(`  expect(await ids(\`ownerId=\${a.user.id}\`)).toEqual([mine.id])`)
    T.push(`  expect(await ids(\`ownerId=\${b.user.id}\`)).toEqual([theirs.id])`)
    T.push(`  // A manager asking for someone else's rows gets none: the owner filter narrows, never widens.`)
    T.push(`  expect((await a.request('GET', \`${url}?ownerId=\${b.user.id}\`)).body.rows).toEqual([])`)
    T.push(`  const tomorrow = new Date(Date.now() + 86400_000).toISOString()`)
    T.push(`  expect(await ids(\`ownerId=\${a.user.id}&addedFrom=\${tomorrow}\`)).toEqual([])`)
    T.push(`  expect(await ids(\`ownerId=\${a.user.id}&addedTo=\${tomorrow}\`)).toEqual([mine.id])`)
    T.push(`})`)
  }
  if (e.assign) {
    T.push('')
    T.push(`test('a ${words(e.singular)} handed to another manager is theirs: they see it, the one who handed it over does not', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + `  const handed = await a.request('POST', '${url}', ${bodyOf(61, { ownerId: 'b.user.id' })})`)
    T.push(`  expect(handed.status).toBe(200)`)
    T.push(`  expect(handed.body.ownerId).toBe(b.user.id)`)
    T.push(`  expect((await b.request('GET', \`${url}/\${handed.body.id}\`)).status).toBe(200)`)
    T.push(`  expect((await a.request('GET', \`${url}/\${handed.body.id}\`)).status).toBe(404)`)
    T.push(`  expect((await a.request('POST', '${url}', ${bodyOf(62)})).body.ownerId).toBe(a.user.id)`)
    T.push(`  expect((await a.request('POST', '${url}', ${bodyOf(63, { ownerId: '999999' })})).status).toBe(404)`)
    T.push(`})`)
  }
  const foreign = e.links.find((L) => L.owned)
  if (foreign) {
    T.push('')
    T.push(`test('nobody links ${an(words(e.singular))} to ${an(words(foreign.singular))} they cannot see', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + `  const theirs = seed(${foreign.table}, { ownerId: b.user.id })`)
    T.push(`  expect((await a.request('POST', '${url}', ${bodyOf(5, { [foreign.key]: 'theirs.id' })})).status).toBe(404)`)
    T.push(`})`)
  }
  const O = e.ownerLink
  if (O) {
    T.push('')
    T.push(`test('${an(words(e.singular))} an admin adds to the ${words(O.singular)} of a manager belongs to that manager', async () => {`)
    T.push(`  const admin = as('admin')`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + `  const created = await admin.request('POST', '${url}', ${bodyOf(7)})`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  expect(created.body.ownerId).toBe(a.user.id)`)
    T.push(`  expect((await a.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(200)`)
    T.push(`  expect((await b.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
    T.push(`})`)
  }
  const uniques = e.fields.filter((f) => f.unique)
  if (uniques.length) {
    const names = uniques.map((f) => words(f.name)).join(' and ')
    const everyone = e.shared || uniques.some((f) => f.global)
    T.push('')
    T.push(`test('the same ${names} twice is refused with 409', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const row = ${bodyOf(2)}`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(200)`)
    T.push(`  expect((await a.request('POST', '${url}', row)).status).toBe(409)`)
    T.push(`})`)
    T.push('')
    if (everyone) {
      T.push(`test('another manager gets 409 on the same ${names} too, and the answer names nothing but the field', async () => {`)
    } else {
      T.push(`test('another manager may store the same ${names}: unique among the rows of one owner', async () => {`)
    }
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + linkLines('b', 'B') + `  expect((await a.request('POST', '${url}', ${bodyOf(3)})).status).toBe(200)`)
    if (everyone) {
      T.push(`  const again = await b.request('POST', '${url}', ${bodyOf(3, {}, 'B')})`)
      T.push(`  expect(again.status).toBe(409)`)
      T.push(`  expect(Object.keys(again.body)).toEqual(['error'])`)
    } else {
      T.push(`  expect((await b.request('POST', '${url}', ${bodyOf(3, {}, 'B')})).status).toBe(200)`)
    }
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
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(4)})`)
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
  } else {
    T.push('')
    T.push(`test('a PATCH with no fields answers 400', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const created = (await a.request('POST', '${url}', ${bodyOf(8)})).body`)
    T.push(`  expect((await a.request('PATCH', \`${url}/\${created.id}\`, {})).status).toBe(400)`)
    T.push(`})`)
  }
  for (const f of e.ledger ? [] : e.fields.filter(isFile)) {
    const at = (id) => `\`${url}/\${${id}}/${f.key}\``
    const one = (id) => `\`${url}/\${${id}}/${f.key}${f.many ? '/0' : ''}\``
    const good = sampleFile(f.fileTypes[0])
    T.push('')
    T.push(`test('${words(f.name)}: manager A uploads and downloads ${f.many ? 'a file' : 'the file'}; ${owned ? 'manager B gets 404' : 'manager B reads it but cannot change it'}, a visitor 401; it is deleted with the row', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const b = as('manager')`)
    T.push(linkLines('a') + `  const row = (await a.request('POST', '${url}', ${bodyOf(9)})).body`)
    T.push(`  const up = await a.request('POST', ${at('row.id')}, fileForm(${good.parts}, '${good.name}'))`)
    T.push(`  expect(up.status).toBe(200)`)
    T.push(`  expect((await a.request('GET', ${one('row.id')})).body).toContain('crmrails test file')`)
    T.push(`  expect((await b.request('GET', ${one('row.id')})).status).toBe(${owned ? 404 : 200})`)
    T.push(`  expect((await b.request('POST', ${at('row.id')}, fileForm(${good.parts}, '${good.name}'))).status).toBe(${owned ? 404 : 403})`)
    T.push(`  expect((await anon().request('GET', ${one('row.id')})).status).toBe(401)`)
    T.push(`  // The type is read from the first bytes: a program renamed to .${f.fileTypes[0]} is refused too.`)
    T.push(`  expect((await a.request('POST', ${at('row.id')}, fileForm(['MZ crmrails test file'], 'test.${f.fileTypes[0]}'))).status).toBe(415)`)
    T.push(`  expect(existsSync(join(UPLOADS_DIR, up.body.path))).toBe(true)`)
    T.push(`  expect((await a.request('DELETE', \`${url}/\${row.id}\`)).status).toBe(200)`)
    T.push(`  expect(existsSync(join(UPLOADS_DIR, up.body.path))).toBe(false)`)
    T.push(`})`)
  }
  if (e.tenants) {
    // Numbers 31-33: values no other test here uses, so a unique field never collides.
    // A field and value for a PATCH that the route accepts (an empty body would not reach the organization filter).
    const edit = e.fields.find((f) => f.type !== 'ref' && f.type !== 'status' && sampleOf(f, 33) !== undefined)
    T.push('')
    T.push(`test('nobody in another organization sees or changes ${an(words(e.singular))}, not even its admin', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const other = as('admin', { org: newOrg().id })`)
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', ${bodyOf(31)})`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  expect((await other.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
    T.push(`  expect((await other.request('GET', '${url}')).body.rows.some((r: { id: number }) => r.id === created.body.id)).toBe(false)`)
    if (!e.ledger) {
      if (edit) T.push(`  expect((await other.request('PATCH', \`${url}/\${created.body.id}\`, { ${edit.key}: ${sampleOf(edit, 33)} })).status).toBe(404)`)
      T.push(`  expect((await other.request('DELETE', \`${url}/\${created.body.id}\`)).status).toBe(404)`)
      T.push(`  expect((await a.request('GET', \`${url}/\${created.body.id}\`)).status).toBe(200)`)
    }
    T.push(`})`)
    T.push('')
    T.push(`test('orgId comes from the session, not from the request', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(linkLines('a') + `  const created = await a.request('POST', '${url}', { ...${bodyOf(32)}, orgId: newOrg().id })`)
    T.push(`  expect(created.body.orgId).toBe(a.user.orgId)`)
    T.push(`})`)
  }
  // Days relative to today (?<date>Before=, ?<date>Within=, ?overdue=) on the first date field.
  const dated = e.fields.find((f) => f.type === 'date' || f.type === 'datetime')
  const ownKey = owned ? 'ownerId' : 'createdBy'
  if (dated && !e.tenants) {
    const D = dated.key
    T.push('')
    T.push(`test('${words(D)} before today, within the next 7 days, overdue', async () => {`)
    T.push(`  const a = as('manager')`)
    T.push(`  const at = (days: number) => new Date(Date.now() + days * 86_400_000)`)
    T.push(`  const past = seed(${e.plural}, { ${ownKey}: a.user.id, ${D}: at(-3) })`)
    T.push(`  const soon = seed(${e.plural}, { ${ownKey}: a.user.id, ${D}: at(3) })`)
    T.push(`  const later = seed(${e.plural}, { ${ownKey}: a.user.id, ${D}: at(40) })`)
    T.push(`  const ids = async (query: string) => (await a.request('GET', \`${url}?limit=500&\${query}\`)).body.rows.map((r: { id: number }) => r.id)`)
    T.push(`  for (const query of ['${D}Before=today', 'overdue=${D}', '${D}Within=-7d']) {`)
    T.push(`    expect(await ids(query)).toContain(past.id)`)
    T.push(`    expect(await ids(query)).not.toContain(soon.id)`)
    T.push(`  }`)
    T.push(`  expect(await ids('${D}Within=7d')).toContain(soon.id)`)
    T.push(`  expect(await ids('${D}Within=7d')).not.toContain(later.id)`)
    T.push(`  expect(await ids('${D}After=today+7d')).toEqual(expect.arrayContaining([later.id]))`)
    T.push(`  expect(await ids('${D}After=today+7d')).not.toContain(soon.id)`)
    T.push(`  expect((await a.request('GET', '${url}?${D}Before=soon')).status).toBe(400)`)
    T.push(`})`)
  }
  const fileTests = !e.ledger && e.fields.some(isFile)
  if (fileTests) {
    T.push('')
    T.push(`/** A multipart form with one file, as the record page sends it. */`)
    T.push(`function fileForm(parts: BlobPart[], name: string) {`)
    T.push(`  const form = new FormData()`)
    T.push(`  form.append('file', new File(parts, name))`)
    T.push(`  return form`)
    T.push(`}`)
  }
  const code = T.join('\n')
  const H = []
  H.push(`// ${pascal(words(e.plural))}: tests written by \`crmrails add entity\`. crmrails check runs them.`)
  H.push(`// Add the business rules of ${words(e.plural)} here: what must be refused, what must add up.`)
  H.push(`import { expect, test } from 'bun:test'`)
  if (fileTests) H.push(`import { existsSync } from 'node:fs'`, `import { join } from 'node:path'`, `import { UPLOADS_DIR } from '../api/_files'`)
  const tables = [...new Set([...required, ...(foreign ? [foreign] : [])].map((L) => L.table).filter((t) => t !== 'users'))]
  if (dated && !e.tenants && !tables.includes(e.plural)) tables.push(e.plural)
  if (tables.length) H.push(`import { ${tables.join(', ')} } from '../db/schema'`)
  H.push(`import { ${used(code, ['anon', 'as', 'newOrg', 'seed']).join(', ')} } from './harness'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

/** A small file of this kind that saveUpload accepts (the right first bytes), with the text 'crmrails test file' in it. */
export function sampleFile(kind) {
  const text = 'crmrails test file'
  const bytes = { jpg: [0xff, 0xd8, 0xff, 0xe0], png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }[kind]
  const head = { pdf: '%PDF-1.4 ', gif: 'GIF89a ', webp: 'RIFF0000WEBP ' }[kind] ?? ''
  return {
    parts: bytes ? `[new Uint8Array([${bytes.map((b) => `0x${b.toString(16).padStart(2, '0')}`).join(', ')}]), ${lit(text)}]` : `[${lit(head + text)}]`,
    bytes: bytes ? [...bytes, ...Buffer.from(text)] : [...Buffer.from(head + text)],
    name: `test.${kind}`,
  }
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
  // The log is read through visibleTo(user, activities.userId): managers see their own actions.
  addTableRight(root, 'activities', { rows: 'own', can: 'LOOK' })
  return { from: './_activity', installed: true }
}

/** changesOf in app/api/_activity.ts (added to apps made before it); false when the file is not the generated one. */
export function ensureChangesOf(root) {
  const path = join(root, 'app', 'api', '_activity.ts')
  if (!existsSync(path)) return false
  const text = readFileSync(path, 'utf8')
  if (/export function changesOf\b/.test(text)) return true
  const block = readFileSync(join(ACTIVITY_DIR, 'app', 'api', '_activity.ts'), 'utf8').match(/\n\/\*\*\n \* What an edit changed[\s\S]*$/)
  if (!block) throw new Error('changesOf is missing from the crmrails activity template')
  writeFileSync(path, text.trimEnd() + '\n' + block[0])
  return true
}

/**
 * app/api/_team.ts: assertTeamMember(user, id), the check that a row is handed to a person on the team (of the user's
 * organization in an app with organizations). Returns true when the file was written.
 */
export function ensureTeamFile(root) {
  const path = join(root, 'app', 'api', '_team.ts')
  if (existsSync(path)) return false
  const tenants = !!loadConfig(root).tenants
  writeFileSync(
    path,
    [
      `// Handing a row to someone (crmrails add entity --assign, add bulk): the person must be on the team${tenants ? ' of the same organization' : ''}.`,
      `//   await assertTeamMember(c.get('user'), data.ownerId)   — 404 'user not found' otherwise`,
      `import { and, eq } from 'drizzle-orm'`,
      `import { db } from '../db/client'`,
      `import { users } from '../db/schema'`,
      `import type { SessionUser } from './_guard'`,
      `import { notFound } from './_owned'`,
      ``,
      `export async function assertTeamMember(user: SessionUser, id: number) {`,
      `  const [person] = await db`,
      `    .select({ id: users.id })`,
      `    .from(users)`,
      `    .where(and(eq(users.id, id)${tenants ? ', eq(users.orgId, user.orgId)' : ''}))`,
      `  if (!person) notFound('user')`,
      `}`,
      ``,
    ].join('\n'),
  )
  return true
}

/** A block of app/ui/kit.tsx (Pager, FileLink, FileField), for apps made before it existed. Returns true when it was added. */
function ensureKitBlock(root, name, start) {
  const kit = join(root, 'app', 'ui', 'kit.tsx')
  const text = readFileSync(kit, 'utf8')
  if (new RegExp(`export function ${name}\\b`).test(text)) return false
  const block = readFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'kit.tsx'), 'utf8').match(new RegExp(`\\n\\/\\*\\* ${start}[\\s\\S]*?\\n}\\n`))
  if (!block) throw new Error(`the ${name} block is missing from the crmrails template`)
  writeFileSync(kit, text.trimEnd() + '\n' + block[0])
  return true
}
const ensurePager = (root) => ensureKitBlock(root, 'Pager', 'Page through a list')
/** whenOptions in app/ui/kit.tsx: the date filters of list pages (apps made before them lack it). */
export const ensureWhenOptions = (root) => ensureKitBlock(root, 'whenOptions', 'Choices of a date filter')

/**
 * The generated file tests send a FormData through as(...).request; app/test/harness.ts of apps made before that
 * sent JSON only. Returns true when the harness was changed, null when it was edited too much to change.
 */
function ensureHarnessForms(root) {
  const path = join(root, 'app', 'test', 'harness.ts')
  if (!existsSync(path)) return null
  const text = readFileSync(path, 'utf8')
  if (text.includes('instanceof FormData')) return false
  const old = ["  const headers: Record<string, string> = { 'content-type': 'application/json' }", '  if (cookie) headers.cookie = cookie', '  const res = await api.request(`/api${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }, { ip })'].join('\n')
  if (!text.includes(old)) return null
  const now = [
    '  // A FormData (a file upload) goes as multipart; anything else as JSON.',
    '  const form = json instanceof FormData',
    "  const headers: Record<string, string> = form ? {} : { 'content-type': 'application/json' }",
    '  if (cookie) headers.cookie = cookie',
    '  const res = await api.request(`/api${path}`, { method, headers, body: json === undefined ? undefined : form ? json : JSON.stringify(json) }, { ip })',
  ].join('\n')
  writeFileSync(path, text.replace(old, now))
  return true
}

/**
 * The link whose row decides who owns a new row, or null (the person who adds it owns it).
 * Default: --parent when that table is owned, else the first required link to an owned table, so that a row
 * an admin adds to a manager's client is that manager's. --owner-from <field> picks a link, --owner-from creator none.
 */
function ownerLinkOf(e, ownerFrom) {
  if (e.shared || ownerFrom === 'creator') return null
  const candidates = e.links.filter((L) => L.required && L.owned)
  if (ownerFrom === null) return candidates.find((L) => L === e.parent) ?? candidates[0] ?? null
  const L = e.links.find((l) => l.name === ownerFrom)
  if (!L) throw new Error(`--owner-from ${ownerFrom}: no link named ${ownerFrom}; links: ${e.links.map((l) => l.name).join(', ') || 'none'}, or creator`)
  if (!L.required) throw new Error(`--owner-from ${ownerFrom}: the link may be empty, so it cannot decide the owner; make it ${ownerFrom}:ref:${L.table}:required or use --owner-from creator`)
  if (!L.owned) throw new Error(`--owner-from ${ownerFrom}: ${L.table} has no owner (it is shared); use --owner-from creator`)
  return L
}

/** A table this entity links to (--parent or a ref field): where it lives, what to show of it, whether it is owned. */
function resolveLink(root, config, { table, kind, name, key, required, title }) {
  const flag = kind === 'parent' ? `--parent ${table}` : `${name}:ref:${table}`
  if (table === 'users') {
    // A person on the team (who works on it, who is responsible): picked from GET /api/users/names, open to everyone signed in.
    if (kind === 'parent') throw new Error('--parent users: rows already belong to a person (ownerId); use a field, e.g. assignee:ref:users')
    return { kind, name, key, required, table, file: 'auth', singular: 'user', url: 'users.names', label: 'name', alias: `${name}Name`, query: 'usersList', title, listArgs: '', items: 'usersList.data', hasCard: false, owned: false, orgScoped: !!config.tenants, createdBy: false, tabs: null }
  }
  const found = findTable(root, table)
  if (!found) throw new Error(`${flag}: no table "export const ${table} = sqliteTable(" in app/db; add it first (crmrails add entity ${table} ...)`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (!indexText.includes(`'/${table}'`)) throw new Error(`${flag}: there is no /api/${table} endpoint to pick from`)
  const singular = config.entities?.[table]?.singular ?? singularOf(table)
  const apiPath = join(root, 'app', 'api', `${table}.ts`)
  const apiText = existsSync(apiPath) ? readFileSync(apiPath, 'utf8') : ''
  const pagesText = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  const paged = apiText.includes('c.json({ rows, total })')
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
    // A list made by this version answers { rows, total } and pages; a picker asks for as many rows as it may.
    listArgs: paged ? `{ query: { limit: '${LIST_MAX}' } }` : /\.get\(\s*'\/'\s*,\s*query\(/.test(apiText) ? '{ query: {} }' : '',
    items: paged ? `${table}List.data?.rows` : `${table}List.data`,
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
export async function addEntity(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false, tabs: withTabs = true } = {}) {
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
    dialect: dialectOf(root),
    roles: true,
    ownerKey: opts.shared ? 'createdBy' : 'ownerId',
    ledger: opts.ledger,
    external: opts.external,
    kanban: opts.kanban,
    flow: opts.flow,
    assign: opts.assign,
    title: opts.title ?? pascal(words(plural)),
    singularTitle: opts.singularTitle ?? opts.title ?? pascal(words(singular)),
    fields: opts.fields.map((f) => ({
      ...f,
      positive: opts.ledger && (f.type === 'int' || f.type === 'money') && !opts.signed.includes(f.name),
      constName: `${snake(singular).toUpperCase()}_${snake(f.name).toUpperCase()}`,
      uploadConst: `${snake(f.name).toUpperCase()}_UPLOAD`,
    })),
    parent: null,
    links: [],
  }
  e.status = status ? e.fields.find((f) => f.name === status.name) : null
  if (e.ledger && e.fields.some(isFile)) throw new Error('a --ledger row never changes, so files cannot be added to it later; keep the file field on the parent (e.g. the contract) or drop --ledger')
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
  if (e.links.filter((L) => L.table === 'users').length > 1) throw new Error('one link to users per entity (the list joins users once); keep one, e.g. assignee:ref:users')
  for (const L of e.links) if (e.fields.some((f) => f.key === L.alias)) throw new Error(`field "${L.alias}" clashes with the name of the linked ${L.singular}; rename it`)
  e.ownerLink = ownerLinkOf(e, opts.ownerFrom)
  // Two links to one table: only the first gets the tab on that table's page. (crmrails add tasks writes tabs of its own.)
  const tabbed = new Set()
  for (const L of e.links) {
    if (!withTabs) L.tabs = null
    if (L.tabs && tabbed.has(L.table)) L.tabs = null
    if (L.tabs) tabbed.add(L.table)
  }

  const snap = snapshot ? takeSnapshot(root, `before add entity ${plural}`) : null
  const rightsUpgrade = ensureRights(root)
  const activity = ensureActivity(root)
  e.logFrom = activity.from
  // Edits are logged with what they changed (changesOf); apps made before it get the function added.
  e.changes = activity.from === './_activity' && ensureChangesOf(root)
  const teamAdded = e.assign ? ensureTeamFile(root) : false
  const pagerAdded = ensurePager(root)
  const hasFiles = e.fields.some(isFile)
  const fileKit = hasFiles ? [ensureKitBlock(root, 'FileLink', 'A stored file'), ensureKitBlock(root, 'FileField', 'The files of one field')].some(Boolean) : false
  const harness = hasFiles && !e.ledger ? ensureHarnessForms(root) : false
  // Apps made before lists had CSV and Excel export get its helpers.
  const upgraded = [...ensureTemplateFiles(root, ['app/api/_export.ts']), ...ensureKitParts(root)]
  // Date filters relative to today (?<date>Before=today, ?<date>Within=7d) and their choices on the list page.
  if (e.fields.some((f) => f.type === 'date' || f.type === 'datetime')) {
    upgraded.push(...ensureTemplateFiles(root, ['app/api/_report.ts', 'app/api/_dates.ts']))
    if (ensureWhenOptions(root)) upgraded.push('app/ui/kit.tsx (whenOptions)')
  }
  addTexts(root, { known: ['ID', 'CSV', 'Excel', 'Chart', 'Table', 'Owner', 'Assignee', 'Me', ...DATE_FILTER_TEXTS] })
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
  addTableRight(root, plural, { shared: e.shared, ledger: e.ledger, assign: e.assign })
  // :unique:global on an owned table: whether a value is taken is not private (app/rights.ts says so for check).
  if (!e.shared) for (const f of e.fields.filter((x) => x.unique && x.global)) addGlobalUnique(root, `${plural}.${f.key}`)
  const todo = addTranslationStubs(root, e, opts)

  // What crmrails add form (and the next add entity) need to know about this entity.
  const fresh = loadConfig(root)
  fresh.entities = {
    ...fresh.entities,
    [plural]: {
      singular,
      label: e.labelField?.key ?? null,
      shared: e.shared,
      ledger: e.ledger,
      ...(opts.kind ? { kind: { key: 'kind', ...opts.kind } } : {}),
      parent: e.parent?.table ?? null,
      // crmrails try checks that a row the admin links to manager A's record is A's.
      ownerFrom: e.ownerLink?.key ?? null,
      ...(e.assign ? { assign: true } : {}),
      fields: e.fields.map((f) => ({ name: f.name, type: f.type, key: f.key, required: f.required, ...(f.unique ? { unique: true } : {}), ...(f.global ? { global: true } : {}), ...(f.label ? { label: f.label } : {}), ...(f.refTable ? { ref: f.refTable } : {}), ...(f.values.length ? { values: f.values } : {}), ...(isFile(f) ? { many: f.many, types: f.fileTypes, maxBytes: f.maxBytes } : {}) })),
    },
  }
  saveConfig(root, fresh)
  // A bulk owner change of the table this one takes its owner from now moves these rows too.
  const { addFollowerMoves } = await import('./crm.mjs')
  const moved = addFollowerMoves(root, { adds: [plural] })
  const movesAdded = moved.map((m) => m.file)

  const out = entitySummary(e, Object.keys(files), tabs, activity.installed, opts.kind)
  const roles = Object.keys(loadConfig(root).roles ?? {})
  if (roles.length) out.push(`  roles  ${roles.join(', ')}: 403 on /api/${plural} until app/rights.ts gives it to them (crmrails help rights)`)
  if (movesAdded.length) out.push(`  owners ${movesAdded.join(', ')}: an owner change (bulk, or a handover of an --assign row) moves ${plural} along`)
  for (const h of moved.byHand) out.push(`  by hand: ${h}`)
  if (rightsUpgrade.changed.length) out.push(`upgraded to app/rights.ts: ${rightsUpgrade.changed.join(', ')}`)
  for (const h of rightsUpgrade.byHand) out.push(`  by hand: ${h}`)
  if (pagerAdded) out.push('app/ui/kit.tsx: added Pager (the list pages use it)')
  if (fileKit) out.push('app/ui/kit.tsx: added FileLink and FileField (the pages show files with them)')
  if (harness === true) out.push('app/test/harness.ts: request() now sends a FormData as multipart (the file tests use it)')
  if (harness === null) out.push('app/test/harness.ts: make request() send a FormData as multipart (no content-type header, the FormData as body); the file tests need it')
  if (upgraded.length) out.push(`added for the export links: ${upgraded.join(', ')}`)
  if (teamAdded) out.push('app/api/_team.ts: assertTeamMember (who a row may be handed to)')
  if (opts.calendar) {
    const { addCalendar } = await import('./crm.mjs')
    await addCalendar([`${plural}.${opts.calendar}`], { root, snapshot: false, migrate: false, quiet: true, report: out })
  }
  if (snap) out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(todoLine(root, todo))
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
  return `${f.key}${f.required && f.type !== 'status' ? '*' : ''} ${what}${f.unique ? (f.global ? ' unique for all' : ' unique') : ''}`
}

/**
 * What `add entity` made, in a few lines, so an agent need not open the files to learn it:
 * routes with methods, the JSON body, pages, files, and where business rules go.
 */
function entitySummary(e, written, tabs, activityAdded, kinds = null) {
  const T = e.url
  const O = e.ownerLink
  const kind = e.shared
    ? 'shared: everyone signed in reads' + (e.ledger ? '' : '; the creator or an admin edits')
    : 'owned: managers see their own, admins all' + (O ? `; a new row belongs to its ${words(O.name)}'s owner (--owner-from creator: to whoever adds it)` : '')
  const out = [`added ${e.plural} (${kind}${e.ledger ? '; ledger: rows are only added' : ''}${e.tenants ? '; inside one organization' : ''})`]
  const params = [...(e.fields.some(isSearched) ? ['q'] : []), ...e.links.map((L) => L.key), ...e.fields.filter(isChoice).map((f) => f.key), ...e.fields.filter((f) => f.type === 'date' || f.type === 'datetime').flatMap((f) => [`${f.key}From`, `${f.key}To`, `${f.key}Before`, `${f.key}After`, `${f.key}Within`]), ...(e.fields.some((f) => f.type === 'date' || f.type === 'datetime') ? ['overdue'] : []), ...(e.shared ? [] : ['ownerId']), 'addedFrom', 'addedTo', 'limit', 'offset']
  out.push(`  api    GET POST /api/${T} · ${e.ledger ? 'GET' : 'GET PATCH DELETE'} /api/${T}/:id; the list takes ${params.map((p) => `?${p}=`).join(' ')} and answers { rows, total }; GET /api/${T}/export?format=csv|xlsx takes the same filters`)
  const body = [...e.fields.filter(isJson).map((f) => (kinds && f.name === 'kind' ? `${jsonOf(f)} (${kinds.plus.join(', ')} add${kinds.plus.length > 1 ? '' : 's'}, ${kinds.minus.join(', ')} subtract${kinds.minus.length > 1 ? '' : 's'})` : jsonOf(f))), ...(e.parent ? [`${e.parent.key}* id of ${e.parent.table}`] : []), ...(e.assign ? ['ownerId id of a user (the assignee; default whoever adds it)'] : [])]
  out.push(`  json   ${body.join(', ')}${body.some((b) => /^\w+\*/.test(b)) ? ' (* required)' : ''}${e.tenants ? '; orgId comes from the session' : ''}`)
  const files = e.fields.filter(isFile)
  if (files.length) {
    const what = files.map((f) => `${f.key}${f.many ? ` (many, up to 20): GET DELETE /api/${T}/:id/${f.key}/:n, POST /api/${T}/:id/${f.key} adds` : `: GET POST DELETE /api/${T}/:id/${f.key}`} [${f.fileTypes.join(' ')} ≤ ${sizeText(f.maxBytes)}]`)
    out.push(`  upload ${what.join('; ')}; POST is multipart with the field "file"; only who may see the row downloads; deleted with the row`)
  }
  const pages = [`/#/${T} (list${e.kanban ? ', lanes' : ''})`, `/#/${T}/:id (record)`, ...tabs.map((t) => `tab on ${t}`)]
  if (activityAdded) pages.push('/#/activity (activity log, new)')
  out.push(`  pages  ${pages.join(', ')}`)
  out.push(`  files  ${written.join(' ')}`)
  const flow = e.flow ? `; allowed ${words(e.status.name)} moves: ${e.status.constName}_FLOW in app/db/${T}.ts` : ''
  out.push(`  rules  business rules go in app/api/${T}.ts (${e.ledger ? '.post' : '.post / .patch'}, before the db call)${flow}; a test for each in app/test/${T}.test.ts, whose bodies come from valid${e.Singular}() at its top: after a format rule, change the values there`)
  return out
}

/** Texts of the list pages (search, filters, pages) and of the empty-PATCH answer, in template/base/app/locales/ru.ts. */
/** The choices of whenOptions (app/ui/kit.tsx). */
export const DATE_FILTER_TEXTS = ['All', 'Before today', 'Today', 'Next 7 days', 'Next 30 days', 'Last 30 days']
const LIST_TEXTS = ['ID', 'CSV', 'Excel', 'Search', 'All', '{field} from', '{field} to', '{from}–{to} of {total}', 'Previous', 'Next', 'nothing to change: send at least one field', ...FIRST_LOOK_TEXTS]
/** Texts of file fields (kit FileField, the upload routes), in template/base/app/locales/ru.ts. */
const FILE_TEXTS = ['Remove', 'file', 'file not found', 'send one file in the form field "file"', 'no more than 20 files here']

export { localeKeys }

/**
 * In an app not in English: the texts the pages show into app/locales/<lang>.ts. Names made from the table and fields get
 * // TODO translate; --title and label= are taken as written in the app's language (in a Russian app, as before: a Latin
 * title gets a TODO, a label is left to t()). Returns the TODO texts.
 */
export function addTranslationStubs(root, e, opts = {}) {
  const lang = appLang(root)
  if (lang === 'en') return []
  const names = []
  const own = []
  ;(opts.title ? own : names).push(e.title)
  ;(opts.singularTitle || opts.title ? own : names).push(e.singularTitle)
  for (const f of e.fields) {
    if (!f.label) names.push(labelOf(f))
    else if (lang !== 'ru') own.push(f.label)
    if (isChoice(f)) names.push(...f.values)
  }
  if (e.parent) names.push(e.parent.title)
  // The list page and its server messages; apps made before they existed have no entry yet.
  const known = [...LIST_TEXTS, ...(e.fields.some(isFile) ? FILE_TEXTS : [])]
  // Server messages name the record in English ("car not found"); the browser translates the name.
  const name = words(e.singular)
  if (!localeKeys(root).has(name)) {
    const given = opts.singularTitle || opts.title
    if (written(e.singularTitle) || (given && lang !== 'ru')) insertAtMarker(root, { file: localeFile(lang), marker: 'locales', line: `${quoted(name)}: ${quoted(e.singularTitle.toLowerCase())},` })
    else names.push(name)
  }
  return addTexts(root, { known, own, names })
}
