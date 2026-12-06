// crmrails add report <name> --from <table> --group <field>[:day|week|month] (--sum <field> | --count) [--where f=v] [--chart bar|line] [--period <field>] [--title <label>]
// A report over rows of an entity made by `crmrails add entity`: GET /api/reports/<name>?from=&to= (the owner filter,
// shared rules and organizations as in the entity's list), a page with a period filter and a chart, and a test that
// checks the numbers per owner. The API file starts with `// crmrails:report`, so crmrails check adds rows as another
// manager and fails if the answer changes. What it made is recorded in crmrails.json ("reports").
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addHomeCard } from '../lib/home.mjs'
import { ensureKitParts, ensureTemplateFiles } from '../lib/upgrade.mjs'
import { addTexts, todoLine } from '../lib/i18n.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { addAllow } from '../lib/rights.mjs'
import { an, labelOf, lit, localeKeys, sample, singularOf, tr, used } from './entity.mjs'

const USAGE = `usage: crmrails add report <name> --from <table> --group <field>[:day|week|month] (--sum <field> | --count) [--where field=value] [--chart bar|line] [--period <field>] [--title <label>]
  --group stage            = one bar per value of an enum, status, bool, text, int or link field (a link shows the linked name)
  --group closedOn:month   = one point per day, week (from Monday) or month of a date or datetime field, or of createdAt
  --sum amount | --count   = the sum of an int or money field (money in cents), or how many rows
  --where stage=won        = only rows with that value (enum, status, bool, int or text field)
  --period <field>         = the date the page's from/to filter narrows by (default: the grouped date, else the first
                             date field, else createdAt)
  --chart bar|line         = default: line for periods, bar otherwise
  example: crmrails add report sales --from deals --group closedOn:month --sum amount --where stage=won`

const NAME = /^[a-z][a-zA-Z0-9]*$/
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
const UNITS = ['day', 'week', 'month']
const CREATED = { name: 'createdAt', key: 'createdAt', type: 'datetime', label: 'Added', required: true }

function parseArgs(argv) {
  const o = { name: null, from: null, group: null, sum: null, count: false, where: null, chart: null, period: null, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=([\s\S]*))?$/)
    if (!m) {
      if (o.name) throw new Error(`"${a}": one report name; options start with --\n${USAGE}`)
      o.name = a
      continue
    }
    if (m[1] === 'count') {
      o.count = true
      continue
    }
    if (!(m[1] in o) || m[1] === 'name') throw new Error(`unknown option ${a}\n${USAGE}`)
    let v = m[2] ?? argv[++i]
    // "--group closedOn by month" typed as three words.
    if (m[1] === 'group' && m[2] === undefined && argv[i + 1] === 'by' && argv[i + 2]) {
      v = `${v} by ${argv[i + 2]}`
      i += 2
    }
    if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  if (!o.name) throw new Error(USAGE)
  if (!NAME.test(o.name)) throw new Error(`"${o.name}": name the report in camelCase letters, e.g. sales, dealsByStage`)
  if (!o.from) throw new Error(`--from <table> is missing: the entity whose rows it counts\n${USAGE}`)
  if (!o.group) throw new Error(`--group is missing: a field (--group stage) or a date by day, week or month (--group closedOn:month)\n${USAGE}`)
  if (!!o.sum === o.count) throw new Error(`pick one: --sum <field> or --count\n${USAGE}`)
  if (o.chart !== null && !['bar', 'line'].includes(o.chart)) throw new Error('--chart is bar or line')
  if (o.title !== null && !o.title.trim()) throw new Error('--title needs a label, e.g. --title Продажи')
  return o
}

/** --where field=value, read against the entity's fields (as in add total). */
function readWhere(text, fieldOf) {
  const m = text.match(/^([a-zA-Z][a-zA-Z0-9]*)\s*=\s*([\s\S]+)$/)
  if (!m) throw new Error(`--where ${text}: write field=value, e.g. --where stage=won`)
  const f = fieldOf(m[1], `--where ${text}`)
  const raw = m[2].trim()
  let value
  if (f.type === 'enum' || f.type === 'status') {
    if (!f.values.includes(raw)) throw new Error(`--where ${text}: "${raw}" is not one of ${f.values.join(', ')}`)
    value = raw
  } else if (f.type === 'bool') {
    if (!/^(true|false)$/.test(raw)) throw new Error(`--where ${text}: write true or false`)
    value = raw === 'true'
  } else if (f.type === 'int') {
    if (!/^-?\d+$/.test(raw)) throw new Error(`--where ${text}: a whole number`)
    value = Number(raw)
  } else if (f.type === 'text' || f.type === 'email') value = raw
  else throw new Error(`--where ${m[1]}: ${an(f.type)} field cannot be a filter here; use an enum, status, bool, int or text field`)
  return { field: f, value, code: typeof value === 'string' ? lit(value) : String(value) }
}

// ---------------------------------------------------------------------------- the API

function apiFile(r) {
  const T = r.table
  const G = r.group
  const what = r.count ? `how many ${words(T)}` : `the sum of ${words(r.sum.name)} of ${words(T)}`
  const by = G.unit ? `${G.unit} of ${words(G.field.name)}` : words(G.field.name)
  const conds = []
  if (r.owned) conds.push(`visibleTo(user, ${T}.ownerId)`)
  else if (r.tenants) conds.push(`inOrg(user, ${T}.orgId)`)
  if (r.where) conds.push(`eq(${T}.${r.where.field.key}, ${r.where.code})`)
  if (G.unit && !G.field.required) conds.push(`isNotNull(${T}.${G.field.key})`)
  conds.push(`f.from ? gte(${T}.${r.period.key}, dayStart(f.from${r.period.local ? ', true' : ''})) : undefined`)
  conds.push(`f.to ? lte(${T}.${r.period.key}, dayEnd(f.to${r.period.local ? ', true' : ''})) : undefined`)
  const value = r.count ? 'count()' : `sql<number>\`coalesce(sum(\${${T}.${r.sum.key}}), 0)\`.mapWith(Number)`
  const L = []
  L.push(`/** ?from=2026-01-01&to=2026-03-31: days of ${words(r.period.name)}, both included; without them, all time. */`)
  L.push(`const period = z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() })`)
  L.push('')
  L.push(`export const ${r.routes} = new Hono<Env>()`)
  L.push(`  .use('*', requireUser)`)
  L.push(`  .get('/', query(period), async (c) => {`)
  L.push(`    const user = c.get('user')`)
  L.push(`    const f = c.req.valid('query')`)
  if (!r.count) {
    L.push(`    // A role that may not see ${r.sum.key} (hide in app/rights.ts) gets no sum of it either.`)
    L.push(`    if (hiddenFields(c.req.raw).includes('${r.sum.key}')) throw new HTTPException(403, { message: 'your role may not read this' })`)
  }
  const select = []
  if (G.unit) {
    L.push(`    const key = periodOf(${T}.${G.field.key}, '${G.unit}'${G.local ? ', true' : ''})`)
    select.push('key')
  } else select.push(`key: ${T}.${G.field.key}`)
  if (G.link?.label) select.push(`label: ${G.link.table}.${G.link.label}`)
  select.push(`value: ${value}`)
  L.push(`    const rows = (`)
  L.push(`      await db`)
  L.push(`      .select({ ${select.join(', ')} })`)
  L.push(`      .from(${T})`)
  if (G.link?.label) {
    const on = `eq(${G.link.table}.id, ${T}.${G.field.key})`
    L.push(`      .leftJoin(${G.link.table}, ${G.link.owned ? `and(${on}, visibleTo(user, ${G.link.table}.ownerId))` : r.tenants ? `and(${on}, inOrg(user, ${G.link.table}.orgId))` : on})`)
  }
  L.push(`      .where(`)
  L.push(`        and(`)
  for (const c of conds) L.push(`          ${c},`)
  L.push(`        ),`)
  L.push(`      )`)
  const groupBy = G.unit ? 'key' : G.link?.label ? `${T}.${G.field.key}, ${G.link.table}.${G.link.label}` : `${T}.${G.field.key}`
  L.push(`      .groupBy(${groupBy})`)
  L.push(G.unit ? `      .orderBy(key)` : `      .orderBy(desc(${value}))`)
  L.push(`    )`)
  const label = G.link?.label ? `r.label ?? ''` : `String(r.key ?? '')`
  L.push(`      .map((r): ReportRow => ({ key: String(r.key ?? ''), label: ${label}, value: r.value }))`)
  L.push(`    const total = rows.reduce((sum, r) => sum + r.value, 0)`)
  if (G.unit) {
    L.push(`    // Every ${G.unit} of the period, 0 where nothing was, so the line has no false jumps.`)
    L.push(`    return c.json({ rows: fillPeriods(rows, '${G.unit}', f.from, f.to), total })`)
  } else if (G.field.type === 'enum' || G.field.type === 'status') {
    L.push(`    // Every ${words(G.field.name)} in its own order, 0 where nothing was; rows without one at the end.`)
    L.push(`    const byKey = new Map(rows.map((r) => [r.key, r]))`)
    L.push(`    const ordered = ${G.field.constName}.map((v): ReportRow => byKey.get(v) ?? { key: v, label: v, value: 0 })`)
    L.push(`    return c.json({ rows: [...ordered, ...rows.filter((r) => r.key === '')], total })`)
  } else L.push(`    return c.json({ rows, total })`)
  L.push(`  })`)
  const code = L.join('\n')
  const H = []
  H.push(`// crmrails:report`)
  H.push(`// ${r.title}: generated by \`crmrails add report\`. ${pascal(what)} by ${by}${r.where ? `; only ${words(r.where.field.name)} = ${r.where.value}` : ''}.`)
  H.push(
    r.owned
      ? `// The owner filter comes first: a manager's numbers count only their own ${words(T)}, an admin's all${r.tenants ? ' of the organization' : ''}.`
      : `// ${pascal(words(T))} are shared: everyone signed in${r.tenants ? ' in the organization' : ''} gets the same numbers.`,
  )
  H.push(`// crmrails check adds rows as another manager${r.tenants ? ' and organization' : ''} and fails if this answer changes; app/test/${r.name}-report.test.ts checks the numbers.`)
  H.push(`import { Hono } from 'hono'`)
  if (!r.count) H.push(`import { HTTPException } from 'hono/http-exception'`)
  H.push(`import { z } from 'zod'`)
  const bare = code.replace(/^\s*\/\/.*$/gm, '')
  H.push(`import { ${['and', 'count', 'desc', 'eq', 'gte', 'isNotNull', 'lte', 'sql'].filter((n) => new RegExp(`(^|[^\\w.$])${n}(\\(|<)`).test(bare)).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${[...new Set([T, ...(G.link?.label ? [G.link.table] : []), ...(G.field.constName && !G.unit && (G.field.type === 'enum' || G.field.type === 'status') ? [G.field.constName] : [])])].join(', ')} } from '../db/schema'`)
  H.push(`import { requireUser, type Env } from './_guard'`)
  if (!r.count) H.push(`import { hiddenFields } from './_rights'`)
  H.push(`import { query } from './_validate'`)
  const owned = used(bare, ['inOrg', 'visibleTo'])
  if (owned.length) H.push(`import { ${owned.join(', ')} } from './_owned'`)
  H.push(`import { ${used(bare, ['dayEnd', 'dayStart', 'fillPeriods', 'periodOf']).join(', ')}, type ReportRow } from './_report'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- the page

function pageFile(r) {
  const G = r.group
  const nameOf = G.unit
    ? `(r) => periodLabel(r.key, '${G.unit}')`
    : G.link
      ? `(r) => r.label || (r.key ? '#' + r.key : '—')`
      : G.field.type === 'enum' || G.field.type === 'status'
        ? `(r) => (r.key ? t(r.key) : '—')`
        : G.field.type === 'bool'
          ? `(r) => (r.key === 'true' ? t('yes') : r.key === 'false' ? t('no') : '—')`
          : `(r) => r.key || '—'`
  const money = !r.count && r.sum.type === 'money'
  const shown = money ? 'money(report.data.total)' : 'report.data.total.toLocaleString(LOCALE)'
  const L = []
  L.push(`export function ${r.Page}() {`)
  L.push(`  const [period, setPeriod] = useState({ from: '', to: '' })`)
  L.push(`  const report = useQuery(() => call(client.api.reports.${r.name}.$get({ query: { from: period.from || undefined, to: period.to || undefined } })), [period])`)
  L.push(`  const set = (k: keyof typeof period) => (e: { target: { value: string } }) => setPeriod({ ...period, [k]: e.target.value })`)
  L.push('')
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  L.push(`      <PageHeader title={${tr(r.title)}} />`)
  L.push(`      <div className="cr-toolbar">`)
  L.push(`        <Field label={t('From')}>`)
  L.push(`          <Input type="date" value={period.from} onChange={set('from')} />`)
  L.push(`        </Field>`)
  L.push(`        <Field label={t('To')}>`)
  L.push(`          <Input type="date" value={period.to} onChange={set('to')} />`)
  L.push(`        </Field>`)
  L.push(`        <div className="cr-views" role="group" aria-label={t('Period')}>`)
  L.push(`          {periodPresets().map((p) => (`)
  L.push(`            <button key={p.label} type="button" aria-pressed={period.from === p.from && period.to === p.to} onClick={() => setPeriod({ from: p.from, to: p.to })}>`)
  L.push(`              {p.label}`)
  L.push(`            </button>`)
  L.push(`          ))}`)
  L.push(`        </div>`)
  L.push(`      </div>`)
  L.push(`      <ErrorText error={report.error} />`)
  L.push(`      <Card>`)
  L.push(`        <div className="cr-stack">`)
  L.push(`          <Stat label={t('Total')} value={report.data ? ${shown} : '—'} />`)
  L.push(`          <Chart`)
  L.push(`            rows={report.data?.rows}`)
  L.push(`            kind="${r.chart}"`)
  L.push(`            name={${nameOf}}`)
  if (money) L.push(`            format={(v) => money(v)}`)
  L.push(`            nameTitle={${tr(G.title)}}`)
  L.push(`            valueTitle={${tr(r.valueTitle)}}`)
  L.push(`          />`)
  L.push(`        </div>`)
  L.push(`      </Card>`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  L.push('')
  L.push(`/** The home page's card (app/ui/pages/Home.tsx): this month's total, a link to the report. */`)
  L.push(`export function ${r.Page}Home() {`)
  L.push(`  const month = periodPresets()[0]`)
  L.push(`  const report = useQuery(() => call(client.api.reports.${r.name}.$get({ query: { from: month.from, to: month.to } })))`)
  L.push(`  return <SummaryCard title={${tr(r.title)}} icon="chart-column" error={report.error} items={[{ label: t('This month'), value: report.data && ${shown}, href: link('/reports/${r.name}') }]} />`)
  L.push(`}`)
  const code = L.join('\n')
  const kit = used(code, ['Button', 'Card', 'Chart', 'ErrorText', 'Field', 'Input', 'PageHeader', 'Stat', 'SummaryCard', 'link', 'money', 'periodLabel', 'periodPresets', 'useQuery'])
  const head = [
    `// ${r.title}: a report generated by \`crmrails add report\` (GET /api/reports/${r.name}); from/to narrow by ${words(r.period.name)}.`,
    `import { useState } from 'react'`,
    `import { client, call } from '../api'`,
    `import { ${kit.join(', ')} } from '../kit'`,
    `import { ${code.includes('LOCALE') ? 'LOCALE, t' : 't'} } from '../../i18n'`,
  ]
  return head.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- the test

/** Monday of the week of day 'YYYY-MM-DD'. */
const mondayOf = (day) => {
  const d = new Date(`${day}T00:00:00.000Z`)
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10)
}

function testFile(r) {
  const T = r.table
  const G = r.group
  const url = `/reports/${r.name}`
  const ownerKey = r.owned ? 'ownerId' : 'createdBy'
  const D1 = '2001-03-10'
  const D2 = '2001-04-02'
  const OUT = '2002-06-15'
  const range = '?from=2001-01-01&to=2001-12-31'
  const at = (day) => `new Date('${day}T12:00:00.000Z')`
  const W = r.where
  // The group values of the two groups the test fills; the --where field keeps its value when it is the grouped one.
  const sameAsWhere = W && W.field.key === G.field.key
  const groupValue = (i) => {
    const f = G.field
    if (sameAsWhere) return W.code
    if (f.type === 'enum' || f.type === 'status') return lit(f.values[Math.min(i, f.values.length - 1)])
    if (f.type === 'bool') return i === 0 ? 'true' : 'false'
    if (f.type === 'int') return String(7 + i)
    if (G.link) return `g${i + 1}.id`
    return lit(`Group ${i + 1}`)
  }
  const keyOf = (i) => {
    if (G.unit) return lit(G.unit === 'month' ? D1.slice(0, 7) : G.unit === 'week' ? mondayOf(D1) : D1)
    const f = G.field
    if (sameAsWhere) return lit(String(W.value))
    if (f.type === 'enum' || f.type === 'status') return lit(f.values[Math.min(i, f.values.length - 1)])
    if (f.type === 'bool') return lit(i === 0 ? 'true' : 'false')
    if (f.type === 'int') return lit(String(7 + i))
    if (G.link) return `String(g${i + 1}.id)`
    return lit(`Group ${i + 1}`)
  }
  const otherWhere = () => {
    if (!W || sameAsWhere) return null
    const f = W.field
    if (f.type === 'enum' || f.type === 'status') return f.values.find((v) => v !== W.value) === undefined ? null : lit(f.values.find((v) => v !== W.value))
    if (f.type === 'bool') return String(!W.value)
    if (f.type === 'int') return String(W.value + 1)
    return lit(`${W.value} other`)
  }
  const unique = r.fields.filter((f) => f.unique && f.type !== 'ref' && f.type !== 'status' && f !== G.field && f !== W?.field && f !== r.sum)
  /** One seeded row: owner, group value, amount, day of the period field, --where value. */
  const row = (who, group, amount, day, matches = true) => {
    const cols = [`${ownerKey}: ${who}.user.id`]
    if (G.unit) cols.push(`${G.field.key}: ${at(day)}`)
    else cols.push(`${G.field.key}: ${groupValue(group)}`)
    if (r.period.key !== G.field.key) cols.push(`${r.period.key}: ${at(day)}`)
    if (!r.count) cols.push(`${r.sum.key}: ${amount}`)
    if (W && !sameAsWhere) cols.push(`${W.field.key}: ${matches ? W.code : otherWhere()}`)
    if (unique.length) cols.push(`...distinct(++n)`)
    return `  seed(${T}, { ${[...new Set(cols)].join(', ')} })`
  }
  const v = (amount) => (r.count ? 1 : amount)
  const L = []
  if (unique.length) {
    // Other tests (the entity's, other reports) share the database: the unique fields start from a random number.
    L.push(`/** Values of the unique fields no other test uses. */`)
    L.push(`let n = 100000 + Math.floor(Math.random() * 800000)`)
    L.push(`const distinct = (n: number) => ({ ${unique.map((f) => `${f.key}: ${sample(f).code}`).join(', ')} })`)
    L.push('')
  }
  L.push(`type Who = { request: ReturnType<typeof as>['request'] }`)
  L.push(`/** The report as one user gets it: { rows: [{ key, label, value }], total }. */`)
  L.push(`const report = async (who: Who, query = '${range}') => (await who.request('GET', \`${url}\${query}\`)).body`)
  L.push(`/** The value of one bar or point (0 when it is not there). */`)
  L.push(`const valueAt = (body: { rows: { key: string; value: number }[] }, key: string) => body.rows.find((r) => r.key === key)?.value ?? 0`)
  L.push(`/** Totals and the first group's value for each user, so rows other tests add do not matter. */`)
  L.push(`const look = async (who: Who, key: string) => {`)
  L.push(`  const [inPeriod, allTime] = [await report(who), await report(who, '')]`)
  L.push(`  return { total: inPeriod.total as number, first: valueAt(inPeriod, key), allTime: allTime.total as number }`)
  L.push(`}`)
  L.push('')
  const title = r.owned ? `${r.name}: a manager's numbers count only their own ${words(T)}; an admin's count all` : `${r.name}: ${words(T)} are shared, so everyone gets the same numbers`
  L.push(`test(${lit(title)}, async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const b = as('manager')`)
  L.push(`  const admin = as('admin')`)
  if (G.link) {
    const lo = G.link.owned ? `, { ownerId: a.user.id }` : G.link.createdBy ? `, { createdBy: a.user.id }` : ''
    L.push(`  const g1 = seed(${G.link.table}${lo})`)
    L.push(`  const g2 = seed(${G.link.table}${lo})`)
  }
  L.push(`  const key = ${keyOf(0)}`)
  L.push(`  const before = { a: await look(a, key), b: await look(b, key), admin: await look(admin, key) }`)
  L.push(row('a', 0, 500, D1))
  L.push(row('a', 1, 200, D2))
  L.push(row('b', 0, 1000, D1))
  const hasOther = otherWhere() !== null
  if (hasOther) L.push(row('a', 0, 9999, D1, false) + ` // not counted: ${words(W.field.name)} is not ${W.value}`)
  L.push(row('a', 0, 7000, OUT) + ' // outside the period: counted only without from/to')
  const all = v(500) + v(200) + v(1000)
  const mine = r.owned ? v(500) + v(200) : all
  L.push(`  const after = { a: await look(a, key), b: await look(b, key), admin: await look(admin, key) }`)
  L.push(`  expect(after.a.total - before.a.total).toBe(${mine})`)
  L.push(`  expect(after.a.first - before.a.first).toBe(${r.owned ? v(500) : v(500) + v(1000)})`)
  L.push(`  expect(after.b.total - before.b.total).toBe(${r.owned ? v(1000) : all})`)
  L.push(`  expect(after.admin.total - before.admin.total).toBe(${all})`)
  L.push(`  expect(after.a.allTime - before.a.allTime).toBe(${mine + v(7000)})`)
  L.push(`  expect((await anon().request('GET', '${url}')).status).toBe(401)`)
  L.push(`})`)
  if (r.tenants) {
    L.push('')
    L.push(`test('${r.name}: another organization gets none of these numbers, not even its admin', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const other = as('admin', { org: newOrg().id })`)
    if (G.link) {
      const lo = G.link.owned ? `, { ownerId: a.user.id }` : G.link.createdBy ? `, { createdBy: a.user.id }` : ''
      L.push(`  const g1 = seed(${G.link.table}${lo})`)
    }
    L.push(row('a', 0, 500, D1))
    L.push(`  expect((await report(other)).total).toBe(0)`)
    L.push(`})`)
  }
  const code = L.join('\n')
  const H = [
    `// ${r.name}: the test written by \`crmrails add report\`. crmrails check runs it. Rows are seeded in 2001, a period no other test uses.`,
    `import { expect, test } from 'bun:test'`,
    `import { ${[...new Set([T, ...(G.link ? [G.link.table] : [])])].join(', ')} } from '../db/schema'`,
    `import { ${used(code, ['anon', 'as', 'newOrg', 'seed']).join(', ')} } from './harness'`,
  ]
  return H.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- command

export async function addReport(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const o = parseArgs(argv)
  const config = loadConfig(root)
  const ent = config.entities?.[o.from]
  if (!ent) throw new Error(`"${o.from}" was not made by crmrails add entity (crmrails.json has no such entity); have: ${Object.keys(config.entities ?? {}).join(', ') || 'none'}. A report over another table: write it by hand (crmrails help reports)`)
  const singular = ent.singular ?? singularOf(o.from)
  const constOf = (f) => `${snake(singular).toUpperCase()}_${snake(f.name).toUpperCase()}`
  // The --parent link is a field too (invoice → invoiceId), so --group invoice works.
  const parentSingular = ent.parent ? (config.entities?.[ent.parent]?.singular ?? singularOf(ent.parent)) : null
  const fields = [
    ...ent.fields.map((f) => ({ ...f, constName: constOf(f) })),
    ...(ent.parent ? [{ name: parentSingular, key: `${parentSingular}Id`, type: 'ref', ref: ent.parent, required: true, label: pascal(words(parentSingular)) }] : []),
  ]
  const fieldOf = (x, what) => {
    if (x === 'createdAt') return CREATED
    const f = fields.find((f) => f.name === x || f.key === x)
    if (!f) throw new Error(`${what}: ${o.from} has no field "${x}" (fields: ${[...fields.map((f) => f.name), 'createdAt'].join(', ')})`)
    return f
  }

  // --group
  const gm = o.group.match(/^([a-zA-Z][a-zA-Z0-9]*)(?:\s*(?::|\/|\s+by\s+)\s*([a-z]+))?$/)
  if (!gm) throw new Error(`--group ${o.group}: write a field (--group stage) or a date and a unit (--group closedOn:month)`)
  const gField = fieldOf(gm[1], `--group ${o.group}`)
  const isDate = gField.type === 'date' || gField.type === 'datetime'
  let unit = gm[2] ?? null
  if (unit !== null && !UNITS.includes(unit)) throw new Error(`--group ${o.group}: "${unit}" is not day, week or month`)
  if (isDate) unit ??= 'month'
  else if (unit) throw new Error(`--group ${o.group}: ${gField.name} is ${gField.type}, not a date; by ${unit} needs a date or datetime field`)
  if (gField.type === 'money') throw new Error(`--group ${gField.name}: money amounts are summed, not grouped (--sum ${gField.name})`)
  let link = null
  if (gField.type === 'ref') {
    const target = config.entities?.[gField.ref]
    if (!target) throw new Error(`--group ${gField.name}: ${gField.ref} was not made by crmrails add entity; group by it by hand`)
    link = { table: gField.ref, label: target.label, owned: !target.shared, createdBy: !!target.shared }
  }
  const group = {
    field: gField,
    unit,
    link,
    // A moment (datetime, createdAt) falls on its day in APP_TZ; a date field is a day already.
    local: gField.type === 'datetime',
    title: unit ? pascal(unit) : labelOf(gField),
  }

  // --sum / --count
  let sum = null
  if (o.sum) {
    sum = fieldOf(o.sum, `--sum ${o.sum}`)
    if (sum.type !== 'int' && sum.type !== 'money') throw new Error(`--sum ${o.sum}: only int and money fields add up (this one is ${sum.type}); use --count to count rows`)
    if (sum.key === gField.key) throw new Error(`--sum ${o.sum}: the same field as --group`)
  }
  const where = o.where ? readWhere(o.where, fieldOf) : null
  if (where && sum && where.field.key === sum.key) throw new Error(`--where ${o.where}: the summed field cannot be the filter too`)

  // --period
  let periodField
  if (o.period) {
    periodField = fieldOf(o.period, `--period ${o.period}`)
    if (periodField.type !== 'date' && periodField.type !== 'datetime') throw new Error(`--period ${o.period}: a date or datetime field (or createdAt)`)
  } else periodField = isDate ? gField : (fields.find((f) => f.type === 'date') ?? fields.find((f) => f.type === 'datetime') ?? CREATED)

  const r = {
    name: o.name,
    table: o.from,
    title: o.title?.trim() ?? pascal(words(o.name)),
    Page: `${pascal(o.name)}Report`,
    routes: `${o.name}ReportRoutes`,
    owned: !ent.shared,
    tenants: !!config.tenants,
    count: o.count,
    sum,
    group,
    where,
    period: { key: periodField.key, name: periodField.name, local: periodField.type === 'datetime' },
    chart: o.chart ?? (unit ? 'line' : 'bar'),
    valueTitle: o.count ? 'Count' : labelOf(sum),
    fields,
  }

  const rel = {
    api: `app/api/${o.name}Report.ts`,
    page: `app/ui/pages/${r.Page}.tsx`,
    test: `app/test/${o.name}-report.test.ts`,
  }
  const taken = Object.values(rel).filter((f) => existsSync(join(root, f)))
  if (taken.length || config.reports?.[o.name]) throw new Error(`report ${o.name} already exists (${taken.join(', ') || 'crmrails.json'}); pick another name or edit those files`)
  const files = { [rel.api]: apiFile(r), [rel.page]: pageFile(r), [rel.test]: testFile(r) }

  const snap = snapshot ? takeSnapshot(root, `before add report ${o.name}`) : null
  const upgraded = [...ensureTemplateFiles(root, ['app/api/_report.ts']), ...ensureKitParts(root)]
  for (const [p, text] of Object.entries(files)) writeFileSync(join(root, p), text)
  // A role gets this only with a right to read --from in app/rights.ts.
  addAllow(root, { file: rel.api, table: o.from })
  for (const ins of [
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${r.routes} } from './${o.name}Report'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/reports/${o.name}', ${r.routes})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${r.Page} } from './pages/${r.Page}'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/reports/${o.name}', title: ${tr(r.title)}, component: ${r.Page} },` },
  ]) {
    insertAtMarker(root, ins)
  }
  // The home page: this month's total, for roles that read the table (and see the summed column).
  const home = addHomeCard(root, { component: `${r.Page}Home`, from: `./${r.Page}`, table: o.from, column: r.count ? null : sum.key })

  // An app not in English: the texts of the page.
  const todo = addTexts(root, {
    known: ['Chart', 'Table', 'From', 'To', 'Period', 'Total', 'Count', 'Day', 'Week', 'Month', 'This month', 'Last month', 'This year', 'All time', 'yes', 'no'],
    own: o.title?.trim() ? [r.title] : [],
    names: [...(o.title?.trim() ? [] : [r.title]), group.title, r.valueTitle],
  })

  const fresh = loadConfig(root)
  fresh.reports = {
    ...fresh.reports,
    [o.name]: {
      from: o.from,
      ...(o.count ? { count: true } : { sum: sum.key }),
      group: { key: gField.key, ...(unit ? { unit } : {}) },
      ...(where ? { where: { key: where.field.key, value: where.value } } : {}),
      period: periodField.key,
      chart: r.chart,
    },
  }
  saveConfig(root, fresh)

  const what = o.count ? `count of ${o.from}` : `sum of ${o.from}.${sum.key}${sum.type === 'money' ? ' (cents)' : ''}`
  const out = [`added report ${o.name} = ${what} by ${unit ? `${unit} of ${gField.key}` : gField.key}${where ? ` where ${where.field.key} = ${where.value}` : ''}`]
  out.push(`  api    GET /api/reports/${o.name}?from=YYYY-MM-DD&to=YYYY-MM-DD (by ${periodField.key}; none = all time) → { rows: [{ key, label, value }], total }; ${r.owned ? 'owner filter (visibleTo) first' : 'shared: the same for everyone'}${r.tenants ? ', inside one organization' : ''}`)
  out.push(`  page   /#/reports/${o.name}: period filter, ${r.chart} chart with a table view`)
  out.push(`  files  ${Object.keys(files).join(' ')}`)
  if (upgraded.length) out.push(`  added  ${upgraded.join(', ')}`)
  if (home) out.push(`  by hand: ${home}`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(todoLine(root, todo))
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}
