// crmrails add catalog <plural> [--fields a,b,total] [--path <url>] [--title Text]
// A public, read-only list and record page of a --shared table: visitors search it and see the chosen fields and totals
// (a tool library's tools with what is available, a price list). Writes app/api/<plural>-catalog.ts (// crmrails:public,
// rate-limited GETs that select only those columns), the pages /#/<path> and /#/<path>/<id>, a test, and two lines in
// app/db/<plural>.ts: // crmrails:public-read (visitors may read the table) and // crmrails:public-fields (which columns).
// crmrails check plants a private value in every other text column and fails if a public route hands it to a visitor.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { ensureRussian } from '../lib/upgrade.mjs'
import { totalIsMoney, totalRef } from '../lib/totalrows.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { an, cellOf, findTable, labelOf, lit, localeKeys, tr, used } from './entity.mjs'

const USAGE = `usage: crmrails add catalog <plural> [--fields name,category,available] [--path <url>] [--title Text]
  a public read-only list (search, pages) and record page of a --shared table: visitors see its name and the --fields
  (columns or totals of the table) and nothing else; rate-limited. Ask the user first: strangers will read these rows.
  example: crmrails add catalog tools --fields category,available --path tools --title 'Our tools'`

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
const RU = ['Search', 'Nothing here yet', 'Previous', 'Next', '{from}–{to} of {total}', 'Loading…']

function parseArgs(argv) {
  const o = { args: [], fields: null, path: null, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=([\s\S]*))?$/)
    if (!m) {
      o.args.push(a)
      continue
    }
    if (!['fields', 'path', 'title'].includes(m[1])) throw new Error(`unknown option ${a}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '') throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  if (o.args.length !== 1) throw new Error(USAGE)
  return o
}

export async function addCatalog(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const o = parseArgs(argv)
  const [T] = o.args
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add catalog does not support apps with organizations (--tenants) yet: a visitor has no organization to read from')
  const e = config.entities?.[T]
  if (!e) throw new Error(`${T}: no entity of that name in crmrails.json; add it first with crmrails add entity ${T} ... --shared`)
  if (!e.shared) throw new Error(`${T} is owned by managers (made without --shared): its rows are their private data, so visitors may not read them. A catalog shows a --shared table (products, tools, a price list)`)
  if (e.ledger) throw new Error(`${T} is a ledger (moves, payments); a catalog shows things, e.g. the table its total is on`)
  const S = e.singular
  const totals = Object.values(config.totals ?? {}).filter((x) => x.table === T)
  const label = e.fields.find((f) => f.key === e.label) ?? null
  const shown = []
  if (label) shown.push({ field: label })
  for (const name of (o.fields ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const total = totals.find((x) => x.name === name)
    const f = total ? null : e.fields.find((x) => x.name === name || x.key === name)
    if (!f && !total) throw new Error(`--fields ${name}: ${T} has no field or total of that name (fields: ${e.fields.map((x) => x.name).join(', ')}${totals.length ? `; totals: ${totals.map((x) => x.name).join(', ')}` : ''})`)
    if (f && (f.type === 'file' || f.type === 'ref')) throw new Error(`--fields ${name}: ${an(f.type)} field is not shown in a catalog; add it to app/api/${T}-catalog.ts by hand if visitors may see it`)
    if (f === label || shown.some((x) => (x.field ?? x.total) === (f ?? total))) continue
    shown.push(f ? { field: f } : { total })
  }
  if (!shown.length) throw new Error(`${T} has no name field to show; pick what visitors see with --fields`)
  const path = (o.path ?? `catalog/${T}`).replace(/^\/+|\/+$/g, '')
  if (!/^[a-z0-9][a-z0-9/-]*$/.test(path)) throw new Error(`--path ${o.path}: lower-case letters, digits, - and /, e.g. tools`)
  const title = o.title?.trim() || pascal(words(T))
  const Page = `${pascal(T)}Catalog`
  const Item = `${pascal(S)}CatalogItem`
  const rel = { api: `app/api/${T}-catalog.ts`, page: `app/ui/pages/${Page}.tsx`, test: `app/test/${T}-catalog.test.ts`, db: `app/db/${T}.ts` }
  for (const r of [rel.api, rel.page, rel.test]) if (existsSync(join(root, r))) throw new Error(`${r} exists already: ${T} has a catalog; edit it`)
  const index = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (index.includes(`'/catalog/${T}'`)) throw new Error(`/api/catalog/${T} is mounted already in app/api/index.ts`)
  const pagesText = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  if (pagesText.includes(`path: '/${path}'`)) throw new Error(`a page /${path} exists already; pick another --path`)
  if (!existsSync(join(root, rel.db)) || !findTable(root, T)) throw new Error(`no table ${T} in ${rel.db}`)

  const keyOf = (x) => (x.field ? x.field.key : x.total.name)
  const columns = shown.filter((x) => x.field).map((x) => x.field.key)
  const searched = shown.filter((x) => x.field && (x.field.type === 'text' || x.field.type === 'email')).map((x) => x.field)
  const call = shown.some((x) => x.total?.call)
  const routes = `${S}CatalogRoutes`

  // ---- API
  const A = []
  A.push(`/** What a visitor sees of ${an(words(S))}: these columns only (app/db/${T}.ts lists them in // crmrails:public-fields).${call ? ' A function: a total over a period is taken on every call.' : ''} */`)
  const fieldsCode = `{ id: ${T}.id, ${shown.map((x) => `${keyOf(x)}: ${x.field ? `${T}.${x.field.key}` : totalRef(x.total)}`).join(', ')} }`
  A.push(call ? `const catalogFields = () => (${fieldsCode})` : `const catalogFields = ${fieldsCode}`)
  const fields = call ? 'catalogFields()' : 'catalogFields'
  A.push('')
  A.push(`const listQuery = z.object({`)
  if (searched.length) A.push(`  q: z.string().trim().max(100).optional(),`)
  A.push(`  limit: z.coerce.number().int().min(1).max(100).default(24),`)
  A.push(`  offset: z.coerce.number().int().min(0).default(0),`)
  A.push(`})`)
  A.push('')
  A.push(`// Rate-limited per visitor IP: a person browsing stays far below it; a script copying the catalog does not.`)
  A.push(`export const ${routes} = new Hono()`)
  A.push(`  .get('/', rateLimit({ max: 120, windowSec: 60 }), query(listQuery), async (c) => {`)
  A.push(`    const f = c.req.valid('query')`)
  if (searched.length) {
    const like = searched.map((x) => `like(${T}.${x.key}, \`%\${f.q}%\`)`)
    A.push(`    const where = f.q ? ${like.length === 1 ? like[0] : `or(${like.join(', ')})`} : undefined`)
  } else A.push(`    const where = undefined`)
  A.push(`    const rows = await db.select(${fields}).from(${T}).where(where).orderBy(${label ? `asc(${T}.${label.key})` : `desc(${T}.id)`}).limit(f.limit).offset(f.offset)`)
  A.push(`    const [{ total }] = await db.select({ total: count() }).from(${T}).where(where)`)
  A.push(`    return c.json({ rows, total })`)
  A.push(`  })`)
  A.push(`  .get('/:id', rateLimit({ max: 120, windowSec: 60 }), async (c) => {`)
  A.push(`    const [row] = await db.select(${fields}).from(${T}).where(eq(${T}.id, Number(c.req.param('id'))))`)
  A.push(`    if (!row) notFound('${words(S)}')`)
  A.push(`    return c.json(row)`)
  A.push(`  })`)
  const apiCode = A.join('\n')
  const exprs = [...new Set(shown.filter((x) => x.total).map((x) => x.total.expr))]
  const H = []
  H.push(`// crmrails:public — the catalog of ${words(T)} at /#/${path}: visitors read it without signing in. Generated by \`crmrails add catalog\`.`)
  H.push(`// They see ${['id', ...shown.map(keyOf)].join(', ')} and nothing else; app/db/${T}.ts lists the columns (// crmrails:public-fields) and`)
  H.push(`// crmrails check fails if a visitor gets another text column of ${T}. Read-only and rate-limited per IP.`)
  H.push(`import { Hono } from 'hono'`)
  H.push(`import { z } from 'zod'`)
  H.push(`import { ${used(apiCode, ['asc', 'count', 'desc', 'eq', 'like', 'or']).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${T} } from '../db/schema'`)
  if (exprs.length) H.push(`import { ${exprs.join(', ')} } from '../db/totals'`)
  H.push(`import { rateLimit } from './_guard'`)
  H.push(`import { query } from './_validate'`)
  H.push(`import { notFound } from './_owned'`)
  const api = H.join('\n') + '\n\n' + apiCode + '\n'

  // ---- pages: the list with a search box, and one record
  const cell = (x, r) => {
    if (x.total) return totalIsMoney(config, x.total) ? `money(${r}.${x.total.name})` : `${r}.${x.total.name}`
    return cellOf(x.field, r, { url: T })
  }
  const titleOf = (x) => tr(x.field ? labelOf(x.field) : (x.total.label ?? pascal(words(x.total.name))))
  const labelCell = label ? `r.${label.key} || '#' + r.id` : `'#' + r.id`
  const cols = [`{ key: 'name', title: ${label ? tr(labelOf(label)) : tr(pascal(words(S)))}, render: (r) => <a href={link('/${path}/:id', { id: r.id })}>{${labelCell}}</a> }`]
  for (const x of shown.filter((x) => x.field !== label)) cols.push(`{ key: '${keyOf(x)}', title: ${titleOf(x)}, render: (r) => ${cell(x, 'r')} }`)
  const items = shown.filter((x) => x.field !== label).map((x) => `{ label: ${titleOf(x)}, value: ${cell(x, 'r')} }`)
  const api$ = `client.api.catalog.${T}`
  const P = []
  P.push(`const PAGE = 24`)
  P.push('')
  P.push(`export function ${Page}() {`)
  if (searched.length) P.push(`  const [q, setQ] = useState('')`)
  P.push(`  const [offset, setOffset] = useState(0)`)
  P.push(`  const rows = useQuery(() => call(${api$}.$get({ query: { ${searched.length ? 'q: q || undefined, ' : ''}limit: String(PAGE), offset: String(offset) } })), [${searched.length ? 'q, ' : ''}offset])`)
  P.push(`  return (`)
  P.push(`    <div className="cr-stack">`)
  P.push(`      <h1 className="cr-display">{${tr(title)}}</h1>`)
  if (searched.length) {
    P.push(`      <div className="cr-toolbar">`)
    P.push(`        <SearchInput`)
    P.push(`          value={q}`)
    P.push(`          onChange={(e) => {`)
    P.push(`            setQ(e.target.value)`)
    P.push(`            setOffset(0)`)
    P.push(`          }}`)
    P.push(`        />`)
    P.push(`      </div>`)
  }
  P.push(`      <ErrorText error={rows.error} />`)
  P.push(`      <Table`)
  P.push(`        rows={rows.data?.rows}`)
  P.push(`        columns={[`)
  for (const c of cols) P.push(`          ${c},`)
  P.push(`        ]}`)
  P.push(`      />`)
  P.push(`      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`)
  P.push(`    </div>`)
  P.push(`  )`)
  P.push(`}`)
  P.push('')
  P.push(`export function ${Item}() {`)
  P.push(`  const { id } = useParams<{ id: string }>()`)
  P.push(`  const row = useQuery(() => call(${api$}[':id'].$get({ param: { id } })), [id])`)
  P.push(`  const r = row.data`)
  P.push(`  return (`)
  P.push(`    <div className="cr-stack">`)
  P.push(`      <nav className="cr-crumbs" aria-label={t('Breadcrumb')}>`)
  P.push(`        <a href={link('/${path}')}>{${tr(title)}}</a>`)
  P.push(`        <Icon name="chevron-right" size={14} />`)
  P.push(`      </nav>`)
  P.push(`      {r ? (`)
  P.push(`        <Card title={String(${labelCell})}>`)
  P.push(`          <DetailList`)
  P.push(`            items={[`)
  for (const i of items) P.push(`              ${i},`)
  P.push(`            ]}`)
  P.push(`          />`)
  P.push(`        </Card>`)
  P.push(`      ) : (`)
  P.push(`        <Card>{row.error ? <ErrorText error={row.error} /> : <Skeleton />}</Card>`)
  P.push(`      )}`)
  P.push(`    </div>`)
  P.push(`  )`)
  P.push(`}`)
  const pageCode = P.join('\n')
  const PH = []
  PH.push(`// The public catalog of ${words(T)}: /#/${path} (search, pages) and /#/${path}/<id>. No sign-in. Generated by \`crmrails add catalog\`;`)
  PH.push(`// the data comes from GET /api/catalog/${T} (app/api/${T}-catalog.ts), which answers only the columns visitors may see.`)
  PH.push(`import { useState } from 'react'`)
  PH.push(`import { client, call } from '../api'`)
  PH.push(`import { useParams } from '../App'`)
  PH.push(`import { ${used(pageCode, ['Badge', 'Card', 'DetailList', 'ErrorText', 'Field', 'Icon', 'Input', 'Pager', 'SearchInput', 'Skeleton', 'Table', 'date', 'dateTime', 'link', 'money', 'stageTone', 'useQuery']).join(', ')} } from '../kit'`)
  PH.push(`import { t } from '../../i18n'`)
  const page = PH.join('\n') + '\n\n' + pageCode + '\n'

  // ---- test
  const privateText = e.fields.filter((f) => (f.type === 'text' || f.type === 'email') && !columns.includes(f.key))
  const TT = []
  TT.push(`// The public catalog of ${words(T)} (crmrails add catalog): tests written by the generator. crmrails check runs them,`)
  TT.push(`// and its probe calls the routes as a visitor with a private value planted in every text column the catalog does not list.`)
  TT.push(`import { expect, test } from 'bun:test'`)
  TT.push(`import { ${T} } from '../db/schema'`)
  TT.push(`import { anon, as, seed } from './harness'`)
  TT.push('')
  TT.push(`test(${lit(`visitors read the catalog of ${words(T)}: ${['id', ...shown.map(keyOf)].join(', ')} and nothing else`)}, async () => {`)
  TT.push(`  const a = as('manager')`)
  const vals = [`createdBy: a.user.id`]
  if (searched.length) vals.push(`${searched[0].key}: \`Catalog \${crypto.randomUUID()}\``)
  for (const f of privateText) vals.push(`${f.key}: ${f.type === 'email' ? `'private-${f.key}@example.test'` : `'private ${f.key}'`}`)
  TT.push(`  const row = seed(${T}, { ${vals.join(', ')} })`)
  TT.push(`  const visitor = anon()`)
  TT.push(`  const list = await visitor.request('GET', ${searched.length ? `\`/catalog/${T}?q=\${encodeURIComponent(String(row.${searched[0].key}))}\`` : `'/catalog/${T}?limit=100'`})`)
  TT.push(`  expect(list.status).toBe(200)`)
  TT.push(`  const got = list.body.rows.find((r: { id: number }) => r.id === row.id)`)
  TT.push(`  expect(Object.keys(got).sort()).toEqual([${['id', ...shown.map(keyOf)].sort().map(lit).join(', ')}])`)
  if (privateText.length) TT.push(`  expect(JSON.stringify(list.body)).not.toContain('private')`)
  TT.push(`  const one = await visitor.request('GET', \`/catalog/${T}/\${row.id}\`)`)
  TT.push(`  expect(one.status).toBe(200)`)
  TT.push(`  expect(one.body).toEqual(got)`)
  TT.push(`  expect((await visitor.request('GET', '/catalog/${T}/999999999')).status).toBe(404)`)
  TT.push(`  // Visitors only read: the staff routes of ${T} still need a sign-in.`)
  TT.push(`  expect((await visitor.request('GET', '/${T}')).status).toBe(401)`)
  TT.push(`})`)
  const test = TT.join('\n') + '\n'

  // ---- app/db: the table is public-read, these columns only
  const dbText = readFileSync(join(root, rel.db), 'utf8')
  const publicRead = new RegExp(`//\\s*crmrails:public-read:[^\\n]*\\b${T}\\b`).test(dbText)
  const head = []
  if (!publicRead) head.push(`// crmrails:public-read: ${T} — visitors see it in the catalog /#/${path} (crmrails add catalog)`)
  const existing = dbText.match(/\/\/\s*crmrails:public-fields:([^\n]*)/)
  const listed = ['id', ...columns].map((c) => `${T}.${c}`)

  const snap = snapshot ? takeSnapshot(root, `before add catalog ${T}`) : null
  let nextDb = dbText
  if (existing) {
    const have = existing[1].split(/[\s,]+/).filter((x) => x.includes('.'))
    nextDb = nextDb.replace(existing[0], `// crmrails:public-fields: ${[...new Set([...have, ...listed])].join(' ')}`)
  } else head.push(`// crmrails:public-fields: ${listed.join(' ')} — what visitors may see of it; other columns are staff-only`)
  if (head.length) nextDb = head.join('\n') + '\n' + nextDb
  writeFileSync(join(root, rel.db), nextDb)
  writeFileSync(join(root, rel.api), api)
  writeFileSync(join(root, rel.page), page)
  writeFileSync(join(root, rel.test), test)
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${routes} } from './${T}-catalog'` })
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/catalog/${T}', ${routes})` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${Page}, ${Item} } from './pages/${Page}'` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}', title: ${tr(title)}, component: ${Page}, public: true },` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}/:id', title: ${tr(title)}, component: ${Item}, public: true },` })
  ensureRussian(root, RU)
  if (config.lang === 'ru' && !/[А-Яа-яЁё]/.test(title) && !localeKeys(root).has(title)) insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(title)}: ${lit(title)}, // TODO translate` })
  const fresh = loadConfig(root)
  fresh.catalogs = { ...(fresh.catalogs ?? {}), [T]: { path, fields: shown.map(keyOf) } }
  saveConfig(root, fresh)

  const out = [`added a public catalog of ${T}: visitors see ${['id', ...shown.map(keyOf)].join(', ')}${searched.length ? `; search by ${searched.map((f) => f.name).join(', ')}` : ''}`]
  out.push(`  api    GET /api/catalog/${T} (?${searched.length ? 'q= ?' : ''}limit= ?offset=, answers { rows, total }) and /api/catalog/${T}/:id; no sign-in, read-only, 120 a minute per IP`)
  out.push(`  pages  /#/${path} and /#/${path}/:id (public: no sign-in, no navigation)`)
  out.push(`  db     ${rel.db}: // crmrails:public-read${publicRead ? ' (was there)' : ''} and // crmrails:public-fields ${listed.join(' ')}; check fails if a visitor gets another text column`)
  out.push(`  files  ${rel.api} ${rel.page} ${rel.test}`)
  out.push(`  tell   the user: strangers can now read these ${words(T)} at /#/${path}`)
  if (snap) out.push(`snapshot: ${snap}`)
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}
