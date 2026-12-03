// crmrails add total <table>.<name> sum:<child>.<field> | count:<child> [--where f=v] [--sign f] [--min n] [--max n]
// A value computed from child rows (stock from moves, debt from charges and payments): one SQL expression in
// app/db/totals.ts, carried by the parent's list and record API and shown on its pages. With --min / --max every write
// to the child runs in a transaction that checks the bound after the write and answers 409, and a test is written.
// What it made is recorded in crmrails.json ("totals"); crmrails try reads it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { findTable, lit, localeKeys, parseKinds, sampleOf, singularOf, tr } from './entity.mjs'
import { appendItem, matchClose } from './external.mjs'

const USAGE = `usage: crmrails add total <table>.<name> sum:<child>.<field> | count:<child> [--where field=value] [--sign field] [--min n] [--max n] [--label Text] [--by link]
  sum:moves.qty      = the qty of the row's moves; count:deals = how many deals it has
  --sign kind        = kind's first value adds, the others subtract (--sign kind:in,return/out: before / add, after / subtract);
                       a ledger made with --kind is signed by its kinds without --sign
  --where stage=won  = only the child rows with that value
  --min 0, --max n   = a write to the child that leaves the total outside is refused with 409 (money totals in cents)
  --by <field>       = which link to the parent, when the child links to it twice
  example: crmrails add total items.stock sum:moves.qty --min 0`

const RESERVED = new Set(['id', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])
const NAME = /^[a-z][a-zA-Z0-9]*$/
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
/** "an item", "a move". */
const an = (w) => `${/^[aeiou]/i.test(w) ? 'an' : 'a'} ${w}`
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

function parseArgs(argv) {
  const o = { where: null, sign: null, min: null, max: null, by: null, label: null }
  const plain = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=([\s\S]*))?$/)
    if (!m) {
      plain.push(a)
      continue
    }
    if (!(m[1] in o)) throw new Error(`unknown option ${a}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '') throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  let text = plain.join(' ').trim()
  // "where stage=won" may come without the dashes, as in the docs' formula form.
  const where = text.match(/\s+where\s+([\s\S]+)$/i)
  if (where) {
    if (o.where !== null) throw new Error('one --where per total')
    o.where = where[1].trim()
    text = text.slice(0, where.index)
  }
  // items.stock sum:moves.qty, items.stock = sum(moves.qty), items.stock=sum moves.qty: all the same.
  const parts = text.replace(/[():=]/g, ' ').trim().split(/\s+/)
  const [target, fn, source] = parts
  const t = target?.match(/^([a-z][a-zA-Z0-9]*)\.([a-z][a-zA-Z0-9]*)$/)
  const s = source?.match(/^([a-z][a-zA-Z0-9]*)(?:\.([a-z][a-zA-Z0-9]*))?$/)
  if (parts.length !== 3 || !t || !['sum', 'count'].includes(fn) || !s) throw new Error(`cannot read "${text}"\n${USAGE}`)
  if (fn === 'sum' && !s[2]) throw new Error(`sum needs a field: sum:${s[1]}.<field>, e.g. sum:moves.qty`)
  if (fn === 'count' && s[2]) throw new Error(`count takes a table only: count:${s[1]} (add --where ${s[2]}=<value> to count some rows)`)
  for (const k of ['min', 'max']) {
    if (o[k] === null) continue
    if (!/^-?\d+$/.test(o[k])) throw new Error(`--${k} ${o[k]}: a whole number (money in cents), e.g. --${k} 0`)
    o[k] = Number(o[k])
  }
  if (o.min !== null && o.max !== null && o.min > o.max) throw new Error(`--min ${o.min} is above --max ${o.max}`)
  if (o.label !== null && !o.label.trim()) throw new Error('--label needs a text, e.g. --label Остаток')
  return { ...o, table: t[1], name: t[2], fn, child: s[1], field: s[2] ?? null }
}

/** Adds `names` to the `import { … } from '<from>'` line, or a new import line after the last one. */
export function ensureImport(text, names, from) {
  const m = new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*['"]${esc(from)}['"]`).exec(text)
  if (m) {
    const have = m[1].split(',').map((x) => x.trim()).filter(Boolean)
    const add = names.filter((n) => !have.some((h) => h === n || h === `type ${n}`))
    if (!add.length) return text
    return text.slice(0, m.index) + `import { ${[...have, ...add].join(', ')} } from '${from}'` + text.slice(m.index + m[0].length)
  }
  const lines = text.split('\n')
  let last = -1
  lines.forEach((l, i) => {
    if (/^import\s/.test(l)) last = i
  })
  lines.splice(last + 1, 0, `import { ${names.join(', ')} } from '${from}'`)
  return lines.join('\n')
}

/** [start, end) of the route handler `.<method>('<path>'` in an API file, or null. */
function handlerRange(text, method, path) {
  const m = new RegExp(`\\.${method}\\(\\s*'${esc(path)}'`).exec(text)
  if (!m) return null
  const open = m.index + m[0].indexOf('(')
  const close = matchClose(text, open)
  return close < 0 ? null : [m.index, close + 1]
}

const byHand = (file, what) => new Error(`${file} is not in the shape crmrails add entity wrote, so add total cannot edit it; ${what}. See crmrails help totals`)

// ---------------------------------------------------------------------------- the SQL

function totalsFile(existing, t) {
  const C = t.child
  const col = (k) => `${C}.${k}`
  const cond = (key, values) => (values.length === 1 ? `${'${'}eq(${col(key)}, ${lit(values[0])})}` : `${'${'}inArray(${col(key)}, [${values.map(lit).join(', ')}])}`)
  const amount = t.fn === 'count' ? '1' : `${'${'}${col(t.fieldKey)}}`
  let agg
  if (t.sign) agg = `sum(case when ${cond(t.sign.key, t.sign.plus)} then ${amount} when ${cond(t.sign.key, t.sign.minus)} then -${amount} else 0 end)`
  else agg = t.fn === 'count' ? 'count(*)' : `sum(${amount})`
  const link = `eq(${col(t.link.key)}, ${t.table}.id)`
  const whereExpr = t.where ? `and(${link}, eq(${col(t.where.key)}, ${t.where.code}))` : link
  const what = t.fn === 'count' ? `how many ${words(C)} it has` : `the ${words(t.fieldName)} of its ${words(C)}`
  const signed = t.sign ? `; ${t.sign.plus.join(', ')} add${t.sign.plus.length > 1 ? '' : 's'}, ${t.sign.minus.join(', ')} subtract${t.sign.minus.length > 1 ? '' : 's'}` : ''
  const only = t.where ? `; only ${words(C)} with ${words(t.where.name)} = ${t.where.value}` : ''
  const block = [
    `/** ${t.label} of ${an(words(t.singular))}: ${what}${signed}${only}. */`,
    `export const ${t.expr} = sql<number>\`coalesce(\${qb`,
    `  .select({ value: sql\`${agg}\` })`,
    `  .from(${C})`,
    `  .where(${whereExpr})}, 0)\``,
  ].join('\n')
  let text = existing ?? [
    `// Computed values (crmrails add total). Each is one SQL expression for a select from its table, so the list, the`,
    `// record page and the rules read the same number: db.select({ ...getTableColumns(items), stock: itemStock }).from(items).`,
    `// The subquery is built with QueryBuilder on purpose: a column put straight into a sql\`\` string loses its table name in a`,
    `// select from one table, so \${items.id} would read the child's own id and every row would get the same wrong total.`,
    `import { sql } from 'drizzle-orm'`,
    `import { QueryBuilder } from 'drizzle-orm/sqlite-core'`,
    ``,
    `const qb = new QueryBuilder()`,
    ``,
  ].join('\n')
  if (new RegExp(`export const ${t.expr}\\b`).test(text)) throw new Error(`app/db/totals.ts already has ${t.expr}; pick another name`)
  const ops = ['eq', ...(block.includes('inArray(') ? ['inArray'] : []), ...(block.includes('and(') ? ['and'] : [])]
  text = ensureImport(text, ops, 'drizzle-orm')
  for (const table of [t.table, C]) text = ensureImport(text, [table], `./${table}`)
  return text.trimEnd() + '\n\n' + block + '\n'
}

// ---------------------------------------------------------------------------- the parent's API: the total in GET / and GET /:id

function parentApi(text, t, file) {
  const T = t.table
  const add = `${t.name}: ${t.expr}`
  const spread = `.select({ ...getTableColumns(${T}), `
  let done = 0
  // Rows with linked names come from selectRows(user): the total goes into its select once.
  const rowsDef = text.indexOf('const selectRows = (user: SessionUser) =>')
  if (rowsDef >= 0) {
    const at = text.indexOf(spread, rowsDef)
    if (at < 0 || at > rowsDef + 400) throw byHand(file, `add ${add} to the select of selectRows`)
    text = text.slice(0, at + spread.length) + `${add}, ` + text.slice(at + spread.length)
  }
  for (const path of ['/', '/:id']) {
    const r = handlerRange(text, 'get', path)
    if (!r) throw byHand(file, `GET ${path} is missing`)
    let h = text.slice(r[0], r[1])
    if (h.includes('selectRows(')) {
      if (rowsDef < 0) throw byHand(file, `add ${add} to the select of GET ${path}`)
      done++
      continue
    }
    if (h.includes(spread)) h = h.replace(spread, `${spread}${add}, `)
    else if (h.includes(`db.select().from(${T})`)) h = h.replace(`db.select().from(${T})`, `db.select({ ...getTableColumns(${T}), ${add} }).from(${T})`)
    else throw byHand(file, `select ${add} in GET ${path}: db.select({ ...getTableColumns(${T}), ${add} }).from(${T})`)
    text = text.slice(0, r[0]) + h + text.slice(r[1])
    done++
  }
  text = ensureImport(text, ['getTableColumns'], 'drizzle-orm')
  return ensureImport(text, [t.expr], '../db/totals')
}

// ---------------------------------------------------------------------------- the child's API: writes in a transaction that checks the bound

/** `const row = <write>` in a handler → the same write inside db.transaction, with checkTotals after it. */
function wrapWrite(h, method, child, file) {
  const at = h.indexOf('\n    const row = ')
  if (at < 0) throw byHand(file, `wrap the ${method.toUpperCase()} write in db.transaction and call checkTotals(tx, row) after it`)
  const rest = h.slice(at + 1)
  const next = rest.slice(1).search(/\n {4}[A-Za-z_]/)
  if (next < 0) throw byHand(file, `wrap the ${method.toUpperCase()} write in db.transaction and call checkTotals(tx, row) after it`)
  const stmt = rest.slice(0, next + 1)
  const write = stmt
    .replace(/^ {4}const row = /, '')
    .replace(/(^|[^\w.$])db(?=\s*\.)/g, '$1tx')
    .split('\n')
    .map((l, i) => (i === 0 || !l.trim() ? l : '    ' + l))
    .join('\n')
  const body = []
  if (method === 'patch') body.push(`        const old = tx.select().from(${child}).where(eq(${child}.id, id)).get()`)
  body.push(`        const row = ${write}`)
  if (method === 'post') body.push(`        checkTotals(tx, row)`)
  if (method === 'patch') {
    body.push(`        // A changed row can move the totals of its old parent and of its new one.`)
    body.push(`        if (row && old) {`, `          checkTotals(tx, old)`, `          checkTotals(tx, row)`, `        }`)
  }
  if (method === 'delete') body.push(`        if (row) checkTotals(tx, row)`)
  body.push(`        return row`)
  const wrapped = [`    const row = db.transaction(`, `      (tx) => {`, ...body, `      },`, `      { behavior: 'immediate' },`, `    )`].join('\n')
  return h.slice(0, at + 1) + wrapped + rest.slice(next + 1)
}

function childApi(text, t, file) {
  const C = t.child
  const marker = `// crmrails:${C}-totals`
  if (!text.includes(marker) && text.includes('function checkTotals(')) throw byHand(file, `put the line ${marker} back at the end of checkTotals`)
  if (!text.includes(marker)) {
    for (const [method, path] of [
      ['post', '/'],
      ['patch', '/:id'],
      ['delete', '/:id'],
    ]) {
      const r = handlerRange(text, method, path)
      if (!r) {
        if (method === 'post') throw byHand(file, 'POST / is missing')
        continue
      }
      const h = text.slice(r[0], r[1])
      if (h.includes('checkTotals(')) continue
      text = text.slice(0, r[0]) + wrapWrite(h, method, C, file) + text.slice(r[1])
    }
    const routes = text.search(/\nexport const \w+ = new Hono/)
    if (routes < 0) throw byHand(file, 'no "export const …Routes = new Hono" line')
    const fn = [
      ``,
      `type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]`,
      ``,
      `/**`,
      ` * Bounds on totals that ${words(C)} change (crmrails add total). Called inside the transaction of every write to ${words(C)},`,
      ` * after the write: a throw undoes it. The transaction takes the write lock first ('immediate'), so two requests at once`,
      ` * cannot both pass the check.`,
      ` */`,
      `function checkTotals(tx: Tx, row: typeof ${C}.$inferSelect) {`,
      `  ${marker}`,
      `}`,
      ``,
    ].join('\n')
    text = text.slice(0, routes) + fn + text.slice(routes)
  }
  const L = t.link.key
  const v = `${t.expr}Now`
  const lines = [`const ${v} = tx.select({ value: ${t.expr} }).from(${t.table}).where(eq(${t.table}.id, row.${L})).get()?.value ?? 0`]
  if (t.min !== null) lines.push(`if (${v} < ${t.min}) throw new HTTPException(409, { message: ${lit(t.messages.min)} })`)
  if (t.max !== null) lines.push(`if (${v} > ${t.max}) throw new HTTPException(409, { message: ${lit(t.messages.max)} })`)
  const block = t.link.required ? lines : [`if (row.${L} != null) {`, ...lines.map((l) => '  ' + l), `}`]
  const at = text.indexOf(marker)
  const lineStart = text.lastIndexOf('\n', at) + 1
  text = text.slice(0, lineStart) + block.map((l) => '  ' + l).join('\n') + '\n' + text.slice(lineStart)
  text = ensureImport(text, ['eq'], 'drizzle-orm')
  text = ensureImport(text, [t.table], '../db/schema')
  text = ensureImport(text, [t.expr], '../db/totals')
  if (!/import\s*\{[^}]*\bHTTPException\b/.test(text)) text = ensureImport(text, ['HTTPException'], 'hono/http-exception')
  return text
}

// ---------------------------------------------------------------------------- pages

function listPage(text, t) {
  const fn = text.indexOf(`export function ${pascal(t.table)}() {`)
  const at = fn < 0 ? -1 : text.indexOf('columns={[', fn)
  const end = fn < 0 ? -1 : text.indexOf('\nexport function', fn + 1)
  if (at < 0 || (end > 0 && at > end)) return null
  const open = at + 'columns={'.length
  const close = matchClose(text, open)
  if (close < 0) return null
  text = appendItem(text, open, close, `{ key: '${t.name}', title: ${tr(t.label)}, render: (r) => ${t.cell('r')} },`)
  return t.money ? ensureImport(text, ['money'], '../kit') : text
}

function cardPage(text, t) {
  const anchor = text.match(/\n( *)\{ label: t\('Added'\), value: date\(r\.createdAt\) \},/)
  if (!anchor) return null
  text = text.replace(anchor[0], `\n${anchor[1]}{ label: ${tr(t.label)}, value: ${t.cell('r')} },${anchor[0]}`)
  return t.money ? ensureImport(text, ['money'], '../kit') : text
}

// ---------------------------------------------------------------------------- the test

function testFile(t, ctx) {
  const { C, childEnt, parentOwner, childOwner, positiveOnly } = ctx
  const pv = `${t.singular}Row`
  const count = t.fn === 'count'
  const otherWhere = () => {
    const w = t.where
    if (w.type === 'enum' || w.type === 'status') {
      const other = w.values.find((x) => x !== w.value)
      return other === undefined ? null : lit(other)
    }
    if (w.type === 'bool') return String(!w.value)
    if (w.type === 'int') return String(w.value + 1)
    return lit(`${w.value} other`)
  }
  /** Columns of one child row: link, owner, amount, kind, the --where field. */
  const cols = (row) => {
    const c = [`${t.link.key}: ${pv}.id`, `${childOwner}: a.user.id`]
    if (!count) c.push(`${t.fieldKey}: ${row.value}`)
    if (t.sign) c.push(`${t.sign.key}: ${lit(row.sign === 'minus' ? t.sign.minus[0] : t.sign.plus[0])}`)
    if (t.where) c.push(`${t.where.key}: ${row.matches === false ? otherWhere() : t.where.code}`)
    return c.join(', ')
  }
  const seedRow = (row, name = null) => `  ${name ? `const ${name} = ` : ''}seed(${C}, { ${cols(row)} })`
  const value = (rows) => rows.reduce((s, r) => s + (r.matches === false ? 0 : (r.sign === 'minus' ? -1 : 1) * (count ? 1 : r.value)), 0)
  const get = (id) => `(await a.request('GET', \`/${t.table}/\${${id}.id}\`)).body.${t.name}`
  const head = (title) => [``, `test(${lit(title)}, async () => {`, `  const a = as('manager')`, `  const ${pv} = seed(${t.table}, { ${parentOwner}: a.user.id })`]
  const T = []

  // 1. The formula: own rows only, signs, the --where filter; the same number in the list and on the record.
  const rows = count ? [{ sign: 'plus' }, { sign: 'plus' }] : [{ sign: 'plus', value: 5 }, { sign: 'plus', value: 4 }]
  if (t.sign) rows.push({ sign: 'minus', value: 2 })
  if (t.where && otherWhere() !== null) rows.push({ sign: 'plus', value: 100, matches: false })
  const expected = value(rows)
  const how = [t.sign ? `${t.sign.plus[0]} adds, ${t.sign.minus[0]} subtracts` : null, t.where ? `only ${words(t.where.name)} ${t.where.value}` : null].filter(Boolean).join('; ')
  T.push(...head(`${words(t.name)} of ${an(words(t.singular))} adds up its own ${words(C)}${how ? ` (${how})` : ''}`))
  T.push(`  const other = seed(${t.table}, { ${parentOwner}: a.user.id })`)
  for (const r of rows) T.push(seedRow(r))
  T.push(`  expect(${get(pv)}).toBe(${expected})`)
  T.push(`  expect(${get('other')}).toBe(0)`)
  T.push(`  const list = (await a.request('GET', '/${t.table}')).body.rows`)
  T.push(`  expect(list.find((r: { id: number }) => r.id === ${pv}.id)?.${t.name}).toBe(${expected})`)
  T.push(`  expect(list.find((r: { id: number }) => r.id === other.id)?.${t.name}).toBe(0)`)
  T.push(`})`)

  // 2. Each bound: start exactly at it, then one write that would cross it is refused, and nothing changes.
  const notes = []
  const canPost = !t.where || t.where.type !== 'status' || t.where.value === t.where.initial
  const baseline = (b) => {
    if (b === 0) return []
    if (count) return Math.abs(b) > 200 || (b < 0 && !t.sign) ? null : Array.from({ length: Math.abs(b) }, () => ({ sign: b > 0 ? 'plus' : 'minus', value: 1 }))
    return [b > 0 || !t.sign ? { sign: 'plus', value: b } : { sign: 'minus', value: -b }]
  }
  const required = childEnt.fields.filter((f) => f.type === 'ref' && f.required && f.key !== t.link.key)
  const postBody = (row, n) => {
    const parts = new Map()
    for (const f of childEnt.fields) if ((f.required || f.unique) && f.type !== 'ref' && f.type !== 'status') parts.set(f.key, sampleOf(f, n))
    for (const f of required) parts.set(f.key, `${f.name}Row.id`)
    parts.set(t.link.key, `${pv}.id`)
    if (!count) parts.set(t.fieldKey, String(row.value))
    if (t.sign) parts.set(t.sign.key, lit(row.sign === 'minus' ? t.sign.minus[0] : t.sign.plus[0]))
    if (t.where && t.where.type !== 'status') parts.set(t.where.key, t.where.code)
    return `{ ${[...parts].map(([k, v]) => `${k}: ${v}`).join(', ')} }`
  }
  for (const side of ['min', 'max']) {
    const b = t[side]
    if (b === null) continue
    let action = null
    if (side === 'max' && canPost) action = { post: { sign: 'plus', value: 1 } }
    if (side === 'min' && canPost && t.sign) action = { post: { sign: 'minus', value: 1 } }
    else if (side === 'min' && canPost && !count && !positiveOnly) action = { post: { sign: 'plus', value: -1 } }
    else if (side === 'min' && !childEnt.ledger && b > 0) action = { remove: true }
    const base = baseline(b)
    if (!action || !base) {
      notes.push(`no test for --${side}: write one in app/test/${t.table}-${t.name}.test.ts`)
      continue
    }
    const msg = t.messages[side]
    T.push(...head(`${msg}: the write is refused with 409 and nothing is saved`))
    for (const f of required) T.push(`  const ${f.name}Row = seed(${f.ref}${ctx.ownerOf(f.ref)})`)
    base.forEach((r, i) => T.push(seedRow(r, action.remove && i === base.length - 1 ? 'last' : null)))
    T.push(`  expect(${get(pv)}).toBe(${b})`)
    if (action.post) {
      T.push(`  const before = (await a.request('GET', \`/${C}?${t.link.key}=\${${pv}.id}\`)).body.total`)
      T.push(`  const res = await a.request('POST', '/${C}', ${postBody(action.post, side === 'min' ? 901 : 902)})`)
    } else T.push(`  const res = await a.request('DELETE', \`/${C}/\${last.id}\`)`)
    T.push(`  expect(res.status).toBe(409)`)
    T.push(`  expect(res.body.error).toBe(${lit(msg)})`)
    T.push(`  expect(${get(pv)}).toBe(${b})`)
    if (action.post) T.push(`  expect((await a.request('GET', \`/${C}?${t.link.key}=\${${pv}.id}\`)).body.total).toBe(before)`)
    else T.push(`  expect((await a.request('GET', \`/${C}/\${last.id}\`)).status).toBe(200)`)
    T.push(`})`)
  }
  const code = T.join('\n')
  const tables = [...new Set([t.table, C, ...required.map((f) => f.ref)])].filter((n) => new RegExp(`seed\\(${n}\\b`).test(code))
  const H = [
    `// ${t.table}.${t.name}: tests written by \`crmrails add total\`. crmrails check runs them.`,
    `// The total is app/db/totals.ts ${t.expr}; ${t.min !== null || t.max !== null ? `its bound is checkTotals in app/api/${C}.ts` : 'it has no bound'}.`,
    `import { expect, test } from 'bun:test'`,
    `import { ${tables.join(', ')} } from '../db/schema'`,
    `import { as, seed } from './harness'`,
  ]
  return { text: H.join('\n') + '\n' + code + '\n', notes }
}

// ---------------------------------------------------------------------------- command

export async function addTotal(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const o = parseArgs(argv)
  const config = loadConfig(root)
  const ents = config.entities ?? {}
  const P = ents[o.table]
  const childEnt = ents[o.child]
  const notMade = (n) => new Error(`"${n}" was not made by crmrails add entity (crmrails.json has no such entity); add total edits only generated files. Write it by hand: crmrails help totals`)
  if (!P) throw notMade(o.table)
  if (!childEnt) throw notMade(o.child)
  if (o.table === o.child) throw new Error('a total counts the rows of another table (the children); pick the child table after sum: or count:')
  if (!NAME.test(o.name) || RESERVED.has(o.name)) throw new Error(`"${o.name}": pick another name for the total, in camelCase`)
  const fieldOf = (x, what) => {
    const f = childEnt.fields.find((f) => f.name === x || f.key === x)
    if (!f) throw new Error(`${what}: ${o.child} has no field "${x}" (fields: ${childEnt.fields.map((f) => f.name).join(', ') || 'none'})`)
    return f
  }

  // What is summed, and which link to the parent.
  const field = o.fn === 'sum' ? fieldOf(o.field, `sum:${o.child}.${o.field}`) : null
  if (field && field.type !== 'int' && field.type !== 'money') throw new Error(`sum:${o.child}.${o.field}: only int and money fields add up (this one is ${field.type})`)
  const links = []
  if (childEnt.parent === o.table) links.push({ key: `${P.singular}Id`, name: P.singular, required: true })
  for (const f of childEnt.fields.filter((f) => f.type === 'ref' && f.ref === o.table)) links.push({ key: f.key, name: f.name, required: f.required })
  let link
  if (o.by) {
    link = links.find((l) => l.name === o.by || l.key === o.by)
    if (!link) throw new Error(`--by ${o.by}: ${o.child} links to ${o.table} by ${links.map((l) => l.name).join(', ') || 'nothing'}`)
  } else if (links.length === 1) link = links[0]
  else if (!links.length) throw new Error(`${o.child} has no link to ${o.table}; make it with --parent ${o.table} or a ${P.singular}:ref:${o.table} field`)
  else throw new Error(`${o.child} links to ${o.table} ${links.length} times (${links.map((l) => l.name).join(', ')}); pick one with --by <field>`)

  // Signs: --sign, or the ledger's --kind.
  let sign = null
  if (o.sign) {
    const [name, values] = o.sign.split(/:(.*)/s)
    const f = fieldOf(name, `--sign ${o.sign}`)
    if (f.type !== 'enum' && f.type !== 'status') throw new Error(`--sign ${name}: the field must be enum or status (it is ${f.type})`)
    sign = { key: f.key, ...parseKinds(values ?? f.values.join(','), `--sign ${name}${values ? ':' : ''}`, f.values) }
  } else if (childEnt.kind) sign = { key: childEnt.kind.key, plus: childEnt.kind.plus, minus: childEnt.kind.minus }

  // --where field=value
  let where = null
  if (o.where) {
    const m = o.where.match(/^([a-zA-Z][a-zA-Z0-9]*)\s*=\s*([\s\S]+)$/)
    if (!m) throw new Error(`--where ${o.where}: write field=value, e.g. --where stage=won`)
    const f = fieldOf(m[1], `--where ${o.where}`)
    const raw = m[2].trim()
    let value
    if (f.type === 'enum' || f.type === 'status') {
      if (!f.values.includes(raw)) throw new Error(`--where ${o.where}: "${raw}" is not one of ${f.values.join(', ')}`)
      value = raw
    } else if (f.type === 'bool') {
      if (!/^(true|false)$/.test(raw)) throw new Error(`--where ${o.where}: write true or false`)
      value = raw === 'true'
    } else if (f.type === 'int') {
      if (!/^-?\d+$/.test(raw)) throw new Error(`--where ${o.where}: a whole number`)
      value = Number(raw)
    } else if (f.type === 'text' || f.type === 'email') value = raw
    else throw new Error(`--where ${m[1]}: a ${f.type} field cannot be a filter here; use enum, status, bool, int or text`)
    where = { key: f.key, name: f.name, type: f.type, value, values: f.values, initial: f.type === 'status' ? f.values[0] : null, code: typeof value === 'string' ? lit(value) : String(value) }
  }

  const apiPath = (n) => join(root, 'app', 'api', `${n}.ts`)
  const childText = existsSync(apiPath(o.child)) ? readFileSync(apiPath(o.child), 'utf8') : ''
  const positiveOnly = !!field && new RegExp(`\\b${field.key}: z\\.number\\(\\)[^\\n]*\\.positive\\(\\)`).test(childText)
  if (o.min !== null && !sign) {
    if (o.fn === 'count' && o.min <= 0) throw new Error(`a count is never below ${o.min}; drop --min`)
    if (childEnt.ledger && (o.fn === 'count' || positiveOnly)) {
      throw new Error(`${o.child} is a ledger of ${o.fn === 'count' ? 'rows' : `positive ${o.field}`}: this total only grows, so --min ${o.min} would only refuse small entries. For stock and balances make the ledger with --kind in,out (or pass --sign <enum field>)`)
    }
  }

  // Names must not clash with what the parent rows already carry.
  const parentTable = findTable(root, o.table)
  if (!parentTable) throw new Error(`no table ${o.table} in app/db`)
  // Columns, the names of linked records the list joins in (contactName), totals added before.
  const taken = new Set([
    ...P.fields.flatMap((f) => [f.name, f.key, ...(f.type === 'ref' ? [`${f.name}Name`] : [])]),
    ...(P.parent ? [`${ents[P.parent]?.singular ?? singularOf(P.parent)}Name`] : []),
    ...Object.values(config.totals ?? {}).filter((x) => x.table === o.table).map((x) => x.name),
  ])
  if (taken.has(o.name) || new RegExp(`\\n\\s+${o.name}\\s*:`).test(parentTable.text)) throw new Error(`${o.table} already has "${o.name}"; pick another name for the total`)

  const label = o.label?.trim() ?? pascal(words(o.name))
  const money = field?.type === 'money'
  const shown = (b) => (money ? (b / 100).toFixed(2) : String(b))
  const t = {
    table: o.table,
    name: o.name,
    singular: P.singular,
    child: o.child,
    fn: o.fn,
    fieldKey: field?.key ?? null,
    fieldName: field?.name ?? null,
    link,
    sign,
    where,
    min: o.min,
    max: o.max,
    label,
    money,
    expr: `${P.singular}${pascal(o.name)}`,
    messages: { min: `${words(o.name)} cannot go below ${shown(o.min ?? 0)}`, max: `${words(o.name)} cannot go above ${shown(o.max ?? 0)}` },
    cell: (r) => (money ? `money(${r}.${o.name})` : `${r}.${o.name}`),
  }
  const bounded = t.min !== null || t.max !== null

  // Plan every edit first; nothing is written if one of them cannot be made.
  const rel = {
    totals: 'app/db/totals.ts',
    parentApi: `app/api/${o.table}.ts`,
    childApi: `app/api/${o.child}.ts`,
    list: `app/ui/pages/${pascal(o.table)}.tsx`,
    card: `app/ui/pages/${pascal(P.singular)}Card.tsx`,
    test: `app/test/${o.table}-${o.name}.test.ts`,
  }
  const read = (r) => (existsSync(join(root, r)) ? readFileSync(join(root, r), 'utf8') : null)
  const files = {}
  files[rel.totals] = totalsFile(read(rel.totals), t)
  const pApi = read(rel.parentApi)
  if (!pApi) throw new Error(`${rel.parentApi} is missing`)
  files[rel.parentApi] = parentApi(pApi, t, rel.parentApi)
  if (bounded) {
    if (!childText) throw new Error(`${rel.childApi} is missing`)
    files[rel.childApi] = childApi(childText, t, rel.childApi)
  }
  const notes = []
  const listText = read(rel.list)
  const list = listText && listPage(listText, t)
  if (list) files[rel.list] = list
  else notes.push(`not shown in the list (${rel.list} has no table): add { key: '${o.name}', title: ${tr(label)}, render: (r) => ${t.cell('r')} } where you want it`)
  const cardText = read(rel.card)
  const card = cardText && cardPage(cardText, t)
  if (card) files[rel.card] = card
  else notes.push(`not shown on the record page: add { label: ${tr(label)}, value: ${t.cell('r')} } to its DetailList in ${rel.card}`)
  if (existsSync(join(root, rel.test))) throw new Error(`${rel.test} already exists`)
  const ownerOf = (table) => {
    const e = ents[table]
    const owned = e ? !e.shared : /\bownerId\s*:/.test(findTable(root, table)?.text ?? '')
    return owned ? ', { ownerId: a.user.id }' : ''
  }
  const test = testFile(t, {
    C: o.child,
    childEnt,
    parentOwner: P.shared ? 'createdBy' : 'ownerId',
    childOwner: childEnt.shared ? 'createdBy' : 'ownerId',
    positiveOnly,
    ownerOf,
  })
  files[rel.test] = test.text
  notes.push(...test.notes)

  const snap = snapshot ? takeSnapshot(root, `before add total ${o.table}.${o.name}`) : null
  for (const [r, text] of Object.entries(files)) writeFileSync(join(root, r), text)

  // A Russian app: the label and the 409 messages get dictionary entries.
  const todo = []
  if (config.lang === 'ru') {
    const have = localeKeys(root)
    const cyr = /[А-Яа-яЁё]/.test(label)
    const entries = []
    if (!cyr) entries.push([label, null])
    if (t.min !== null) entries.push([t.messages.min, cyr ? `${label} не может быть меньше ${shown(t.min)}` : null])
    if (t.max !== null) entries.push([t.messages.max, cyr ? `${label} не может быть больше ${shown(t.max)}` : null])
    for (const [en, ru] of entries) {
      if (have.has(en)) continue
      insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: ru ? `${lit(en)}: ${lit(ru)},` : `${lit(en)}: ${lit(en)}, // TODO translate` })
      if (!ru) todo.push(en)
    }
  }

  const fresh = loadConfig(root)
  fresh.totals = {
    ...fresh.totals,
    [`${o.table}.${o.name}`]: {
      table: o.table,
      name: o.name,
      child: o.child,
      fn: o.fn,
      ...(field ? { field: field.key } : {}),
      link: link.key,
      ...(sign ? { sign } : {}),
      ...(where ? { where: { key: where.key, value: where.value } } : {}),
      ...(t.min !== null ? { min: t.min } : {}),
      ...(t.max !== null ? { max: t.max } : {}),
      ...(bounded ? { messages: Object.fromEntries(['min', 'max'].filter((k) => t[k] !== null).map((k) => [k, t.messages[k]])) } : {}),
      expr: t.expr,
    },
  }
  saveConfig(root, fresh)

  const what = o.fn === 'count' ? `count of ${o.child}` : `sum of ${o.child}.${field.key}`
  const signed = sign ? ` (${sign.plus.join(', ')} add${sign.plus.length > 1 ? '' : 's'}, ${sign.minus.join(', ')} subtract${sign.minus.length > 1 ? '' : 's'})` : ''
  const only = where ? ` where ${where.key} = ${where.value}` : ''
  const bounds = [t.min !== null ? `never below ${t.min}` : null, t.max !== null ? `never above ${t.max}` : null].filter(Boolean).join(', ')
  const out = [`added total ${o.table}.${o.name} = ${what}${signed}${only}${bounds ? `; ${bounds}` : ''}${money ? ' (cents)' : ''}`]
  out.push(`  api    GET /api/${o.table} and /api/${o.table}/:id carry "${o.name}" (int${money ? ' cents' : ''}); SQL: ${t.expr} in app/db/totals.ts`)
  if (bounded) {
    const writes = childEnt.ledger ? 'POST' : 'POST, PATCH, DELETE'
    out.push(`  rule   ${writes} /api/${o.child} that leaves it outside answers 409 "${[t.min !== null ? t.messages.min : null, t.max !== null ? t.messages.max : null].filter(Boolean).join('" / "')}"; checkTotals in ${rel.childApi}, one transaction`)
  }
  out.push(`  pages  ${[list ? `/#/${o.table} (column)` : null, card ? `/#/${o.table}/:id` : null].filter(Boolean).join(', ') || 'none'}`)
  out.push(`  files  ${Object.keys(files).join(' ')}`)
  for (const n of notes) out.push(`  note   ${n}`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(`translate in app/locales/ru.ts (// TODO translate): ${todo.map((x) => `'${x}'`).join(', ')}`)
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}
