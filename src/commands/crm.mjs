// The daily tools of a CRM, on top of entities made by `crmrails add entity`:
//   add tasks --on deals,contacts [--remind 1h]   tasks with a due date and an assignee on records, My tasks, a calendar
//   add calendar <plural>.<date field>             a month calendar of any entity with a date
//   add views <plural>...                          saved views: named filters per person on list pages
//   add bulk <plural>...                           tick rows on a list page: change status or owner, delete (owner rules kept)
//   add comments <plural>...                       comments and the change history (activity log) on record pages
// Each writes plain files and a test, wires them in at the markers of generated files, and records itself in crmrails.json.
// The recipe for agents is src/rules/topics/crm.md (crmrails help crm).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addHomeCard } from '../lib/home.mjs'
import { addTableRight, ownerStays } from '../lib/rights.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { ensureTexts } from '../lib/upgrade.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { EXTERNAL_COLUMNS, EXTERNAL_COMMENT, externalIndex } from './external.mjs'
import { HISTORY_TAB, addEntity, ensureChangesOf, ensureTeamFile, lit, singularOf } from './entity.mjs'

const CRM_DIR = join(FRAMEWORK_ROOT, 'template', 'crm')
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
const NAME = /^[a-z][a-zA-Z0-9]*$/

const usage = {
  tasks: `usage: crmrails add tasks --on <plural>[,<plural>...] [--remind 30m|1h|1d]
  tasks with a title, a due moment, a status (open, done) and an assignee (the task's owner: a manager sees the tasks
  assigned to them; admins see all), linked to the records named in --on; a Tasks tab with a form on their pages,
  /#/my-tasks (overdue and due today), a calendar by due; --remind: an e-mail to the assignee before the due moment
  example: crmrails add tasks --on deals,contacts --remind 1h`,
  calendar: `usage: crmrails add calendar <plural>.<date or datetime field>
  a month calendar page of the rows by that field (/#/<plural>-calendar); it reads the entity's own list, owner filter included
  example: crmrails add calendar deals.closeOn`,
  views: `usage: crmrails add views <plural> [<plural>...]
  saved views on the list pages: a person names the filters they set (status, owner, dates, links) and picks them again
  example: crmrails add views deals contacts`,
  bulk: `usage: crmrails add bulk <plural> [<plural>...]
  tick rows on the list page and change their status, hand them to another person (admins) or delete them; POST
  /api/<plural>/bulk changes every ticked row or none (404 when one is not the user's to change)
  example: crmrails add bulk deals tasks`,
  comments: `usage: crmrails add comments <plural> [<plural>...]
  comments on the record page, shown with the record's change history (who changed what, when); seen by whoever may see
  the record, deleted by their author or an admin
  example: crmrails add comments deals contacts`,
}

// ---------------------------------------------------------------------------- shared

/** Positional arguments and --name value options; unknown options are refused with the usage. */
function readArgs(argv, names, text) {
  const out = { args: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      out.args.push(a)
      continue
    }
    if (!names.includes(opt)) throw new Error(`unknown option ${a}\n${text}`)
    const v = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
    if (v === undefined || v === '') throw new Error(`${a} needs a value\n${text}`)
    out[opt] = v
  }
  return out
}

/** An entity made by add entity (crmrails.json), with the names its generated files use. */
function entityOf(root, config, plural, text) {
  if (!NAME.test(plural ?? '')) throw new Error(text)
  const c = config.entities?.[plural]
  if (!c) throw new Error(`${plural}: no entity of that name in crmrails.json; add it first with crmrails add entity ${plural} ...`)
  const status = c.fields.find((f) => f.type === 'status') ?? null
  const S = c.singular
  const e = {
    plural,
    singular: S,
    Plural: pascal(plural),
    Singular: pascal(S),
    routes: `${S}Routes`,
    owned: !c.shared,
    shared: !!c.shared,
    ledger: !!c.ledger,
    label: c.label,
    fields: c.fields,
    status,
    statusConst: status ? `${snake(S).toUpperCase()}_${snake(status.name).toUpperCase()}` : null,
    tenants: !!config.tenants,
    api: `app/api/${plural}.ts`,
    list: `app/ui/pages/${pascal(plural)}.tsx`,
    card: `app/ui/pages/${pascal(S)}Card.tsx`,
    config: c,
  }
  e.flow = status ? read(root, `app/db/${plural}.ts`, '').includes(`${e.statusConst}_FLOW`) : false
  return e
}

const read = (root, rel, fallback) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : fallback)
const write = (root, rel, text) => writeFileSync(join(root, rel), text)

/** The error for a generated file that no longer has the line a generator needs. */
function byHand(file, missing, todo) {
  return new Error(`${file} has no ${missing} (it was edited, or made by an older crmrails); ${todo}`)
}

/** `names` added to the import from `from` (one line, `import { a, b } from '…'`), or a new import line after the last one. */
export function addImport(text, from, names) {
  const re = new RegExp(`^import \\{([^}\\n]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'$`, 'm')
  const m = text.match(re)
  if (m) {
    const have = m[1].split(',').map((x) => x.trim()).filter(Boolean)
    const missing = names.filter((n) => !have.some((h) => h === n || h === `type ${n}`))
    if (!missing.length) return text
    return text.replace(m[0], `import { ${[...have, ...missing].join(', ')} } from '${from}'`)
  }
  const lines = text.split('\n')
  let last = -1
  lines.forEach((l, i) => {
    if (/^import .* from '.*'$/.test(l)) last = i
  })
  lines.splice(last + 1, 0, `import { ${names.join(', ')} } from '${from}'`)
  return lines.join('\n')
}

/** The template UI file app/ui/<name>.tsx, when the app does not have it yet (its styles are in app/ui/crmrails.css). */
function ensureUi(root, name) {
  const added = []
  const rel = `app/ui/${name}.tsx`
  if (!existsSync(join(root, rel))) {
    copyFileSync(join(CRM_DIR, rel), join(root, rel))
    added.push(rel)
  }
  return added
}

/** Routes added at the end of an entity's router (the `// crmrails:<singular>-routes` marker) and consts above the router. */
function addRoutes(root, e, { routes, consts = [], imports = [] }) {
  let text = read(root, e.api, null)
  if (text === null) throw new Error(`${e.api} is missing`)
  const marker = `  // crmrails:${e.singular}-routes`
  const head = `export const ${e.routes} = new Hono`
  if (!text.includes(marker)) {
    // Files made before the marker: the router is the last statement when every line after its first one is indented.
    const after = text.includes(head) ? text.slice(text.indexOf(head)).split('\n').slice(1) : null
    if (!after || after.some((l) => l.trim() && !/^\s/.test(l))) throw byHand(e.api, `"${marker.trim()}" line at the end of the router`, `put that line after the last route of ${e.routes} and run the command again`)
    text = text.trimEnd() + '\n' + marker + '\n'
  }
  text = text.replace(marker, `${routes.join('\n')}\n${marker}`)
  if (consts.length) {
    if (!text.includes(head)) throw byHand(e.api, `"${head}"`, 'the router must be exported under its generated name')
    text = text.replace(head, `${consts.join('\n')}\n\n${head}`)
  }
  for (const [from, names] of imports) text = addImport(text, from, names)
  write(root, e.api, text)
}

/** The page title of an entity's list, as pages.ts has it (a --title in Russian stays as written). */
function listTitle(root, e) {
  const m = read(root, 'app/ui/pages.ts', '').match(new RegExp(`path: '/${e.plural}', title: (t\\('(?:\\\\.|[^'])*'\\))`))
  return m ? m[1] : `t(${lit(pascal(words(e.plural)))})`
}

/** Migration after a schema change (or the next step, without bun). */
function migrateLine(root) {
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) return `migration: ${generateMigration(root).message}`
  return 'next: bunx crmrails db'
}

function finish(out, { quiet, report }) {
  if (report) report.push(...out)
  else if (!quiet) console.log(out.join('\n'))
  return 0
}

/** The status field's TypeScript type, as the generated files write it. */
const statusType = (e) => `(typeof ${e.statusConst})[number]`

// ---------------------------------------------------------------------------- add calendar

const CALENDAR_RU = ['Calendar', 'List', 'Previous month', 'Next month', 'Today', 'This month has more rows than are shown; narrow the list with its filters']

export async function addCalendar(argv, { root = findRoot(), snapshot = true, quiet = false, report = null } = {}) {
  const o = readArgs(argv, [], usage.calendar)
  const [plural, fieldName] = (o.args[0] ?? '').split('.')
  if (o.args.length !== 1 || !fieldName) throw new Error(usage.calendar)
  const config = loadConfig(root)
  const e = entityOf(root, config, plural, usage.calendar)
  const f = e.fields.find((x) => x.name === fieldName || x.key === fieldName)
  if (!f || (f.type !== 'date' && f.type !== 'datetime')) throw new Error(`${plural}.${fieldName}: name a date or datetime field of ${plural} (${e.fields.filter((x) => x.type === 'date' || x.type === 'datetime').map((x) => x.name).join(', ') || 'it has none'})`)
  const Page = `${e.Plural}Calendar`
  const file = `app/ui/pages/${Page}.tsx`
  const test = `app/test/${plural}-calendar.test.ts`
  const taken = [file, test].filter((x) => existsSync(join(root, x)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist: ${plural} has a calendar; edit that page`)
  const snap = snapshot ? takeSnapshot(root, `before add calendar ${plural}.${f.key}`) : null
  const ui = ensureUi(root, 'Calendar')
  const title = listTitle(root, e)
  const label = e.label ? `String(r.${e.label} || '#' + r.id)` : `'#' + r.id`
  const note = e.status ? `, note: t(r.${e.status.key})` : ''
  const P = []
  P.push(`// ${pascal(words(plural))} by ${words(f.name)}: a month calendar. Generated by \`crmrails add calendar ${plural}.${f.key}\`.`)
  P.push(`// The rows come from GET /api/${plural} (${f.key}From / ${f.key}To), so everyone sees only the rows the list shows them.`)
  P.push(`import { useState } from 'react'`)
  P.push(`import { client, call } from '../api'`)
  P.push(`import { Card, ErrorText, Icon, PageHeader, link, useQuery } from '../kit'`)
  P.push(`import { MonthCalendar, monthRange } from '../Calendar'`)
  P.push(`import { t } from '../../i18n'`)
  P.push('')
  P.push(`export function ${Page}() {`)
  P.push(`  const [month, setMonth] = useState(() => new Date())`)
  P.push(`  const range = monthRange(month, '${f.type}')`)
  P.push(`  const rows = useQuery(() => call(client.api.${plural}.$get({ query: { ${f.key}From: range.from, ${f.key}To: range.to, limit: '500' } })), [range.from])`)
  P.push(`  const items = (rows.data?.rows ?? []).flatMap((r) => (r.${f.key} ? [{ id: r.id, at: r.${f.key}, label: ${label}, href: link('/${plural}/:id', { id: r.id })${note} }] : []))`)
  P.push(`  return (`)
  P.push(`    <div className="cr-stack">`)
  P.push(`      <PageHeader`)
  P.push(`        title={${title} + ' · ' + t('Calendar')}`)
  P.push(`        actions={`)
  P.push(`          <a className="cr-btn" href={link('/${plural}')}>`)
  P.push(`            <Icon name="list" />`)
  P.push(`            {t('List')}`)
  P.push(`          </a>`)
  P.push(`        }`)
  P.push(`      />`)
  P.push(`      <ErrorText error={rows.error} />`)
  P.push(`      <Card>`)
  P.push(`        <MonthCalendar month={month} onMonth={setMonth} kind="${f.type}" items={items} more={(rows.data?.total ?? 0) > items.length} />`)
  P.push(`      </Card>`)
  P.push(`    </div>`)
  P.push(`  )`)
  P.push(`}`)
  write(root, file, P.join('\n') + '\n')

  const owner = e.owned ? 'ownerId' : 'createdBy'
  const T = []
  T.push(`// The ${words(plural)} calendar (crmrails add calendar ${plural}.${f.key}) asks the list for one month by ${f.key}.`)
  T.push(`// Rows of another month${e.owned ? ", and another manager's rows," : ''} stay out of it.`)
  T.push(`import { expect, test } from 'bun:test'`)
  T.push(`import { ${plural} } from '../db/schema'`)
  T.push(`import { as, seed } from './harness'`)
  T.push('')
  T.push(`test('a month of the calendar holds the ${words(plural)} dated in it${e.owned ? ' that the manager may see' : ''}', async () => {`)
  T.push(`  const a = as('manager')`)
  if (e.owned) T.push(`  const b = as('manager')`)
  T.push(`  const inside = seed(${plural}, { ${owner}: a.user.id, ${f.key}: new Date('2026-05-15T10:00:00.000Z') })`)
  T.push(`  const later = seed(${plural}, { ${owner}: a.user.id, ${f.key}: new Date('2026-06-15T10:00:00.000Z') })`)
  if (e.owned) T.push(`  const theirs = seed(${plural}, { ownerId: b.user.id, ${f.key}: new Date('2026-05-15T10:00:00.000Z') })`)
  T.push(`  const month = (await a.request('GET', '/${plural}?${f.key}From=2026-05-01T00:00:00.000Z&${f.key}To=2026-05-31T23:59:59.999Z&limit=500')).body`)
  T.push(`  const ids = month.rows.map((r: { id: number }) => r.id)`)
  T.push(`  expect(ids).toContain(inside.id)`)
  T.push(`  expect(ids).not.toContain(later.id)`)
  if (e.owned) T.push(`  expect(ids).not.toContain(theirs.id)`)
  T.push(`})`)
  write(root, test, T.join('\n') + '\n')

  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${Page} } from './pages/${Page}'` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${plural}-calendar', title: ${title} + ' · ' + t('Calendar'), component: ${Page} },` })
  // A link to it from the list page, next to the export links.
  let linked = false
  const listText = read(root, e.list, null)
  // The export link of a list page as crmrails writes it now, or as earlier versions did.
  const anchor = [`            <a className="cr-btn" href={exportLink('/api/${plural}/export'`, `            <a className="btn btn-ghost" href={exportLink('/api/${plural}/export'`].find((a) => listText?.includes(a))
  if (anchor && !listText.includes(`link('/${plural}-calendar')`)) {
    const at = listText.indexOf(anchor)
    const themed = anchor.includes('cr-btn')
    const block = [`            <a className="${themed ? 'cr-btn' : 'btn btn-ghost'}" href={link('/${plural}-calendar')}>`, ...(themed ? [`              <Icon name="calendar" />`] : []), `              {t('Calendar')}`, `            </a>`].join('\n') + '\n'
    write(root, e.list, addImport(listText.slice(0, at) + block + listText.slice(at), '../kit', themed ? ['Icon', 'link'] : ['link']))
    linked = true
  }
  ensureTexts(root, CALENDAR_RU)
  const fresh = loadConfig(root)
  fresh.entities[plural] = { ...fresh.entities[plural], calendar: [...new Set([...(fresh.entities[plural].calendar ?? []), f.key])] }
  saveConfig(root, fresh)

  const out = [`added a calendar of ${plural} by ${f.key}: /#/${plural}-calendar (a month; rows from GET /api/${plural}?${f.key}From=&${f.key}To=, owner filter included)`]
  out.push(`  files  ${file} ${test}${ui.length ? ` ${ui.join(' ')}` : ''}${linked ? ` (a Calendar link on ${e.list})` : ''}`)
  if (snap) out.push(`snapshot: ${snap}`)
  return finish(out, { quiet, report })
}

// ---------------------------------------------------------------------------- add views

const VIEWS_RU = ['All rows', 'Delete view', 'Name these filters', 'Save view', 'view', 'no more than 50 views on one page']

function viewsDb(tenants) {
  return [
    `// Saved views of list pages (crmrails add views): filters a person named on a page, to pick them again.`,
    `// They are personal: only the person who saved one sees, uses or deletes it (app/api/views.ts).`,
    `import { sqliteTable, text, integer, uniqueIndex } from 'drizzle-orm/sqlite-core'`,
    `import { ${tenants ? 'organizations, users' : 'users'} } from './auth'`,
    ``,
    `export const savedViews = sqliteTable(`,
    `  'saved_views',`,
    `  {`,
    `    id: integer('id').primaryKey({ autoIncrement: true }),`,
    `    // Removing a person removes their views.`,
    `    ownerId: integer('owner_id')`,
    `      .notNull()`,
    `      .references(() => users.id, { onDelete: 'cascade' }),`,
    ...(tenants ? [`    orgId: integer('org_id')`, `      .notNull()`, `      .references(() => organizations.id),`] : []),
    `    // The list page (its API name, e.g. 'deals'), the name the person gave, and the filters as the page keeps them.`,
    `    page: text('page').notNull(),`,
    `    name: text('name').notNull(),`,
    `    filters: text('filters', { mode: 'json' }).$type<Record<string, string>>().notNull(),`,
    `    createdAt: integer('created_at', { mode: 'timestamp' })`,
    `      .notNull()`,
    `      .$defaultFn(() => new Date()),`,
    `  },`,
    `  (t) => [uniqueIndex('saved_views_owner_page_name').on(t.ownerId, t.page, t.name)],`,
    `)`,
    ``,
  ].join('\n')
}

function viewsApi(tenants) {
  return [
    `// Saved views (crmrails add views): GET /?page=deals lists the signed-in person's views of that page, POST saves one`,
    `// (the same name again replaces its filters), DELETE /:id removes one. Every query keeps ownerId = this person: views`,
    `// are personal, so an admin does not see the managers' views either.`,
    `import { Hono } from 'hono'`,
    `import { HTTPException } from 'hono/http-exception'`,
    `import { z } from 'zod'`,
    `import { and, asc, count, eq } from 'drizzle-orm'`,
    `import { db } from '../db/client'`,
    `import { savedViews } from '../db/schema'`,
    `import { requireUser, type Env } from './_guard'`,
    `import { body, query } from './_validate'`,
    `import { notFound } from './_owned'`,
    ``,
    `/** The most views one person keeps on one page. */`,
    `const MAX_VIEWS = 50`,
    `const input = z.object({`,
    `  page: z.string().trim().min(1).max(60),`,
    `  name: z.string().trim().min(1).max(80),`,
    `  filters: z.record(z.string().max(60), z.string().max(500)),`,
    `})`,
    ``,
    `export const viewRoutes = new Hono<Env>()`,
    `  .use('*', requireUser)`,
    `  .get('/', query(z.object({ page: z.string().max(60).optional() })), async (c) => {`,
    `    const user = c.get('user')`,
    `    const { page } = c.req.valid('query')`,
    `    const rows = await db`,
    `      .select()`,
    `      .from(savedViews)`,
    `      .where(and(eq(savedViews.ownerId, user.id), page === undefined ? undefined : eq(savedViews.page, page)))`,
    `      .orderBy(asc(savedViews.name))`,
    `    return c.json(rows)`,
    `  })`,
    `  .post('/', body(input), async (c) => {`,
    `    const user = c.get('user')`,
    `    const data = c.req.valid('json')`,
    `    const [same] = await db`,
    `      .select({ id: savedViews.id })`,
    `      .from(savedViews)`,
    `      .where(and(eq(savedViews.ownerId, user.id), eq(savedViews.page, data.page), eq(savedViews.name, data.name)))`,
    `    if (same) return c.json((await db.update(savedViews).set({ filters: data.filters }).where(eq(savedViews.id, same.id)).returning())[0])`,
    `    const [{ n }] = await db.select({ n: count() }).from(savedViews).where(and(eq(savedViews.ownerId, user.id), eq(savedViews.page, data.page)))`,
    "    if (n >= MAX_VIEWS) throw new HTTPException(409, { message: `no more than ${MAX_VIEWS} views on one page` })",
    `    return c.json((await db.insert(savedViews).values({ ...data, ownerId: user.id${tenants ? ', orgId: user.orgId' : ''} }).returning())[0])`,
    `  })`,
    `  .delete('/:id', async (c) => {`,
    `    const user = c.get('user')`,
    `    const [row] = await db`,
    `      .delete(savedViews)`,
    `      .where(and(eq(savedViews.id, Number(c.req.param('id'))), eq(savedViews.ownerId, user.id)))`,
    `      .returning()`,
    `    if (!row) notFound('view')`,
    `    return c.json({ ok: true })`,
    `  })`,
    ``,
  ].join('\n')
}

const viewsTest = `// Saved views (crmrails add views): personal, per page; the same name again replaces the filters.
import { expect, test } from 'bun:test'
import { as } from './harness'

test("a saved view is its owner's alone: another manager and an admin neither see nor delete it", async () => {
  const a = as('manager')
  const b = as('manager')
  const admin = as('admin')
  const saved = await a.request('POST', '/views', { page: 'deals', name: 'Hot', filters: { stage: 'proposal' } })
  expect(saved.status).toBe(200)
  expect((await a.request('GET', '/views?page=deals')).body.map((v: { name: string }) => v.name)).toEqual(['Hot'])
  expect((await b.request('GET', '/views?page=deals')).body).toEqual([])
  expect((await admin.request('GET', '/views')).body).toEqual([])
  expect((await b.request('DELETE', \`/views/\${saved.body.id}\`)).status).toBe(404)
  expect((await admin.request('DELETE', \`/views/\${saved.body.id}\`)).status).toBe(404)
  expect((await a.request('GET', '/views?page=deals')).body.length).toBe(1)
})

test('the same name on the same page replaces the filters; other pages keep their own', async () => {
  const a = as('manager')
  const first = (await a.request('POST', '/views', { page: 'deals', name: 'Mine', filters: { stage: 'lead' } })).body
  const again = (await a.request('POST', '/views', { page: 'deals', name: 'Mine', filters: { stage: 'won' } })).body
  expect(again.id).toBe(first.id)
  expect(again.filters).toEqual({ stage: 'won' })
  await a.request('POST', '/views', { page: 'contacts', name: 'Mine', filters: { q: 'Ivan' } })
  expect((await a.request('GET', '/views?page=contacts')).body.map((v: { filters: unknown }) => v.filters)).toEqual([{ q: 'Ivan' }])
  expect((await a.request('DELETE', \`/views/\${first.id}\`)).status).toBe(200)
  expect((await a.request('GET', '/views?page=deals')).body).toEqual([])
})
`

export async function addViews(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false, report = null } = {}) {
  const o = readArgs(argv, [], usage.views)
  if (!o.args.length) throw new Error(usage.views)
  const config = loadConfig(root)
  const list = o.args.map((p) => entityOf(root, config, p, usage.views))
  // The filter row of a list page: the toolbar crmrails writes now, or the row of earlier versions.
  const anchors = ['      <div className="cr-toolbar">\n', '        <div className="row">\n']
  for (const e of list) {
    const text = read(root, e.list, null)
    if (text === null) throw new Error(`${e.list} is missing`)
    if (!text.includes('useState(noFilter)') || !anchors.some((a) => text.includes(a))) throw byHand(e.list, 'filter row (const [filter, setFilter] = useState(noFilter) and <div className="cr-row"> with the filters)', `put <SavedViews page="${e.plural}" filter={filter} empty={noFilter} onPick={(f) => { setFilter(f); setOffset(0) }} /> (from '../SavedViews') above the filters by hand`)
  }
  const snap = snapshot ? takeSnapshot(root, `before add views ${o.args.join(' ')}`) : null
  const written = []
  const first = !existsSync(join(root, 'app', 'api', 'views.ts'))
  if (first) {
    if (existsSync(join(root, 'app', 'db', 'views.ts'))) throw new Error('app/db/views.ts exists but app/api/views.ts does not; rename the table file or add the API by hand')
    write(root, 'app/db/views.ts', viewsDb(!!config.tenants))
    write(root, 'app/api/views.ts', viewsApi(!!config.tenants))
    write(root, 'app/test/views.test.ts', viewsTest)
    insertAtMarker(root, { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './views'` })
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { viewRoutes } from './views'` })
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/views', viewRoutes)` })
    addTableRight(root, 'savedViews', { rows: 'own', can: 'WORK' })
    written.push('app/db/views.ts', 'app/api/views.ts', 'app/test/views.test.ts')
  }
  written.push(...ensureUi(root, 'SavedViews'))
  const done = []
  for (const e of list) {
    let text = read(root, e.list, '')
    if (text.includes('<SavedViews ')) continue
    const anchor = anchors.find((a) => text.includes(a))
    const at = text.indexOf(anchor) + anchor.length
    const pad = ' '.repeat(anchor.indexOf('<') + 2)
    text = text.slice(0, at) + [`<SavedViews`, `  page="${e.plural}"`, `  filter={filter}`, `  empty={noFilter}`, `  onPick={(f) => {`, `    setFilter(f)`, `    setOffset(0)`, `  }}`, `/>`].map((l) => pad + l).join('\n') + '\n' + text.slice(at)
    write(root, e.list, addImport(text, '../SavedViews', ['SavedViews']))
    done.push(e.plural)
  }
  ensureTexts(root, VIEWS_RU)
  const fresh = loadConfig(root)
  fresh.views = [...new Set([...(fresh.views ?? []), ...done])]
  saveConfig(root, fresh)
  const out = [`added saved views to ${done.length ? done.map((p) => `/#/${p}`).join(', ') : 'nothing (every page has them)'}: a person names the filters set on a list and picks them again`]
  out.push(`  api    GET /api/views?page=<plural> · POST /api/views { page, name, filters } (same name: replaces) · DELETE /api/views/:id; only the person who saved a view sees it`)
  if (written.length) out.push(`  files  ${written.join(' ')}`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (first && migrate) out.push(migrateLine(root))
  return finish(out, { quiet, report })
}

// ---------------------------------------------------------------------------- add bulk

const BULK_RU = ['{n} selected', 'Select', 'Select the page', 'Clear', 'Set status…', 'Hand to…', 'Delete {n} rows?', 'some of these rows are not yours or are gone; nothing was changed', 'your role may not hand rows to another person', 'nothing to change: send set or delete']

/**
 * A table made after a bulk route: its rows take their owner from a row the bulk route hands to someone else, so they
 * must go along. Adds the lines at the // crmrails:<plural>-owner-moves marker of each bulk route (and the
 * handover-moves marker of an --assign PATCH). Only the row moves of `adds` (the tables the caller just made) are new;
 * a row move that is not in the file (taken out by hand, or its table in OWNER_STAYS of app/rights.ts) stays out, and so
 * do the moves below it. A line reformatted by hand (spaces, line breaks) still counts. The charges (crmrails add
 * payments) of every row that moves go along. Returns [{ file, tables }]: the file changed and the tables whose moves it
 * got ('payments of <table>' for charges); its `byHand` lists the tables of `adds` that got no move because a move
 * above them is not in the file, with what to write.
 */
export function addFollowerMoves(root, { adds = [] } = {}) {
  const config = loadConfig(root)
  const stays = ownerStays(root)
  const changed = []
  changed.byHand = []
  // The bulk route (set.ownerId) and the PATCH of an --assign table (ownerId): each has a marker of its own.
  const spots = [...(config.bulk ?? []).map((T) => ({ T, marker: 'owner-moves', ids: 'ids', owner: 'set.ownerId' })), ...Object.entries(config.entities ?? {}).filter(([, c]) => c.assign).map(([T]) => ({ T, marker: 'handover-moves', ids: '[id]', owner: 'rows[0].ownerId' }))]
  for (const { T, marker: name, ids, owner } of spots) {
    const rel = `app/api/${T}.ts`
    if (!existsSync(join(root, rel))) continue
    let text = readFileSync(join(root, rel), 'utf8')
    const marker = text.match(new RegExp(`^(\\s*)// crmrails:${T}-${name}$`, 'm'))
    if (!marker) continue
    const moves = missingMoves(config, T, ids, owner, text, adds, stays, (table, lost, lines) => changed.byHand.push(`${rel}: ${table} has no owner move at // crmrails:${T}-${name} (taken out, or written in a way crmrails does not read), so ${lost.join(', ')} below it got none; if ${table} should go with ${T} to a new owner, write there ${lines.join(' and ')}; else add '${table}' to OWNER_STAYS in app/rights.ts`))
    if (!moves.length) continue
    text = text.replace(marker[0], moves.map((m) => marker[1] + m.line).join('\n') + '\n' + marker[0])
    write(root, rel, addImport(addImport(text, '../db/schema', [...new Set(moves.map((m) => m.table))]), 'drizzle-orm', ['inArray', ...new Set(moves.flatMap((m) => m.orm ?? []))]))
    const tables = moves.map((m) => m.what)
    const had = changed.find((c) => c.file === rel)
    if (had) had.tables.push(...tables.filter((t) => !had.tables.includes(t)))
    else changed.push({ file: rel, tables })
  }
  return changed
}

/**
 * The lines missing at a marker of T's route: the charges of T's moved rows, and the moves of its followers that are in
 * the file already or in `adds`, each with the charges of its rows; a follower that does not move takes none below it.
 */
function missingMoves(config, T, idsExpr, owner, text, adds, stays, lostBelow) {
  const out = []
  const flat = squeeze(text)
  const has = (line) => text.includes(line) || flat.includes(squeeze(line))
  const charges = (table, ids) => {
    for (const m of chargeMoves(config, table, ids, owner)) if (!has(m.line)) out.push({ ...m, what: `payments of ${table}` })
  }
  charges(T, idsExpr)
  const walk = (plural, ids, seen) => {
    for (const f of followers(config, plural, stays)) {
      if (seen.has(f.table)) continue
      seen.add(f.table)
      const line = rowMove(f, ids, owner)
      const present = has(line)
      if (!present && !adds.includes(f.table)) {
        const lost = adds.filter((t) => t !== f.table && tablesBelow(config, f.table, stays).includes(t))
        if (lost.length) {
          const fIds = followerIds(f, ids)
          lostBelow(f.table, lost, [line, ...chargeMoves(config, f.table, fIds, owner).map((m) => m.line), ...followerMoves(config, f.table, stays, fIds, new Set([...seen, f.table]), owner, false).map((m) => m.line)])
        }
        continue
      }
      if (!present) out.push({ table: f.table, line, what: f.table })
      const below = followerIds(f, ids)
      charges(f.table, below)
      walk(f.table, below, seen)
    }
  }
  walk(T, idsExpr, new Set([T]))
  return out
}

/** A line without its spaces and line breaks: a move reformatted by hand is still the same move. */
const squeeze = (s) => s.replace(/\s+/g, '')

/** Every table that takes its owner from a row of `plural`, however far down. */
function tablesBelow(config, plural, stays, seen = new Set([plural])) {
  const out = []
  for (const f of followers(config, plural, stays)) {
    if (seen.has(f.table)) continue
    seen.add(f.table)
    out.push(f.table, ...tablesBelow(config, f.table, stays, seen))
  }
  return out
}

const rowMove = (m, idsExpr, owner) => `await tx.update(${m.table}).set({ ownerId: ${owner} }).where(inArray(${m.table}.${m.key}, ${idsExpr}))`
const followerIds = (m, idsExpr) => `tx.select({ id: ${m.table}.id }).from(${m.table}).where(inArray(${m.table}.${m.key}, ${idsExpr}))`

/**
 * Entities whose rows take their owner from a row of `plural` (crmrails.json ownerFrom): they move with it to a new owner,
 * unless OWNER_STAYS in app/rights.ts lists them (`stays`).
 */
function followers(config, plural, stays = []) {
  const out = []
  for (const [name, c] of Object.entries(config.entities ?? {})) {
    if (!c.ownerFrom || c.shared || stays.includes(name)) continue
    const field = c.fields.find((f) => f.key === c.ownerFrom)
    const parentKey = c.parent ? `${config.entities?.[c.parent]?.singular ?? singularOf(c.parent)}Id` : null
    const table = field?.ref ?? (parentKey === c.ownerFrom ? c.parent : null)
    if (table === plural) out.push({ table: name, key: c.ownerFrom })
  }
  // crmrails add invoices: documents belong to the owner of their customer, lines to the owner of their document.
  if (config.invoices?.customer === plural && !stays.includes('invoices')) out.push({ table: 'invoices', key: 'customerId' })
  if (config.invoices && plural === 'invoices' && !stays.includes('invoiceLines')) out.push({ table: 'invoiceLines', key: 'invoiceId' })
  return out
}

/**
 * The updates that move followers (and their followers) to the new owner: each picks its rows by the ids of the rows above it.
 * The charges of a payable table (crmrails.json "payments") go with their rows. Returns [{ table, line }]; a table met
 * twice (a loop of links) is moved once.
 */
function followerMoves(config, plural, stays = [], idsExpr = 'ids', seen = new Set([plural]), owner = 'set.ownerId', top = true) {
  const out = []
  if (top) out.push(...chargeMoves(config, plural, idsExpr, owner))
  for (const m of followers(config, plural, stays)) {
    if (seen.has(m.table)) continue
    seen.add(m.table)
    const ids = followerIds(m, idsExpr)
    out.push({ table: m.table, line: rowMove(m, idsExpr, owner) })
    out.push(...chargeMoves(config, m.table, ids, owner))
    out.push(...followerMoves(config, m.table, stays, ids, seen, owner, false))
  }
  return out
}

/** The charges (crmrails add payments) of the moved rows of a payable table go to the new owner with them. */
function chargeMoves(config, table, idsExpr, owner) {
  if (!config.payments?.[table]) return []
  return [{ table: 'payments', orm: ['and', 'eq'], line: `await tx.update(payments).set({ ownerId: ${owner} }).where(and(eq(payments.paidTable, '${table}'), inArray(payments.paidId, ${idsExpr})))` }]
}

function bulkRoutes(e, config, stays = []) {
  const T = e.plural
  const St = e.status
  const label = e.label ? `String(before.${e.label} ?? '#' + before.id)` : '`#${before.id}`'
  const labelRow = e.label ? `String(row.${e.label} ?? '#' + row.id)` : '`#${row.id}`'
  const hasSet = !!St || e.owned
  const files = e.fields.filter((f) => f.type === 'file')
  const moving = e.owned ? followerMoves(config, T, stays) : []
  const consts = []
  consts.push(`/** POST /bulk (crmrails add bulk): the rows ticked on the list page and what to do with them. */`)
  consts.push(`const bulkInput = z.object({`)
  consts.push(`  ids: z.array(z.number().int()).min(1).max(500),`)
  if (hasSet) {
    const sets = [...(St ? [`${St.key}: z.enum(${e.statusConst}).optional()`] : []), ...(e.owned ? ['ownerId: z.number().int().optional()'] : [])]
    consts.push(`  set: z.object({ ${sets.join(', ')} }).optional(),`)
  }
  consts.push(`  delete: z.literal(true).optional(),`)
  consts.push(`})`)
  const R = []
  R.push(`  // Bulk edit (crmrails add bulk): { ids, ${hasSet ? `set: { ${[...(St ? [St.key] : []), ...(e.owned ? ['ownerId'] : [])].join(', ')} } } or { ids, ` : ''}delete: true }. Every id must be a row`)
  R.push(`  // this user may change, or nothing changes (${e.owned ? '404' : '404, or 403 for a row someone else added'})${e.owned ? "; handing rows to another person needs 'reassign' in app/rights.ts (admins)" : ''}.`)
  R.push(`  // crmrails check calls it as another manager with manager A's ids.`)
  R.push(`  .post('/bulk', body(bulkInput), async (c) => {`)
  R.push(`    const user = c.get('user')`)
  R.push(`    const data = c.req.valid('json')`)
  R.push(`    const ids = [...new Set(data.ids)]`)
  if (hasSet) {
    R.push(`    const set = data.set ?? {}`)
    R.push(`    if (!data.delete && !Object.keys(set).length) throw new HTTPException(400, { message: 'nothing to change: send set or delete' })`)
  } else {
    R.push(`    if (!data.delete) throw new HTTPException(400, { message: 'nothing to change: send set or delete' })`)
  }
  if (e.owned) {
    R.push(`    if (set.ownerId !== undefined) {`)
    R.push(`      if (!can(user, '${T}', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`)
    R.push(`      await assertTeamMember(user, set.ownerId)`)
    R.push(`    }`)
  }
  R.push(`    const rows = await db.transaction(async (tx) => {`)
  const scope = e.owned ? `visibleTo(user, ${T}.ownerId)` : e.tenants ? `inOrg(user, ${T}.orgId)` : null
  R.push(`      const found = await tx.select().from(${T}).where(${scope ? `and(inArray(${T}.id, ids), ${scope})` : `inArray(${T}.id, ids)`})`)
  R.push(`      if (found.length !== ids.length) throw new HTTPException(404, { message: 'some of these rows are not yours or are gone; nothing was changed' })`)
  R.push(`      for (const before of found) {`)
  const one = e.owned ? `visibleRow(user, before.id)` : `eq(${T}.id, before.id)`
  // Shared rows: only the person who added one or an admin changes it (as editable() in the router does).
  if (!e.owned) R.push(`        if (user.role !== 'admin' && before.createdBy !== user.id) throw new HTTPException(403, { message: 'only the person who added it or an admin can change this' })`)
  R.push(`        if (data.delete) {`)
  R.push(`          await tx.delete(${T}).where(${one})`)
  R.push(`          await logActivity(user, '${e.singular}', before.id, 'deleted', ${label}, tx)`)
  R.push(`          continue`)
  R.push(`        }`)
  if (hasSet) {
    if (e.flow) R.push(`        checkMove(before.${St.key}, set.${St.key})`)
    R.push(`        const [row] = await tx.update(${T}).set(set).where(${one}).returning()`)
    R.push(`        if (!row) notFound('${words(e.singular)}')`)
    R.push(`        await logActivity(user, '${e.singular}', row.id, 'updated', ${labelRow} + changesOf(before, row, '${T}'), tx)`)
  }
  R.push(`      }`)
  if (e.owned) {
    R.push(`      // Rows that take their owner from a ${words(e.singular)} (crmrails.json ownerFrom) go with it to the new owner;`)
    R.push(`      // add entity puts the lines of a table made later at the marker.`)
    R.push(`      if (!data.delete && set.ownerId !== undefined) {`)
    for (const m of moving) R.push(`        ${m.line}`)
    R.push(`        // crmrails:${T}-owner-moves`)
    R.push(`      }`)
  }
  R.push(`      return found`)
  R.push(`    })`)
  if (files.length) {
    R.push(`    // Files of deleted rows go once the rows are gone.`)
    R.push(`    if (data.delete) {`)
    R.push(`      for (const row of rows) {`)
    for (const f of files) R.push(f.many ? `        for (const file of row.${f.key} ?? []) removeStored(file.path)` : `        if (row.${f.key}) removeStored(row.${f.key}.path)`)
    R.push(`      }`)
    R.push(`    }`)
  }
  R.push(`    return c.json({ ok: true, changed: rows.length })`)
  R.push(`  })`)
  const imports = [
    ['drizzle-orm', ['and', 'eq', 'inArray']],
    ['hono/http-exception', ['HTTPException']],
    ['./_validate', ['body']],
    ['../db/schema', [...(St ? [e.statusConst] : []), ...new Set(moving.map((m) => m.table))]],
    ['./_owned', ['notFound', ...(e.owned ? ['visibleTo'] : e.tenants ? ['inOrg'] : [])]],
    ['./_activity', ['changesOf', 'logActivity']],
    ...(e.owned ? [['./_team', ['assertTeamMember']], ['./_rights', ['can']]] : []),
  ]
  return { routes: R, consts, imports }
}

function bulkTest(e, moving = []) {
  const T = e.plural
  const St = e.status
  const owner = e.owned ? 'ownerId' : 'createdBy'
  const L = []
  L.push(`// Bulk edit of ${words(T)} (crmrails add bulk): POST /${T}/bulk changes every ticked row or none.`)
  L.push(`import { expect, test } from 'bun:test'`)
  L.push(`import { ${[T, ...(St ? [e.statusConst, ...(e.flow ? [`${e.statusConst}_FLOW`] : [])] : []), ...moving.map((m) => m.table)].join(', ')} } from '../db/schema'`)
  L.push(`import { as, seed } from './harness'`)
  if (St && St.values.length > 1) {
    L.push('')
    L.push(`test('a manager changes the ${words(St.name)} of own ${words(T)} in one go', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const rows = [seed(${T}, { ${owner}: a.user.id }), seed(${T}, { ${owner}: a.user.id })]`)
    L.push(e.flow ? `  const to = ${e.statusConst}_FLOW[${e.statusConst}[0]][0] ?? ${e.statusConst}[0]` : `  const to = ${e.statusConst}[1]`)
    L.push(`  const res = await a.request('POST', '/${T}/bulk', { ids: rows.map((r) => r.id), set: { ${St.key}: to } })`)
    L.push(`  expect(res.status).toBe(200)`)
    L.push(`  for (const r of rows) expect((await a.request('GET', \`/${T}/\${r.id}\`)).body.${St.key}).toBe(to)`)
    L.push(`})`)
    if (e.flow) {
      L.push('')
      L.push(`test('a move ${e.statusConst}_FLOW does not allow fails the whole batch (409)', async () => {`)
      L.push(`  const a = as('manager')`)
      L.push(`  const refused = ${e.statusConst}.find((v) => v !== ${e.statusConst}[0] && !${e.statusConst}_FLOW[${e.statusConst}[0]].includes(v))`)
      L.push(`  if (!refused) return`)
      L.push(`  const row = seed(${T}, { ${owner}: a.user.id })`)
      L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [row.id], set: { ${St.key}: refused } })).status).toBe(409)`)
      L.push(`  expect((await a.request('GET', \`/${T}/\${row.id}\`)).body.${St.key}).toBe(${e.statusConst}[0])`)
      L.push(`})`)
    }
  }
  L.push('')
  if (e.owned) {
    L.push(`test("a batch with another manager's row changes nothing (404), and that row stays theirs", async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const b = as('manager')`)
    L.push(`  const mine = seed(${T}, { ownerId: a.user.id })`)
    L.push(`  const theirs = seed(${T}, { ownerId: b.user.id })`)
    L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [mine.id, theirs.id], delete: true })).status).toBe(404)`)
    if (St && St.values.length > 1) L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [theirs.id], set: { ${St.key}: ${e.statusConst}[1] } })).status).toBe(404)`)
    L.push(`  expect((await a.request('GET', \`/${T}/\${mine.id}\`)).status).toBe(200)`)
    L.push(`  expect((await b.request('GET', \`/${T}/\${theirs.id}\`)).body.${St ? St.key : 'id'}).toBe(${St ? `${e.statusConst}[0]` : 'theirs.id'})`)
    L.push(`})`)
    L.push('')
    // An --assign table: managers have reassign on it in app/rights.ts (they give tasks to colleagues); other tables: admins only.
    const managers = !!e.config?.assign
    L.push(managers ? `test('a manager (reassign on ${words(T)} in app/rights.ts) and an admin hand ${words(T)} to another person; they are then that person\\'s', async () => {` : `test('only an admin hands ${words(T)} to another person; they are then that person\\'s', async () => {`)
    L.push(`  const admin = as('admin')`)
    L.push(`  const a = as('manager')`)
    L.push(`  const b = as('manager')`)
    L.push(`  const row = seed(${T}, { ownerId: a.user.id })`)
    if (managers) L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [seed(${T}, { ownerId: a.user.id }).id], set: { ownerId: b.user.id } })).status).toBe(200)`)
    else L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [row.id], set: { ownerId: b.user.id } })).status).toBe(403)`)
    L.push(`  expect((await admin.request('POST', '/${T}/bulk', { ids: [row.id], set: { ownerId: 999999 } })).status).toBe(404)`)
    L.push(`  expect((await admin.request('POST', '/${T}/bulk', { ids: [row.id], set: { ownerId: b.user.id } })).status).toBe(200)`)
    L.push(`  expect((await b.request('GET', \`/${T}/\${row.id}\`)).status).toBe(200)`)
    L.push(`  expect((await a.request('GET', \`/${T}/\${row.id}\`)).status).toBe(404)`)
    L.push(`})`)
    for (const m of moving) {
      L.push('')
      L.push(`test('the ${words(m.table)} of a ${words(e.singular)} handed over go with it to the new owner', async () => {`)
      L.push(`  const admin = as('admin')`)
      L.push(`  const a = as('manager')`)
      L.push(`  const b = as('manager')`)
      L.push(`  const row = seed(${T}, { ownerId: a.user.id })`)
      L.push(`  const child = seed(${m.table}, { ownerId: a.user.id, ${m.key}: row.id })`)
      L.push(`  expect((await admin.request('POST', '/${T}/bulk', { ids: [row.id], set: { ownerId: b.user.id } })).status).toBe(200)`)
      L.push(`  expect((await b.request('GET', \`/${m.table}/\${child.id}\`)).status).toBe(200)`)
      L.push(`  expect((await a.request('GET', \`/${m.table}/\${child.id}\`)).status).toBe(404)`)
      L.push(`})`)
    }
  } else {
    L.push(`test('rows someone else added are refused (403) and nothing changes', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const b = as('manager')`)
    L.push(`  const mine = seed(${T}, { createdBy: a.user.id })`)
    L.push(`  const theirs = seed(${T}, { createdBy: b.user.id })`)
    L.push(`  expect((await a.request('POST', '/${T}/bulk', { ids: [mine.id, theirs.id], delete: true })).status).toBe(403)`)
    L.push(`  expect((await a.request('GET', \`/${T}/\${mine.id}\`)).status).toBe(200)`)
    L.push(`  expect((await a.request('GET', \`/${T}/\${theirs.id}\`)).status).toBe(200)`)
    L.push(`})`)
  }
  L.push('')
  L.push(`test('a manager deletes own ${words(T)} in one go', async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const rows = [seed(${T}, { ${owner}: a.user.id }), seed(${T}, { ${owner}: a.user.id })]`)
  L.push(`  const res = await a.request('POST', '/${T}/bulk', { ids: rows.map((r) => r.id), delete: true })`)
  L.push(`  expect(res.body).toEqual({ ok: true, changed: 2 })`)
  L.push(`  for (const r of rows) expect((await a.request('GET', \`/${T}/\${r.id}\`)).status).toBe(404)`)
  L.push(`})`)
  return L.join('\n') + '\n'
}

export async function addBulk(argv, { root = findRoot(), snapshot = true, quiet = false, report = null } = {}) {
  const o = readArgs(argv, [], usage.bulk)
  if (!o.args.length) throw new Error(usage.bulk)
  const config = loadConfig(root)
  const list = o.args.map((p) => entityOf(root, config, p, usage.bulk))
  for (const e of list) {
    if (e.ledger) throw new Error(`${e.plural} is a ledger: its rows are never changed or deleted, so there is nothing to do in bulk`)
    const api = read(root, e.api, '')
    if (api.includes(`.post('/bulk'`)) throw new Error(`${e.api} already has POST /bulk`)
    if (e.owned && !api.includes('const visibleRow = ')) throw byHand(e.api, 'visibleRow()', 'it is what the bulk route filters by; add the route by hand (crmrails help crm)')
    if (!e.owned && !api.includes('function editable(')) throw byHand(e.api, 'editable()', 'it is what the bulk route checks each row with; add the route by hand (crmrails help crm)')
    const page = read(root, e.list, null)
    if (page === null || !page.includes('  const [form, setForm] = useState(empty)\n') || !/\n +<ErrorText error=\{rows\.error/.test(page)) throw byHand(e.list, 'generated list (useState(empty), <ErrorText error={rows.error…)', 'add the checkboxes and <BulkBar> by hand')
  }
  const snap = snapshot ? takeSnapshot(root, `before add bulk ${o.args.join(' ')}`) : null
  ensureChangesOf(root)
  const written = []
  if (list.some((e) => e.owned) && ensureTeamFile(root)) written.push('app/api/_team.ts')
  written.push(...ensureUi(root, 'BulkBar'))
  for (const e of list) {
    addRoutes(root, e, bulkRoutes(e, config, ownerStays(root)))
    let page = read(root, e.list, '')
    const St = e.status
    const sets = [...(St ? [`${St.key}?: ${statusType(e)}`] : []), ...(e.owned ? ['ownerId?: number'] : [])]
    const state = [
      `  const [picked, setPicked] = useState<number[]>([])`,
      `  const tick = (id: number) => setPicked(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id])`,
      `  const bulk = useAction(async (change: { ${sets.length ? `set?: { ${sets.join('; ')} }; ` : ''}delete?: true }) => {`,
      `    await call(client.api.${e.plural}.bulk.$post({ json: { ids: picked, ...change } }))`,
      `    setPicked([])`,
      `    rows.reload()`,
      `  })`,
    ]
    page = page.replace('  const [form, setForm] = useState(empty)\n', `  const [form, setForm] = useState(empty)\n${state.join('\n')}\n`)
    const owners = e.owned && page.includes('const me = useUser()') && page.includes('const usersList = ')
    const err = page.match(/\n( +)<ErrorText error=\{rows\.error/)
    const pad = err[1]
    const bar = [`<BulkBar`, `  count={picked.length}`]
    if (St) bar.push(`  statuses={${e.statusConst}.map((v) => ({ value: v, label: t(v) }))}`, `  onStatus={(v) => bulk.run({ set: { ${St.key}: v as ${statusType(e)} } })}`)
    if (owners) bar.push(`  owners={me.role === 'admin' ? (usersList.data ?? []).map((u) => ({ value: u.id, label: u.name })) : undefined}`, `  onOwner={(id) => bulk.run({ set: { ownerId: id } })}`)
    bar.push(`  onAll={() => setPicked((rows.data?.rows ?? []).map((r) => r.id))}`, `  onClear={() => setPicked([])}`, `  onDelete={() => bulk.run({ delete: true })}`, `  error={bulk.error}`, `  busy={bulk.busy}`, `/>`)
    const errAt = err.index + 1
    page = page.slice(0, errAt) + bar.map((l) => pad + l).join('\n') + '\n' + page.slice(errAt)
    // In the list page's own component (not the tabs below it): a card of the board, or the first column of the table
    // (crmrails writes the table's props, then columns={[).
    const start = Math.max(0, page.indexOf(`export function ${e.list.split("/").pop().replace(".tsx", "")}()`))
    const end = page.indexOf('\nexport function', start + 1)
    let main = page.slice(start, end < 0 ? page.length : end)
    const card = main.match(/\n( +)<div key=\{r\.id\} className="(?:cr-kcard|kanban-card)"[^\n]*\n/)
    const table = main.match(/\n( +)<Table\n(?:\1  [^\n]*\n)*?\1  columns=\{\[\n/)
    if (card) main = main.replace(card[0], `${card[0]}${card[1]}  <input type="checkbox" aria-label={t('Select')} checked={picked.includes(r.id)} onChange={() => tick(r.id)} />\n`)
    else if (table) main = main.replace(table[0], `${table[0]}${table[1]}    { key: 'pick', title: '', render: (r) => <input type="checkbox" aria-label={t('Select')} checked={picked.includes(r.id)} onChange={() => tick(r.id)} /> },\n`)
    page = page.slice(0, start) + main + (end < 0 ? '' : page.slice(end))
    page = addImport(page, '../BulkBar', ['BulkBar'])
    if (St) page = addImport(page, `../../db/${e.plural}`, [e.statusConst])
    page = addImport(page, '../kit', ['useAction'])
    write(root, e.list, page)
    const test = `app/test/${e.plural}-bulk.test.ts`
    write(root, test, bulkTest(e, e.owned ? followers(config, e.plural, ownerStays(root)) : []))
    written.push(test)
  }
  ensureTexts(root, BULK_RU)
  const fresh = loadConfig(root)
  fresh.bulk = [...new Set([...(fresh.bulk ?? []), ...list.map((e) => e.plural)])]
  saveConfig(root, fresh)
  const out = [`added bulk edit to ${list.map((e) => `/#/${e.plural}`).join(', ')}: tick rows, then change ${list.some((e) => e.status) ? 'the status, ' : ''}the owner (admins) or delete them`]
  out.push(`  api    ${list.map((e) => `POST /api/${e.plural}/bulk`).join(', ')} { ids, set: { <status>, ownerId } } | { ids, delete: true }: every row or none (404 when one is not theirs to change)`)
  out.push(`  files  ${written.join(' ')} (routes in ${list.map((e) => e.api).join(' ')})`)
  if (snap) out.push(`snapshot: ${snap}`)
  return finish(out, { quiet, report })
}

// ---------------------------------------------------------------------------- add comments

const COMMENTS_RU = ['Comments and history', 'Write a comment', 'Comment', 'No comments or changes yet', 'comment', 'only the author or an admin can delete a comment', 'created', 'updated', 'deleted']

function commentsDb(e, tenants) {
  const C = `${e.singular}Comments`
  const sql = `${snake(e.singular)}_comments`
  const L = []
  L.push(`// Comments on ${words(e.plural)}: generated by \`crmrails add comments ${e.plural}\`. A comment is seen by whoever may see its`)
  L.push(`// ${words(e.singular)}; only its author or an admin deletes it. The record page shows them with the ${words(e.singular)}'s history.`)
  L.push(`// crmrails check plants a comment on manager A's ${words(e.singular)} and fails if another manager reads it:`)
  L.push(`// crmrails:comments: ${C}.${e.singular}Id`)
  L.push(`import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'`)
  L.push(`import { ${tenants ? 'organizations, users' : 'users'} } from './auth'`)
  L.push(`import { ${e.plural} } from './${e.plural}'`)
  L.push('')
  L.push(`export const ${C} = sqliteTable(`)
  L.push(`  '${sql}',`)
  L.push(`  {`)
  L.push(`    id: integer('id').primaryKey({ autoIncrement: true }),`)
  L.push(`    // Deleting the ${words(e.singular)} deletes its comments.`)
  L.push(`    ${e.singular}Id: integer('${snake(e.singular)}_id')`)
  L.push(`      .notNull()`)
  L.push(`      .references(() => ${e.plural}.id, { onDelete: 'cascade' }),`)
  L.push(`    body: text('body').notNull(),`)
  L.push(`    // The author (crmrails import maps it like an owner: "createdBy": { "path": "author_id", "users": … }).`)
  L.push(`    createdBy: integer('created_by')`)
  L.push(`      .notNull()`)
  L.push(`      .references(() => users.id),`)
  if (tenants) L.push(`    orgId: integer('org_id')`, `      .notNull()`, `      .references(() => organizations.id),`)
  L.push(`    ${EXTERNAL_COMMENT}`)
  for (const c of EXTERNAL_COLUMNS) L.push(`    ${c}`)
  L.push(`    createdAt: integer('created_at', { mode: 'timestamp' })`)
  L.push(`      .notNull()`)
  L.push(`      .$defaultFn(() => new Date()),`)
  L.push(`  },`)
  L.push(`  (t) => [index('${sql}_${snake(e.singular)}').on(t.${e.singular}Id), ${externalIndex(sql, tenants)}],`)
  L.push(`)`)
  return L.join('\n') + '\n'
}

function commentRoutes(e) {
  const T = e.plural
  const C = `${e.singular}Comments`
  const K = `${e.singular}Id`
  const visible = e.owned ? `visibleRow(user, id)` : e.tenants ? `orgRow(user, id)` : `eq(${T}.id, id)`
  const see = [`    if (!(await db.select({ id: ${T}.id }).from(${T}).where(${visible})).length) notFound('${words(e.singular)}')`]
  const head = [`    const user = c.get('user')`, `    const id = Number(c.req.param('id'))`]
  const R = []
  R.push(`  // Comments and history of one ${words(e.singular)} (crmrails add comments): only for whoever may see it.`)
  R.push(`  .get('/:id/timeline', async (c) => {`)
  R.push(...head, ...see)
  R.push(`    const comments = await db`)
  R.push(`      .select({ id: ${C}.id, at: ${C}.createdAt, body: ${C}.body, by: ${C}.createdBy, who: users.name })`)
  R.push(`      .from(${C})`)
  R.push(`      .leftJoin(users, eq(users.id, ${C}.createdBy))`)
  R.push(`      .where(eq(${C}.${K}, id))`)
  R.push(`    // Every change to the ${words(e.singular)}, by anyone (the activity log page shows a manager only their own actions).`)
  R.push(`    const changes = await db`)
  R.push(`      .select({ id: activities.id, at: activities.createdAt, action: activities.action, summary: activities.summary, by: activities.userId, who: users.name })`)
  R.push(`      .from(activities)`)
  R.push(`      .leftJoin(users, eq(users.id, activities.userId))`)
  R.push(`      .where(and(eq(activities.entity, '${e.singular}'), eq(activities.entityId, id)))`)
  R.push(`      .orderBy(desc(activities.id))`)
  R.push(`      .limit(200)`)
  R.push(`    const items = [`)
  R.push(`      ...comments.map((n) => ({ key: \`c\${n.id}\`, kind: 'comment' as const, commentId: n.id as number | null, at: n.at, who: n.who, text: n.body, removable: n.by === user.id || user.role === 'admin' })),`)
  R.push(`      // Parts of a line only some readers may see (an amount, an e-mail: onlyFor in ./_events), as this reader's rights allow.`)
  R.push(`      ...changes.map((a) => ({ key: \`a\${a.id}\`, kind: a.action, commentId: null, at: a.at, who: a.who, text: forReader(user, a.summary, a.by), removable: false })),`)
  R.push(`    ].sort((x, y) => y.at.getTime() - x.at.getTime())`)
  R.push(`    return c.json({ items })`)
  R.push(`  })`)
  R.push(`  .post('/:id/comments', body(commentInput), async (c) => {`)
  R.push(...head, ...see)
  R.push(`    const [row] = await db`)
  R.push(`      .insert(${C})`)
  R.push(`      .values({ ${K}: id, body: c.req.valid('json').body, createdBy: user.id${e.tenants ? ', orgId: user.orgId' : ''} })`)
  R.push(`      .returning()`)
  R.push(`    return c.json(row)`)
  R.push(`  })`)
  R.push(`  .delete('/:id/comments/:commentId', async (c) => {`)
  R.push(...head, ...see)
  R.push(`    const [comment] = await db`)
  R.push(`      .select()`)
  R.push(`      .from(${C})`)
  R.push(`      .where(and(eq(${C}.id, Number(c.req.param('commentId'))), eq(${C}.${K}, id)))`)
  R.push(`    if (!comment) notFound('comment')`)
  R.push(`    if (user.role !== 'admin' && comment.createdBy !== user.id) throw new HTTPException(403, { message: 'only the author or an admin can delete a comment' })`)
  R.push(`    await db.delete(${C}).where(eq(${C}.id, comment.id))`)
  R.push(`    return c.json({ ok: true })`)
  R.push(`  })`)
  const consts = [`/** A comment (crmrails add comments). */`, `const commentInput = z.object({ body: z.string().trim().min(1).max(5000) })`]
  const imports = [
    ['drizzle-orm', ['and', 'desc', 'eq']],
    ['hono/http-exception', ['HTTPException']],
    ['./_validate', ['body']],
    ['../db/schema', [C, 'activities', 'users']],
    ['./_owned', ['notFound']],
    ['./_events', ['forReader']],
  ]
  return { routes: R, consts, imports }
}

function commentsTest(e) {
  const T = e.plural
  const owner = e.owned ? 'ownerId' : 'createdBy'
  const url = (who) => `\`/${T}/\${${who}.id}`
  const L = []
  L.push(`// Comments and history of ${words(T)} (crmrails add comments): who may read, write and delete them.`)
  L.push(`import { expect, test } from 'bun:test'`)
  L.push(`import { ${T} } from '../db/schema'`)
  L.push(`import { as, seed } from './harness'`)
  L.push('')
  L.push(`type Item = { kind: string; commentId: number | null; text: string; removable: boolean; who: string | null }`)
  L.push('')
  L.push(`test('comments of a ${words(e.singular)}: ${e.owned ? 'its manager writes and reads them, another manager gets 404' : 'everyone signed in reads them, only the author or an admin deletes one'}', async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const b = as('manager')`)
  L.push(`  const admin = as('admin')`)
  L.push(`  const row = seed(${T}, { ${owner}: a.user.id })`)
  L.push(`  const mine = await a.request('POST', ${url('row')}/comments\`, { body: 'Called, they will think it over' })`)
  L.push(`  expect(mine.status).toBe(200)`)
  L.push(`  const items: Item[] = (await a.request('GET', ${url('row')}/timeline\`)).body.items`)
  L.push(`  expect(items.some((i) => i.kind === 'comment' && i.text === 'Called, they will think it over' && i.removable)).toBe(true)`)
  if (e.owned) {
    L.push(`  expect((await b.request('GET', ${url('row')}/timeline\`)).status).toBe(404)`)
    L.push(`  expect((await b.request('POST', ${url('row')}/comments\`, { body: 'Sneaky' })).status).toBe(404)`)
    L.push(`  expect((await b.request('DELETE', ${url('row')}/comments/\${mine.body.id}\`)).status).toBe(404)`)
  } else {
    L.push(`  expect((await b.request('GET', ${url('row')}/timeline\`)).status).toBe(200)`)
    L.push(`  expect((await b.request('DELETE', ${url('row')}/comments/\${mine.body.id}\`)).status).toBe(403)`)
  }
  L.push(`  // An admin's comment shows to the manager, who cannot delete it; the admin deletes the manager's.`)
  L.push(`  const theirs = await admin.request('POST', ${url('row')}/comments\`, { body: 'Push for Friday' })`)
  L.push(`  const seen: Item[] = (await a.request('GET', ${url('row')}/timeline\`)).body.items`)
  L.push(`  expect(seen.find((i) => i.commentId === theirs.body.id)?.removable).toBe(false)`)
  L.push(`  expect((await a.request('DELETE', ${url('row')}/comments/\${theirs.body.id}\`)).status).toBe(403)`)
  L.push(`  expect((await admin.request('DELETE', ${url('row')}/comments/\${mine.body.id}\`)).status).toBe(200)`)
  L.push(`  expect((await a.request('GET', ${url('row')}/timeline\`)).body.items.some((i: Item) => i.commentId === mine.body.id)).toBe(false)`)
  L.push(`})`)
  const text = e.fields.find((f) => f.key === e.label && f.type === 'text')
  if (text) {
    L.push('')
    L.push(`test("the history shows who changed what, an admin's edits included", async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const admin = as('admin', ${e.tenants ? `{ name: 'Boss' }` : `'Boss'`})`)
    L.push(`  const row = seed(${T}, { ${owner}: a.user.id })`)
    L.push(`  expect((await admin.request('PATCH', ${url('row')}\`, { ${text.key}: 'Renamed by the boss' })).status).toBe(200)`)
    L.push(`  const items: Item[] = (await a.request('GET', ${url('row')}/timeline\`)).body.items`)
    L.push(`  const change = items.find((i) => i.kind === 'updated')`)
    L.push(`  expect(change?.who).toBe('Boss')`)
    L.push(`  expect(change?.text).toContain('Renamed by the boss')`)
    L.push(`})`)
  }
  return L.join('\n') + '\n'
}

export async function addComments(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false, report = null } = {}) {
  const o = readArgs(argv, [], usage.comments)
  if (!o.args.length) throw new Error(usage.comments)
  const config = loadConfig(root)
  if (!existsSync(join(root, 'app', 'api', '_activity.ts'))) throw new Error('comments show with the activity log (app/api/_activity.ts), which comes with the first crmrails add entity; this app does not have it')
  const list = o.args.map((p) => entityOf(root, config, p, usage.comments))
  const historyLine = (e) => `  const history = useQuery(() => call(client.api.activity.$get({ query: { entity: '${e.singular}', entityId: id } })), [id])\n`
  for (const e of list) {
    const C = `${e.singular}Comments`
    if (existsSync(join(root, 'app', 'db', `${C}.ts`))) throw new Error(`app/db/${C}.ts already exists: ${e.plural} has comments`)
    if (e.shared && e.tenants && !read(root, e.api, '').includes('const orgRow = ')) throw byHand(e.api, 'orgRow()', 'add the comment routes by hand (crmrails help crm)')
    const card = read(root, e.card, null)
    if (card === null || !card.includes(historyLine(e)) || !card.includes(HISTORY_TAB)) throw byHand(e.card, 'generated History tab', `show the timeline by hand: <Timeline> from '../Timeline' with GET /api/${e.plural}/:id/timeline`)
  }
  const snap = snapshot ? takeSnapshot(root, `before add comments ${o.args.join(' ')}`) : null
  const written = [...ensureUi(root, 'Timeline')]
  for (const e of list) {
    const C = `${e.singular}Comments`
    write(root, `app/db/${C}.ts`, commentsDb(e, e.tenants))
    insertAtMarker(root, { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${C}'` })
    addRoutes(root, e, commentRoutes(e))
    let card = read(root, e.card, '')
    const api = `client.api.${e.plural}[':id']`
    card = card.replace(
      historyLine(e),
      [
        `  // Comments and history (crmrails add comments): history.reload() after a save shows the change at once.`,
        `  const history = useQuery(() => call(${api}.timeline.$get({ param: { id } })), [id])`,
        `  const comment = useAction(async (text: string) => {`,
        `    await call(${api}.comments.$post({ param: { id }, json: { body: text } }))`,
        `    history.reload()`,
        `  })`,
        `  const uncomment = useAction(async (commentId: number) => {`,
        `    await call(${api}.comments[':commentId'].$delete({ param: { id, commentId: String(commentId) } }))`,
        `    history.reload()`,
        `  })`,
      ].join('\n') + '\n',
    )
    card = card.replace(
      HISTORY_TAB,
      [
        `            {`,
        `              key: 'history',`,
        `              title: t('Comments and history'),`,
        `              content: <Timeline items={history.data?.items} error={history.error ?? comment.error ?? uncomment.error} busy={comment.busy} onAdd={comment.run} onRemove={uncomment.run} />,`,
        `            },`,
      ].join('\n'),
    )
    card = addImport(addImport(card, '../kit', ['useAction']), '../Timeline', ['Timeline'])
    write(root, e.card, card)
    const test = `app/test/${e.plural}-comments.test.ts`
    write(root, test, commentsTest(e))
    written.push(`app/db/${C}.ts`, test)
  }
  ensureTexts(root, COMMENTS_RU)
  const fresh = loadConfig(root)
  fresh.comments = [...new Set([...(fresh.comments ?? []), ...list.map((e) => e.plural)])]
  saveConfig(root, fresh)
  const out = [`added comments and history to ${list.map((e) => `/#/${e.plural}/:id`).join(', ')}: a Comments and history tab (every change to the record, by anyone, and the comments)`]
  out.push(`  api    ${list.map((e) => `GET /api/${e.plural}/:id/timeline, POST /api/${e.plural}/:id/comments { body }, DELETE /api/${e.plural}/:id/comments/:commentId`).join('; ')}`)
  out.push(`  rules  only whoever may see the record reads or writes its comments; the author or an admin deletes one; crmrails import fills ${list.map((e) => `${e.singular}Comments`).join(', ')} (crmrails help crm)`)
  out.push(`  files  ${written.join(' ')}`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (migrate) out.push(migrateLine(root))
  return finish(out, { quiet, report })
}

// ---------------------------------------------------------------------------- add tasks

const TASKS_RU = ['Tasks', 'Task', 'task', 'Title', 'Due', 'Notes', 'open', 'done', 'My tasks', 'Overdue', 'Due today', 'Nothing due', 'Done', 'New task', 'Assignee', 'Me', 'user', 'A task for you: {title}', '{who} gave you a task: {title}, due {due}']

function myTasksPage(on, config) {
  const L = []
  L.push(`// My tasks, and the tasks of a record (a tab on its page). Generated by \`crmrails add tasks --on ${on.map((x) => x.plural).join(',')}\`.`)
  L.push(`// A task belongs to its assignee (ownerId): a manager sees the tasks assigned to them, admins see all.`)
  L.push(`import { useState, type FormEvent } from 'react'`)
  L.push(`import { client, call } from '../api'`)
  L.push(`import { useUser } from '../App'`)
  L.push(`import { Button, ErrorText, Field, Icon, Input, PageHeader, Select, SummaryCard, Table, dateTime, fromLocalInput, link, useAction, useQuery } from '../kit'`)
  L.push(`import { t } from '../../i18n'`)
  L.push('')
  L.push(`const emptyTask = { title: '', due: '', ownerId: '' }`)
  L.push('')
  L.push(`/** Open tasks of the signed-in person that are due by the end of today: overdue ones first, then today's. */`)
  L.push(`export function MyTasks() {`)
  L.push(`  const me = useUser()`)
  L.push(`  const end = new Date()`)
  L.push(`  end.setHours(23, 59, 59, 999)`)
  L.push(`  const due = useQuery(() => call(client.api.tasks.$get({ query: { ownerId: String(me.id), status: 'open', dueTo: end.toISOString(), limit: '500' } })), [me.id])`)
  L.push(`  const done = useAction(async (id: number) => {`)
  L.push(`    await call(client.api.tasks[':id'].$patch({ param: { id: String(id) }, json: { status: 'done' } }))`)
  L.push(`    due.reload()`)
  L.push(`  })`)
  L.push(`  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime()`)
  L.push(`  const rows = due.data?.rows`)
  L.push(`  const part = (late: boolean) => rows?.filter((r) => new Date(r.due).getTime() < start === late)`)
  L.push(`  const table = (list: typeof rows) => (`)
  L.push(`    <Table`)
  L.push(`      rows={list}`)
  L.push(`      empty={t('Nothing due')}`)
  L.push(`      columns={[`)
  L.push(`        { key: 'title', title: t('Title'), render: (r) => <a href={link('/tasks/:id', { id: r.id })}>{r.title}</a> },`)
  L.push(`        { key: 'due', title: t('Due'), render: (r) => dateTime(r.due) },`)
  for (const x of on) {
    const name = x.label ? `r.${x.singular}Name ?? '#' + r.${x.singular}Id` : `'#' + r.${x.singular}Id`
    L.push(`        { key: '${x.singular}', title: ${x.title}, render: (r) => (r.${x.singular}Id == null ? '' : <a href={link('/${x.plural}/:id', { id: r.${x.singular}Id })}>{${name}}</a>) },`)
  }
  L.push(`        {`)
  L.push(`          key: 'done',`)
  L.push(`          title: '',`)
  L.push(`          render: (r) => (`)
  L.push(`            <Button variant="secondary" size="sm" icon="check" disabled={done.busy} onClick={() => done.run(r.id)}>`)
  L.push(`              {t('Done')}`)
  L.push(`            </Button>`)
  L.push(`          ),`)
  L.push(`        },`)
  L.push(`      ]}`)
  L.push(`    />`)
  L.push(`  )`)
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  L.push(`      <PageHeader`)
  L.push(`        title={t('My tasks')}`)
  L.push(`        actions={`)
  L.push(`          <a className="cr-btn" href={link('/tasks-calendar')}>`)
  L.push(`            <Icon name="calendar" />`)
  L.push(`            {t('Calendar')}`)
  L.push(`          </a>`)
  L.push(`        }`)
  L.push(`      />`)
  L.push(`      <ErrorText error={due.error ?? done.error} />`)
  L.push(`      <section className="cr-section">`)
  L.push(`        <h2 className="cr-h2">{t('Overdue')}</h2>`)
  L.push(`        {table(part(true))}`)
  L.push(`      </section>`)
  L.push(`      <section className="cr-section">`)
  L.push(`        <h2 className="cr-h2">{t('Due today')}</h2>`)
  L.push(`        {table(part(false))}`)
  L.push(`      </section>`)
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  L.push('')
  L.push(`/** The home page's card (app/ui/pages/Home.tsx): how many of this person's open tasks are overdue and due today. */`)
  L.push(`export function TasksHome() {`)
  L.push(`  const me = useUser()`)
  L.push(`  const end = new Date()`)
  L.push(`  end.setHours(23, 59, 59, 999)`)
  L.push(`  const due = useQuery(() => call(client.api.tasks.$get({ query: { ownerId: String(me.id), status: 'open', dueTo: end.toISOString(), limit: '500' } })), [me.id])`)
  L.push(`  const start = new Date(end.getFullYear(), end.getMonth(), end.getDate()).getTime()`)
  L.push(`  const late = due.data?.rows.filter((r) => new Date(r.due).getTime() < start).length`)
  L.push(`  return (`)
  L.push(`    <SummaryCard`)
  L.push(`      title={t('My tasks')}`)
  L.push(`      icon="clipboard-list"`)
  L.push(`      error={due.error}`)
  L.push(`      items={[`)
  L.push(`        { label: t('Overdue'), value: late, href: link('/my-tasks'), bad: !!late },`)
  L.push(`        { label: t('Due today'), value: due.data && due.data.rows.length - (late ?? 0), href: link('/my-tasks') },`)
  L.push(`      ]}`)
  L.push(`    />`)
  L.push(`  )`)
  L.push(`}`)
  for (const x of on) {
    const K = `${x.singular}Id`
    L.push('')
    L.push(`/** The tasks of one ${words(x.singular)} that this person may see, and a form for a new one: a tab on its page. */`)
    L.push(`export function TasksOf${pascal(x.singular)}({ ${K} }: { ${K}: number }) {`)
    L.push(`  const rows = useQuery(() => call(client.api.tasks.$get({ query: { ${K}: String(${K}), limit: '200' } })), [${K}])`)
    L.push(`  const team = useQuery(() => call(client.api.users.names.$get()))`)
    L.push(`  const [form, setForm] = useState(emptyTask)`)
    L.push(`  const add = useAction(async () => {`)
    L.push(`    await call(client.api.tasks.$post({ json: { title: form.title, due: fromLocalInput(form.due), ${K}, ownerId: form.ownerId ? Number(form.ownerId) : undefined } }))`)
    L.push(`    setForm(emptyTask)`)
    L.push(`    rows.reload()`)
    L.push(`  })`)
    L.push(`  const flip = useAction(async (id: number, status: 'open' | 'done') => {`)
    L.push(`    await call(client.api.tasks[':id'].$patch({ param: { id: String(id) }, json: { status } }))`)
    L.push(`    rows.reload()`)
    L.push(`  })`)
    L.push(`  const submit = (e: FormEvent) => {`)
    L.push(`    e.preventDefault()`)
    L.push(`    add.run()`)
    L.push(`  }`)
    L.push(`  const set = (k: keyof typeof emptyTask) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })`)
    L.push(`  return (`)
    L.push(`    <div className="cr-stack">`)
    L.push(`      <ErrorText error={rows.error ?? flip.error} />`)
    L.push(`      <Table`)
    L.push(`        rows={rows.data?.rows}`)
    L.push(`        columns={[`)
    L.push(`          { key: 'done', title: t('Done'), render: (r) => <input type="checkbox" checked={r.status === 'done'} onChange={() => flip.run(r.id, r.status === 'done' ? 'open' : 'done')} /> },`)
    L.push(`          { key: 'title', title: t('Title'), render: (r) => <a href={link('/tasks/:id', { id: r.id })}>{r.title}</a> },`)
    L.push(`          { key: 'due', title: t('Due'), render: (r) => dateTime(r.due) },`)
    L.push(`          { key: 'ownerId', title: t('Assignee'), render: (r) => team.data?.find((u) => u.id === r.ownerId)?.name ?? '' },`)
    L.push(`        ]}`)
    L.push(`      />`)
    L.push(`      <form onSubmit={submit} className="cr-form-grid">`)
    L.push(`        <Field label={t('New task')} required>`)
    L.push(`          <Input value={form.title} onChange={set('title')} required />`)
    L.push(`        </Field>`)
    L.push(`        <Field label={t('Due')} required>`)
    L.push(`          <Input type="datetime-local" value={form.due} onChange={set('due')} required />`)
    L.push(`        </Field>`)
    L.push(`        <Field label={t('Assignee')}>`)
    L.push(`          <Select value={form.ownerId} onChange={set('ownerId')} options={[{ value: '', label: t('Me') }, ...(team.data ?? []).map((p) => ({ value: p.id, label: p.name }))]} />`)
    L.push(`        </Field>`)
    L.push(`        <ErrorText error={add.error} />`)
    L.push(`        <Button icon="plus" busy={add.busy}>{t('Add')}</Button>`)
    L.push(`      </form>`)
    L.push(`    </div>`)
    L.push(`  )`)
    L.push(`}`)
  }
  return L.join('\n') + '\n'
}

function tasksTest(on) {
  const x = on.find((o) => o.owned)
  const L = []
  L.push(`// Tasks (crmrails add tasks): a task belongs to its assignee. These hold the rules My tasks and the record tabs rely on.`)
  L.push(`import { expect, test } from 'bun:test'`)
  if (x) L.push(`import { ${x.plural} } from '../db/schema'`)
  L.push(`import { as${x ? ', seed' : ''} } from './harness'`)
  L.push('')
  L.push(`const hoursFromNow = (h: number) => new Date(Date.now() + h * 3600_000).toISOString()`)
  L.push(`const ids = (body: { rows: { id: number }[] }) => body.rows.map((r) => r.id)`)
  if (x) {
    const K = `${x.singular}Id`
    L.push('')
    L.push(`test("an admin gives a manager a task on their ${words(x.singular)}: that manager sees it, another manager does not", async () => {`)
    L.push(`  const admin = as('admin')`)
    L.push(`  const a = as('manager')`)
    L.push(`  const b = as('manager')`)
    L.push(`  const record = seed(${x.plural}, { ownerId: a.user.id })`)
    L.push(`  const task = await admin.request('POST', '/tasks', { title: 'Call back', due: hoursFromNow(2), ${K}: record.id, ownerId: a.user.id })`)
    L.push(`  expect(task.status).toBe(200)`)
    L.push(`  expect(ids((await a.request('GET', \`/tasks?ownerId=\${a.user.id}&status=open&${K}=\${record.id}\`)).body)).toEqual([task.body.id])`)
    L.push(`  expect((await b.request('GET', \`/tasks/\${task.body.id}\`)).status).toBe(404)`)
    L.push(`  expect(ids((await b.request('GET', '/tasks')).body)).not.toContain(task.body.id)`)
    L.push(`  expect((await b.request('PATCH', \`/tasks/\${task.body.id}\`, { status: 'done' })).status).toBe(404)`)
    L.push(`})`)
    L.push('')
    L.push(`test("a manager cannot put a task on another manager's ${words(x.singular)}", async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const b = as('manager')`)
    L.push(`  const record = seed(${x.plural}, { ownerId: a.user.id })`)
    L.push(`  expect((await b.request('POST', '/tasks', { title: 'Sneaky', due: hoursFromNow(1), ${K}: record.id })).status).toBe(404)`)
    L.push(`})`)
  }
  L.push('')
  L.push(`test('My tasks: open tasks due by the end of today, overdue included; done ones and later ones are not', async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const late = (await a.request('POST', '/tasks', { title: 'Late', due: hoursFromNow(-30) })).body`)
  L.push(`  const nextWeek = (await a.request('POST', '/tasks', { title: 'Next week', due: hoursFromNow(24 * 7) })).body`)
  L.push(`  const end = new Date()`)
  L.push(`  end.setHours(23, 59, 59, 999)`)
  L.push(`  const mine = async () => ids((await a.request('GET', \`/tasks?ownerId=\${a.user.id}&status=open&dueTo=\${end.toISOString()}\`)).body)`)
  L.push(`  expect(await mine()).toEqual([late.id])`)
  L.push(`  expect((await a.request('PATCH', \`/tasks/\${late.id}\`, { status: 'done' })).status).toBe(200)`)
  L.push(`  expect(await mine()).toEqual([])`)
  L.push(`  expect(nextWeek.status).toBe('open')`)
  L.push(`})`)
  return L.join('\n') + '\n'
}

/**
 * The assignee hears about a task someone else gave them (notify(): e-mail, or the channel they chose for assignments):
 * in POST and PATCH of app/api/tasks.ts, when they still read as add entity wrote them; else a line saying what to add.
 */
function notifyAssignee(root, out) {
  const rel = 'app/api/tasks.ts'
  let text = read(root, rel, '')
  const send = (pad, cond) => [
    `${pad}// The assignee hears about it (notify(): e-mail, or the channel they chose for assignments), unless they did it themselves.`,
    `${pad}if (${cond}) {`,
    `${pad}  const subject = t('A task for you: {title}', { title: row.title })`,
    `${pad}  await notify({ userId: row.ownerId }, { kind: 'assignment', subject, text: t('{who} gave you a task: {title}, due {due}', { who: user.name, title: row.title, due: new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeStyle: 'short', timeZone: process.env.APP_TZ || 'UTC' }).format(row.due) }), link: \`/tasks/\${row.id}\` })`,
    `${pad}}`,
  ]
  const created = "    await logActivity(user, 'task', row.id, 'created', String(row.title ?? '#' + row.id))\n"
  const updated = ["    await logActivity(user, 'task', row.id, 'updated', String(row.title ?? '#' + row.id) + changesOf(before, row, 'tasks'))\n", "    await logActivity(user, 'task', row.id, 'updated', String(row.title ?? '#' + row.id) + changesOf(before, row))\n"].find((l) => text.includes(l)) ?? ''
  if (!text.includes(created) || !updated || !text.includes("import { t } from '../i18n'\n")) {
    out.push(`  by hand: in POST and PATCH of ${rel}, await notify({ userId: row.ownerId }, { kind: 'assignment', subject, text, link: \`/tasks/\${row.id}\` }) when the assignee is someone else (app/api/_notify.ts)`)
    return
  }
  text = text.replace(created, created + send('    ', 'row.ownerId !== user.id').join('\n') + '\n')
  text = text.replace(updated, updated + send('    ', 'row.ownerId !== before.ownerId && row.ownerId !== user.id').join('\n') + '\n')
  text = text.replace("import { t } from '../i18n'\n", "import { LOCALE, t } from '../i18n'\nimport { notify } from './_notify'\n")
  writeFileSync(join(root, rel), text)
  out.push(`  notify the assignee of a task someone else gave them (kind 'assignment'; app/api/_notify.ts)`)
}

export async function addTasks(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false, report = null } = {}) {
  const o = readArgs(argv, ['on', 'remind'], usage.tasks)
  if (o.args.length || !o.on) throw new Error(usage.tasks)
  const config = loadConfig(root)
  if (config.entities?.tasks || existsSync(join(root, 'app', 'api', 'tasks.ts'))) throw new Error('tasks already exist (app/api/tasks.ts); edit them, or add a link to another record by hand')
  const on = o.on.split(',').filter(Boolean).map((p) => entityOf(root, config, p, usage.tasks))
  if (!on.length) throw new Error(usage.tasks)
  for (const x of on) {
    if (['title', 'due', 'status', 'notes', 'task'].includes(x.singular)) throw new Error(`--on ${x.plural}: its singular "${x.singular}" clashes with a field of tasks`)
    if (!read(root, x.card, '').includes(`// crmrails:${x.singular}-tabs`)) throw byHand(x.card, `"// crmrails:${x.singular}-tabs" marker`, `put it back in the tabs list, or show <TasksOf${pascal(x.singular)}> by hand`)
    x.title = `t(${lit(pascal(words(x.singular)))})`
  }
  if (o.remind !== undefined) {
    const { parseBefore } = await import('./jobs.mjs')
    parseBefore(o.remind)
  }
  const snap = snapshot ? takeSnapshot(root, `before add tasks --on ${o.on}`) : null
  const out = []
  // The tasks entity: a plain generated entity whose owner is picked (--assign) and a status open → done.
  const fields = ['title:text:required', 'due:datetime:required', 'status:status:open,done', ...on.map((x) => `${x.singular}:ref:${x.plural}`), 'notes:text']
  await addEntity(['tasks', ...fields, '--assign', '--external'], { root, snapshot: false, migrate: false, quiet: true, tabs: false })
  out.push(`added tasks (a task belongs to its assignee: managers see the tasks assigned to them, admins all; --assign: anyone on the team may be picked)`)
  notifyAssignee(root, out)
  out.push(`  api    GET POST /api/tasks · GET PATCH DELETE /api/tasks/:id; the list takes ?ownerId= ?status=open|done ?dueFrom= ?dueTo= ${on.map((x) => `?${x.singular}Id=`).join(' ')}`)
  out.push(`  json   title* text, due* ISO time, ${on.map((x) => `${x.singular}Id id of ${x.plural}`).join(', ')}, notes text, ownerId the assignee (default whoever adds it); status open|done by PATCH`)
  write(root, 'app/ui/pages/MyTasks.tsx', myTasksPage(on, config))
  write(root, 'app/test/my-tasks.test.ts', tasksTest(on))
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { MyTasks } from './pages/MyTasks'` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/my-tasks', title: t('My tasks'), component: MyTasks },` })
  // The home page: my overdue tasks and today's, for roles that read tasks.
  const home = addHomeCard(root, { component: 'TasksHome', from: './MyTasks', table: 'tasks' })
  if (home) out.push(`  by hand: ${home}`)
  for (const x of on) {
    const comp = `TasksOf${pascal(x.singular)}`
    insertAtMarker(root, { file: x.card, marker: `${x.singular}-imports`, line: `import { ${comp} } from './MyTasks'` })
    insertAtMarker(root, { file: x.card, marker: `${x.singular}-tabs`, line: `{ key: 'tasks', title: t('Tasks'), content: <${comp} ${x.singular}Id={r.id} /> },` })
  }
  const roles = Object.keys(loadConfig(root).roles ?? {})
  if (roles.length) out.push(`  roles  ${roles.join(', ')}: 403 on /api/tasks until app/rights.ts gives it to them (crmrails help rights)`)
  out.push(`  pages  /#/my-tasks (overdue and due today), /#/tasks (list), /#/tasks/:id, a Tasks tab with a form on ${on.map((x) => `/#/${x.plural}/:id`).join(', ')}`)
  out.push(`  files  app/db/tasks.ts app/api/tasks.ts app/ui/pages/Tasks.tsx app/ui/pages/TaskCard.tsx app/ui/pages/MyTasks.tsx app/test/tasks.test.ts app/test/my-tasks.test.ts`)
  await addCalendar(['tasks.due'], { root, snapshot: false, quiet: true, report: out })
  if (o.remind !== undefined) {
    const { addReminder } = await import('./jobs.mjs')
    await addReminder(['tasks.due', '--before', o.remind, '--to', 'owner', '--when', 'status=open'], { root, snapshot: false, migrate: false, quiet: true })
    out.push(`  remind a reminder to the assignee ${o.remind} before the due moment of an open task, by notify() (app/jobs, crmrails help jobs)`)
  }
  ensureTexts(root, TASKS_RU)
  const fresh = loadConfig(root)
  fresh.tasks = { on: on.map((x) => x.plural), ...(o.remind ? { remind: o.remind } : {}) }
  saveConfig(root, fresh)
  if (snap) out.push(`snapshot: ${snap}`)
  if (migrate) out.push(migrateLine(root))
  out.push('next: bunx crmrails check, then bunx crmrails try')
  return finish(out, { quiet, report })
}
