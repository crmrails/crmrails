// crmrails add view <plural> <name> --where '<field><op><value>' ... [--title Text]
// A saved, named list of an entity: "overdue follow-ups" (followUp<today, status=open), "expiring in 30 days"
// (expiresOn>=today, expiresOn<today+30d), "behind" (a total below a number). Writes GET /api/<plural>/views/<name> into
// the entity's API (the list's own handler with its owner filter, filters and pages, narrowed by the view), a page
// /#/<plural>/views/<name> linked from the list page, and a test. Dates relative to today come from app/api/_dates.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { ensureTemplateFiles } from '../lib/upgrade.mjs'
import { childLines, totalIsMoney, totalRef } from '../lib/totalrows.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { an, cellOf, labelOf, lit, localeKeys, tr, used } from './entity.mjs'
import { ensureImport, handlerRange } from './total.mjs'

const USAGE = `usage: crmrails add view <plural> <name> --where '<field><op><value>' [--where ...] [--title Text]
  ops: = != < <= > >=; every --where must hold
  dates: today, now, week (this Monday), month, year (their first day), with a shift: today+7d, today-30d, month+1mo;
         or 2026-05-01. A date is a whole day: followUp<today = before today, dueOn<=today+7d = up to that day
  enum, status: stage=open, stage=open,review, stage!=closed; bool: paid=false; int, money (in units): amount>1000
  text: city=Paris; any optional field: returnedOn=none (empty), returnedOn!=none; a total of the table: hours<10
  examples: crmrails add view leads overdue --where 'followUp<today' --where status=open
            crmrails add view certificates expiring --where 'expiresOn>=today' --where 'expiresOn<=today+30d' --title 'Expiring in 30 days'`

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
const NAME = /^[a-z][a-zA-Z0-9]*$/
const WORD = /^(?:(today|week|month|year)(?:([+-]\d{1,4})(d|w|mo|y))?|now|(\d{4}-\d{2}-\d{2}))$/
const OPS = ['!=', '<=', '>=', '=', '<', '>']

function parseArgs(argv) {
  const o = { args: [], where: [], title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=([\s\S]*))?$/)
    if (!m) {
      o.args.push(a)
      continue
    }
    if (!['where', 'title'].includes(m[1])) throw new Error(`unknown option ${a}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '') throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    if (m[1] === 'where') o.where.push(v)
    else o.title = v
  }
  if (o.args.length !== 2 || !o.where.length) throw new Error(USAGE)
  return o
}

/** One --where: the SQL in code, what the test seeds to meet it and to miss it, and how it reads. */
function condition(text, ctx) {
  const { T, e, totals, config } = ctx
  const m = text.match(/^\s*([a-zA-Z][a-zA-Z0-9]*)\s*(!=|<=|>=|=|<|>)\s*([\s\S]+?)\s*$/)
  if (!m) throw new Error(`--where ${text}: write <field><op><value>, e.g. 'followUp<today' or status=open (ops: ${OPS.join(' ')})`)
  const [, name, op, raw] = m
  const total = totals.find((x) => x.name === name)
  const f = total ? null : e.fields.find((x) => x.name === name || x.key === name)
  if (!f && !total) throw new Error(`--where ${text}: ${T} has no field or total "${name}" (fields: ${e.fields.map((x) => x.name).join(', ')}${totals.length ? `; totals: ${totals.map((x) => x.name).join(', ')}` : ''})`)
  const reads = `${name} ${op} ${raw}`
  const col = f ? `${T}.${f.key}` : null
  const onlyEq = (what) => {
    if (op !== '=' && op !== '!=') throw new Error(`--where ${text}: ${what} takes = or != only`)
  }
  // Empty: returnedOn=none.
  if (raw === 'none' && f) {
    onlyEq('none')
    if (f.required) throw new Error(`--where ${text}: ${f.name} is required, so it is never empty`)
    const filled = f.type === 'date' || f.type === 'datetime' ? 'new Date()' : f.type === 'bool' ? 'true' : ['int', 'money'].includes(f.type) ? '1' : f.type === 'ref' ? null : (f.type === 'enum' || f.type === 'status') ? lit(f.values[0]) : lit('set')
    if (filled === null) ctx.seeds.add(f.ref)
    const some = filled ?? (f.ref === 'users' ? 'a.user.id' : `seed(${f.ref}).id`)
    return { code: `${op === '=' ? 'isNull' : 'isNotNull'}(${col})`, key: f.key, group: f.key, kind: 'other', hit: op === '=' ? 'null' : some, miss: op === '=' ? some : 'null', reads }
  }
  if (total) {
    if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) throw new Error(`--where ${text}: ${name} is a total; compare it with a number${totalIsMoney(config, total) ? ' (money in units: 10.50)' : ''}`)
    const money = totalIsMoney(config, total)
    if (!money && raw.includes('.')) throw new Error(`--where ${text}: ${name} counts whole numbers`)
    const n = money ? Math.round(Number(raw) * 100) : Number(raw)
    const [hit, miss] = numberCases(op, n)
    const fn = { '=': 'eq', '!=': 'ne', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[op]
    return { code: `${fn}(${totalRef(total)}, ${n})`, total, group: `total:${total.name}`, kind: 'number', hit, miss, pred: numberPred(op, n), reads, expr: total.expr }
  }
  if (f.type === 'date' || f.type === 'datetime') {
    if (!WORD.test(raw)) throw new Error(`--where ${text}: a date is today, now, week, month, year (with a shift like today+7d, today-30d, month+1mo) or 2026-05-01`)
    if (raw === 'now' && (op === '=' || op === '!=')) throw new Error(`--where ${text}: now is a moment; compare it with < or >`)
    const local = f.type === 'datetime' ? ', true' : ''
    const fn = { '<': 'before', '<=': 'onOrBefore', '>': 'after', '>=': 'onOrAfter', '=': 'onDay', '!=': 'onDay' }[op]
    const code = `${op === '!=' ? 'not(' : ''}${fn}(${col}, ${lit(raw)}${local})${op === '!=' ? ')' : ''}`
    // A day before, the day itself, a day after (startOf of a moment in APP_TZ for a datetime).
    const at = (days) => `at(${lit(raw)}, ${days}${local})`
    const cases = { '<': [-1, 1], '<=': [-1, 1], '>': [1, -1], '>=': [1, -1], '=': [0, 1], '!=': [1, 0] }[op]
    ctx.dates = true
    const start = `startOf(${lit(raw)}${local}).getTime()`
    const end = `endOf(${lit(raw)}${local}).getTime()`
    const pred = (v) => ({ '<': `${v}.getTime() < ${start}`, '<=': `${v}.getTime() < ${end}`, '>': `${v}.getTime() >= ${end}`, '>=': `${v}.getTime() >= ${start}`, '=': `${v}.getTime() >= ${start} && ${v}.getTime() < ${end}`, '!=': `!(${v}.getTime() >= ${start} && ${v}.getTime() < ${end})` })[op]
    return { code, key: f.key, group: f.key, kind: 'date', hit: at(cases[0]), miss: at(cases[1]), pred, reads, dates: [fn, ...(op === '!=' ? ['not'] : [])] }
  }
  if (f.type === 'enum' || f.type === 'status') {
    onlyEq(`${f.name} (${f.type})`)
    const values = raw.split(',').map((v) => v.trim()).filter(Boolean)
    for (const v of values) if (!f.values.includes(v)) throw new Error(`--where ${text}: "${v}" is not one of ${f.values.join(', ')}`)
    const other = f.values.find((v) => !values.includes(v))
    const code = values.length === 1 ? `${op === '=' ? 'eq' : 'ne'}(${col}, ${lit(values[0])})` : `${op === '=' ? 'inArray' : 'notInArray'}(${col}, [${values.map(lit).join(', ')}])`
    const [hit, miss] = op === '=' ? [values[0], other] : [other, values[0]]
    if (hit === undefined) throw new Error(`--where ${text}: no value of ${f.name} is left; drop this --where`)
    return { code, key: f.key, group: f.key, kind: 'other', hit: lit(hit), miss: miss === undefined ? null : lit(miss), reads }
  }
  if (f.type === 'bool') {
    onlyEq(`${f.name} (yes/no)`)
    if (raw !== 'true' && raw !== 'false') throw new Error(`--where ${text}: write true or false`)
    const v = (raw === 'true') === (op === '=')
    return { code: `eq(${col}, ${v})`, key: f.key, group: f.key, kind: 'other', hit: String(v), miss: String(!v), reads }
  }
  if (f.type === 'int' || f.type === 'money') {
    if (!/^-?\d+(\.\d{1,2})?$/.test(raw) || (f.type === 'int' && raw.includes('.'))) throw new Error(`--where ${text}: a number${f.type === 'money' ? ' (money in units: 10.50)' : ''}`)
    const n = f.type === 'money' ? Math.round(Number(raw) * 100) : Number(raw)
    const fn = { '=': 'eq', '!=': 'ne', '<': 'lt', '<=': 'lte', '>': 'gt', '>=': 'gte' }[op]
    const [hit, miss] = numberCases(op, n)
    return { code: `${fn}(${col}, ${n})`, key: f.key, group: f.key, kind: 'number', hit: String(hit), miss: String(miss), pred: numberPred(op, n), reads }
  }
  if (f.type === 'text' || f.type === 'email') {
    onlyEq(`${f.name} (text)`)
    return { code: `${op === '=' ? 'eq' : 'ne'}(${col}, ${lit(raw)})`, key: f.key, group: f.key, kind: 'other', hit: lit(op === '=' ? raw : `${raw} (other)`), miss: lit(op === '=' ? `${raw} (other)` : raw), reads }
  }
  throw new Error(`--where ${text}: ${an(f.type)} field takes only =none / !=none here`)
}

/** `op n` as a test of v in TypeScript. */
const numberPred = (op, n) => (v) => `${v} ${{ '=': '===', '!=': '!==' }[op] ?? op} ${n}`

/** A number that meets `op n` and one that does not. */
function numberCases(op, n) {
  return { '=': [n, n + 1], '!=': [n + 1, n], '<': [n - 1, n], '<=': [n, n + 1], '>': [n + 1, n], '>=': [n, n - 1] }[op]
}

/** The page of the view: the rows of GET /api/<plural>/views/<name>, the columns of the list. */
function viewPage(ctx) {
  const { T, e, name, Page, title, listTitle, totals, config, apiText } = ctx
  const cols = []
  const label = e.fields.find((f) => f.key === e.label)
  const labelCell = label ? `r.${label.key} || '#' + r.id` : "'#' + r.id"
  cols.push(`{ key: 'name', title: ${label ? tr(labelOf(label)) : tr(pascal(words(e.singular)))}, render: (r) => <a href={link('/${T}/:id', { id: r.id })}>{${labelCell}}</a> }`)
  for (const f of e.fields) {
    if (f === label || f.type === 'file') continue
    let field = f
    if (f.type === 'ref') {
      const named = apiText.includes(`${f.name}Name: `)
      field = { ...f, link: { key: f.key, label: named ? 'name' : null, alias: `${f.name}Name`, hasCard: f.ref !== 'users' && !!config.entities?.[f.ref], url: f.ref } }
    }
    cols.push(`{ key: '${f.key}', title: ${tr(labelOf(f))}, render: (r) => ${cellOf(field, 'r', { url: T })} }`)
  }
  for (const x of totals) cols.push(`{ key: '${x.name}', title: ${tr(x.label ?? pascal(words(x.name)))}, render: (r) => ${totalIsMoney(config, x) ? `money(r.${x.name})` : `r.${x.name}`} }`)
  const L = []
  L.push(`const PAGE = 50`)
  L.push('')
  L.push(`export function ${Page}() {`)
  L.push(`  const [offset, setOffset] = useState(0)`)
  L.push(`  const rows = useQuery(() => call(client.api.${T}.views.${name}.$get({ query: { limit: String(PAGE), offset: String(offset) } })), [offset])`)
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  L.push(`      <PageHeader`)
  L.push(`        title={${listTitle} + ' · ' + ${tr(title)}}`)
  L.push(`        count={rows.data?.total}`)
  L.push(`        actions={`)
  L.push(`          <a className="cr-btn" href={link('/${T}')}>`)
  L.push(`            <Icon name="list" />`)
  L.push(`            {t('List')}`)
  L.push(`          </a>`)
  L.push(`        }`)
  L.push(`      />`)
  L.push(`      <ErrorText error={rows.error} />`)
  L.push(`      <Table`)
  L.push(`        rows={rows.data?.rows}`)
  L.push(`        columns={[`)
  for (const c of cols) L.push(`          ${c},`)
  L.push(`        ]}`)
  L.push(`      />`)
  L.push(`      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  const code = L.join('\n')
  const H = []
  H.push(`// ${pascal(words(T))}: ${title} (${ctx.conds.map((c) => c.reads).join(', ')}). Generated by \`crmrails add view\`;`)
  H.push(`// the rows come from GET /api/${T}/views/${name} (app/api/${T}.ts), owner filter included.`)
  H.push(`import { useState } from 'react'`)
  H.push(`import { client, call } from '../api'`)
  H.push(`import { ${used(code, ['Badge', 'Card', 'ErrorText', 'FileLink', 'Icon', 'PageHeader', 'Pager', 'Table', 'date', 'dateTime', 'link', 'money', 'stageTone', 'useQuery'])} } from '../kit'`.replace(/,(?=\S)/g, ', '))
  H.push(`import { t } from '../../i18n'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

/** The test: a row that meets every condition is in the view; one that misses any one, or is another manager's, is not. */
function viewTest(ctx) {
  const { T, e, name, conds, config } = ctx
  const owned = !e.shared
  const ownKey = owned ? 'ownerId' : 'createdBy'
  const notes = []
  // Conditions on one field (or one total) are met together: a date between two days, a total in a range.
  const groups = new Map()
  for (const c of conds) groups.set(c.group, [...(groups.get(c.group) ?? []), c])
  const totalGroups = [...groups.values()].filter((g) => g[0].total)
  // A total the test cannot set (a calc: total, a period from a date of the row) leaves the rows out of the test.
  const settable = totalGroups.every((g) => g.every((c) => [c.hit, c.miss].every((v) => v === null || childLines(config, c.total, 'row', Number(v), 'who'))))
  const L = []
  const B = []
  const totalParams = totalGroups.map((g, i) => ({ g, param: `t${i}` }))
  L.push(`/** A ${words(e.singular)} of \`who\` with these columns${totalParams.length ? `; ${totalParams.map(({ g, param }) => `${param}: ${g[0].total.name}`).join(', ')}, made of child rows` : ''}. */`)
  L.push(`function row(who: ReturnType<typeof as>, values: Partial<typeof ${T}.$inferInsert>${totalParams.map(({ param }) => `, ${param}: number`).join('')}) {`)
  L.push(`  const row = seed(${T}, { ${ownKey}: who.user.id${config.tenants ? ', orgId: who.user.orgId' : ''}, ...values })`)
  for (const { g, param } of totalParams) {
    const x = g[0].total
    const child = config.entities[x.child]
    const cols = [`${x.link}: row.id`, `${child.shared ? 'createdBy' : 'ownerId'}: who.user.id`, ...(config.tenants ? ['orgId: who.user.orgId'] : [])]
    if (x.where) cols.push(`${x.where.key}: ${typeof x.where.value === 'string' ? lit(x.where.value) : String(x.where.value)}`)
    if (x.period) cols.push(`${x.date}: new Date()`)
    const sign = x.sign ? `, ${x.sign.key}: ${param} < 0 ? ${lit(x.sign.minus[0])} : ${lit(x.sign.plus[0])}` : ''
    ctx.seeds.add(x.child)
    if (x.fn === 'count') L.push(`  for (let n = 0; n < Math.abs(${param}); n++) seed(${x.child}, { ${cols.join(', ')}${sign} })`)
    else L.push(`  if (${param} !== 0) seed(${x.child}, { ${cols.join(', ')}, ${x.field}: ${x.sign ? `Math.abs(${param})` : param}${sign} })`)
  }
  L.push(`  return row`)
  L.push(`}`)
  L.push('')
  // Per group: the value that meets all its conditions, and per condition one that misses only that one.
  const hitOf = new Map()
  const missOf = new Map()
  let gi = 0
  for (const [key, g] of groups) {
    if (g.length === 1 || g[0].kind === 'other') {
      hitOf.set(key, g[0].hit)
      missOf.set(g[0], g[0].miss)
      continue
    }
    const v = `v${gi++}`
    const values = [...new Set(g.flatMap((c) => [c.hit, c.miss]).filter((x) => x !== null))]
    const all = (but) => g.map((c) => (c === but ? `!(${c.pred('v')})` : `(${c.pred('v')})`)).join(' && ')
    B.push(`  // ${g.map((c) => c.reads).join(' and ')}: a value that meets ${g.length > 2 ? 'all' : 'both'}, and for each one a value that misses only it.`)
    B.push(`  const ${v} = [${values.join(', ')}]`)
    B.push(`  const ${v}Hit = ${v}.find((v) => ${all(null)})!`)
    hitOf.set(key, `${v}Hit`)
    g.forEach((c, i) => {
      B.push(`  const ${v}Miss${i} = ${v}.find((v) => ${all(c)})!`)
      missOf.set(c, `${v}Miss${i}`)
    })
  }
  const url = `/${T}/views/${name}`
  const call = (who, missing = null) => {
    const cols = [...groups].filter(([, g]) => !g[0].total).map(([key, g]) => `${g[0].key}: ${missing && g.includes(missing) ? missOf.get(missing) : hitOf.get(key)}`)
    const nums = totalParams.map(({ g }) => (missing && g.includes(missing) ? missOf.get(missing) : hitOf.get(g[0].group)))
    return `row(${who}, ${cols.length ? `{ ${cols.join(', ')} }` : '{}'}${nums.map((n) => `, ${n}`).join('')})`
  }
  L.push(`test(${lit(`view ${name}: ${conds.map((c) => c.reads).join(', ')}${owned ? '; own rows only' : ''}`)}, async () => {`)
  L.push(`  const a = as('manager')`)
  if (owned) L.push(`  const b = as('manager')`)
  if (settable) {
    L.push(...B)
    L.push(`  const hit = ${call('a')}`)
    L.push(`  const misses = [`)
    for (const c of conds) if (missOf.get(c) !== null) L.push(`    ${call('a', c)}, // ${c.reads} does not hold`)
    L.push(`  ]`)
    if (owned) L.push(`  const theirs = ${call('b')}`)
    L.push(`  const ids = (await a.request('GET', '${url}?limit=500')).body.rows.map((r: { id: number }) => r.id)`)
    L.push(`  expect(ids).toContain(hit.id)`)
    L.push(`  for (const m of misses) expect(ids).not.toContain(m.id)`)
    if (owned) L.push(`  expect(ids).not.toContain(theirs.id)`)
  } else {
    notes.push(`the test does not seed rows for ${conds.filter((c) => c.total).map((c) => c.reads).join(', ')} (a total the test cannot set); add rows that meet and miss it in app/test/${T}-view-${name}.test.ts`)
    if (owned) {
      L.push(`  const theirs = row(b, {}${totalParams.map(() => ', 0').join('')})`)
      L.push(`  const ids = (await a.request('GET', '${url}?limit=500')).body.rows.map((r: { id: number }) => r.id)`)
      L.push(`  expect(ids).not.toContain(theirs.id)`)
    } else L.push(`  expect((await a.request('GET', '${url}')).status).toBe(200)`)
  }
  L.push(`  expect((await anon().request('GET', '${url}')).status).toBe(401)`)
  L.push(`})`)
  const code = L.join('\n')
  const H = []
  H.push(`// View ${name} of ${T} (crmrails add view): a test written by the generator. crmrails check runs it.`)
  H.push(`import { expect, test } from 'bun:test'`)
  H.push(`import { ${[T, ...[...ctx.seeds].filter((x) => x !== T && x !== 'users' && new RegExp(`\\bseed\\(${x}\\b`).test(code))].join(', ')} } from '../db/schema'`)
  const dates = [...new Set([...(ctx.dates ? ['startOf'] : []), ...used(code, ['startOf', 'endOf'])])]
  if (dates.length) H.push(`import { ${dates.join(', ')} } from '../api/_dates'`)
  H.push(`import { ${used(code, ['anon', 'as', 'seed']).join(', ')} } from './harness'`)
  if (ctx.dates) {
    H.push('')
    H.push(`/** The first moment of the day a word names, moved by whole days (a datetime: in APP_TZ). */`)
    H.push(`const at = (word: string, days: number, local = false) => new Date(startOf(word, local).getTime() + days * 86_400_000)`)
  }
  return { text: H.join('\n') + '\n\n' + code + '\n', notes }
}

export async function addView(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const o = parseArgs(argv)
  const [T, name] = o.args
  const config = loadConfig(root)
  const e = config.entities?.[T]
  if (!e) throw new Error(`${T}: no entity of that name in crmrails.json; add it first with crmrails add entity ${T} ...`)
  if (!NAME.test(name)) throw new Error(`"${name}": a view name is camelCase letters and digits, e.g. overdue, expiringSoon, dueThisWeek`)
  if (e.views?.[name]) throw new Error(`${T} has a view named ${name} already; edit it in app/api/${T}.ts or pick another name`)
  const totals = Object.values(config.totals ?? {}).filter((x) => x.table === T)
  const ctx = { T, e, name, totals, config, seeds: new Set([T]), dates: false }
  ctx.conds = o.where.map((w) => condition(w, ctx))
  for (const c of ctx.conds) {
    const same = ctx.conds.filter((x) => x.group === c.group)
    if (same.length > 1 && same.some((x) => x.kind === 'other')) throw new Error(`--where ${same.map((x) => x.reads).join(' / ')}: one --where per ${c.key ?? c.group} (list values with a comma: stage=open,review)`)
  }
  const title = o.title?.trim() || pascal(words(name))
  const Page = `${pascal(T)}${pascal(name)}`
  const rel = { api: `app/api/${T}.ts`, page: `app/ui/pages/${Page}.tsx`, test: `app/test/${T}-view-${name}.test.ts`, list: `app/ui/pages/${pascal(T)}.tsx` }
  for (const r of [rel.page, rel.test]) if (existsSync(join(root, r))) throw new Error(`${r} exists already; pick another view name`)
  let api = existsSync(join(root, rel.api)) ? readFileSync(join(root, rel.api), 'utf8') : null
  if (!api) throw new Error(`${rel.api} is missing`)
  const range = handlerRange(api, 'get', '/')
  if (!range) throw new Error(`${rel.api} has no GET / route in the shape add entity wrote; write the view by hand: a route that adds the conditions to the list's where`)
  const list = api.slice(range[0], range[1])
  const whereLine = list.match(/\n(\s*)const where = ([^\n]+)\n/)
  if (!whereLine) throw new Error(`${rel.api}: GET / has no "const where = ..." line; write the view by hand: and(<the list's where>, <the view's conditions>)`)
  const fn = `${name}View`
  if (new RegExp(`\\b${fn}\\b`).test(api)) throw new Error(`${rel.api} has ${fn} already; pick another view name`)
  const routes = api.match(/\nexport const (\w+) = new Hono/)
  if (!routes) throw new Error(`${rel.api}: no "export const …Routes = new Hono" line`)
  const idRoute = handlerRange(api, 'get', '/:id')
  if (!idRoute) throw new Error(`${rel.api} has no GET /:id route; put the view route above it by hand`)

  // The conditions, a function so that "today" is taken on every call.
  const view = [
    `/** View "${name}" (crmrails add view): ${ctx.conds.map((c) => c.reads).join(', ')}. A function: today is taken on every call. */`,
    `const ${fn} = () => ${ctx.conds.length > 1 ? `and(${ctx.conds.map((c) => c.code).join(', ')})` : ctx.conds[0].code}`,
    '',
    '',
  ].join('\n')
  const route =
    `  // View "${name}": the list (owner filter, filters, pages) narrowed by ${fn}. Page /#/${T}/views/${name}.\n  ` +
    list.replace(`.get('/'`, `.get('/views/${name}'`).replace(whereLine[0], `\n${whereLine[1]}const where = and(${whereLine[2]}, ${fn}())\n`) +
    '\n'
  const routeAt = api.lastIndexOf('\n', idRoute[0]) + 1
  api = api.slice(0, routeAt) + route + api.slice(routeAt)
  api = api.replace(routes[0], `\n${view}${routes[0].slice(1)}`)
  const orm = ['and', 'eq', 'gt', 'gte', 'inArray', 'isNotNull', 'isNull', 'lt', 'lte', 'ne', 'not', 'notInArray'].filter((n) => ctx.conds.some((c) => c.code.startsWith(`${n}(`) || c.code.includes(` ${n}(`)) || n === 'and')
  api = ensureImport(api, orm, 'drizzle-orm')
  const dateFns = [...new Set(ctx.conds.flatMap((c) => (c.dates ?? []).filter((d) => d !== 'not')))]
  if (dateFns.length) api = ensureImport(api, dateFns, './_dates')
  if (ctx.conds.some((c) => c.dates?.includes('not'))) api = ensureImport(api, ['not'], 'drizzle-orm')
  const exprs = [...new Set(ctx.conds.filter((c) => c.expr).map((c) => c.expr))]
  if (exprs.length) api = ensureImport(api, exprs, '../db/totals')

  const listTitle = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8').match(new RegExp(`path: '/${T}', title: (t\\('(?:\\\\.|[^'])*'\\))`))?.[1] ?? tr(pascal(words(T)))
  ctx.title = title
  ctx.listTitle = listTitle
  ctx.Page = Page
  ctx.apiText = api
  const page = viewPage(ctx)
  const test = viewTest(ctx)

  const snap = snapshot ? takeSnapshot(root, `before add view ${T} ${name}`) : null
  if (dateFns.length || ctx.dates) ensureTemplateFiles(root, ['app/api/_report.ts', 'app/api/_dates.ts'])
  writeFileSync(join(root, rel.api), api)
  writeFileSync(join(root, rel.page), page)
  writeFileSync(join(root, rel.test), test.text)
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${Page} } from './pages/${Page}'` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${T}/views/${name}', title: ${listTitle} + ' · ' + ${tr(title)}, component: ${Page} },` })
  // A link to it from the list page, next to the export links.
  let linked = false
  const listText = existsSync(join(root, rel.list)) ? readFileSync(join(root, rel.list), 'utf8') : null
  // The export link of the list page as crmrails writes it now, or as earlier versions did.
  const anchor = [`            <a className="cr-btn" href={exportLink('/api/${T}/export'`, `            <a className="btn btn-ghost" href={exportLink('/api/${T}/export'`].find((a) => listText?.includes(a))
  if (anchor) {
    const at = listText.indexOf(anchor)
    const themed = anchor.includes('cr-btn')
    const block = [`            <a className="${themed ? 'cr-btn' : 'btn btn-ghost'}" href={link('/${T}/views/${name}')}>`, ...(themed ? [`              <Icon name="list-filter" />`] : []), `              {${tr(title)}}`, `            </a>`].join('\n') + '\n'
    writeFileSync(join(root, rel.list), ensureImport(listText.slice(0, at) + block + listText.slice(at), themed ? ['Icon', 'link'] : ['link'], '../kit'))
    linked = true
  }
  if (config.lang === 'ru') {
    const have = localeKeys(root)
    for (const text of [title, 'List']) {
      if (have.has(text) || /[А-Яа-яЁё]/.test(text)) continue
      insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: text === 'List' ? `'List': 'Список',` : `${lit(text)}: ${lit(text)}, // TODO translate` })
    }
  }
  const fresh = loadConfig(root)
  fresh.entities[T] = { ...fresh.entities[T], views: { ...(fresh.entities[T].views ?? {}), [name]: { where: o.where, title } } }
  saveConfig(root, fresh)

  const out = [`added view ${T}/${name} "${title}": ${ctx.conds.map((c) => c.reads).join(' and ')}`]
  out.push(`  api    GET /api/${T}/views/${name} takes the list's filters and pages and answers { rows, total }; owner filter kept; conditions: ${fn}() in ${rel.api}`)
  out.push(`  pages  /#/${T}/views/${name}${linked ? ` (a link on /#/${T})` : ''}`)
  out.push(`  files  ${rel.api} ${rel.page} ${rel.test}`)
  for (const n of test.notes) out.push(`  note   ${n}`)
  if (snap) out.push(`snapshot: ${snap}`)
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}
