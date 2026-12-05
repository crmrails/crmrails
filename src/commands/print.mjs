// crmrails add print <table> --template <name> [--lines <child>] [--title <label>]
// A print form for one record of an entity made by `crmrails add entity`: GET /api/print/<table>/<template>/:id answers an
// HTML page laid out for paper (print CSS, A4); the browser prints it or saves it as a PDF. Access is the record's own
// (owner filter, shared rules, organizations). --lines lists the record's child rows in a table with a total.
// What it made is recorded in crmrails.json ("prints").
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { ensureTemplateFiles } from '../lib/upgrade.mjs'
import { addTexts, catalog, todoLine } from '../lib/i18n.mjs'

/** What stands before the number in '{what} No. {n}' in the app's language, with its space: 'No. ', '№ ', 'n.º ', 'n°\u00a0'. */
function numberSign(lang) {
  const text = lang === 'ru' ? '{what} № {n}' : lang === 'en' ? '{what} No. {n}' : catalog(lang)['{what} No. {n}']
  return text.slice(text.indexOf('{what}') + '{what}'.length, text.indexOf('{n}')).trimStart()
}
import { takeSnapshot } from './snapshot.mjs'
import { addAllow } from './role.mjs'
import { an, labelOf, lit, localeKeys, sampleOf, singularOf, tr, used } from './entity.mjs'

const USAGE = `usage: crmrails add print <table> --template <name> [--lines <child table>] [--title <label>]
  --template invoice | work-order | receipt | <any name>   the heading and the signature lines (any other name: its words)
  --lines <child>   the record's child rows (--parent <table> or a link to it) as a table, summed by the first money field
  --title Счёт      the heading people see
  example: crmrails add print invoices --template invoice --lines invoiceLines`

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())

/** What each known template prints: its heading and the lines people sign under the table. */
const KNOWN = {
  invoice: { title: 'Invoice', signatures: ['Issued by'] },
  workOrder: { title: 'Work order', signatures: ['Issued by', 'Customer signature'] },
  receipt: { title: 'Receipt', signatures: ['Received by'] },
}

function parseArgs(argv) {
  const o = { table: null, template: null, lines: null, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=([\s\S]*))?$/)
    if (!m) {
      if (o.table) throw new Error(`"${a}": one table; options start with --\n${USAGE}`)
      o.table = a
      continue
    }
    if (!(m[1] in o) || m[1] === 'table') throw new Error(`unknown option ${a}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  if (!o.table) throw new Error(USAGE)
  if (!o.template) throw new Error(`--template <name> is missing, e.g. --template invoice\n${USAGE}`)
  if (!/^[a-z][a-zA-Z0-9-]*$/.test(o.template)) throw new Error(`--template ${o.template}: letters, digits and -, e.g. work-order`)
  if (o.title !== null && !o.title.trim()) throw new Error('--title needs a label, e.g. --title Счёт')
  return o
}

/** How a field of a row is printed (as a string expression of r). */
function printed(f, r) {
  const v = `${r}.${f.key}`
  if (f.type === 'money') return `printMoney(${v})`
  if (f.type === 'date') return `printDate(${v})`
  if (f.type === 'datetime') return `printDateTime(${v})`
  if (f.type === 'bool') return `${v} == null ? '' : ${v} ? t('yes') : t('no')`
  if (f.type === 'enum' || f.type === 'status') return `${v} == null ? '' : t(${v})`
  // A file field prints the name of the stored file.
  if (f.type === 'file') return `${v}?.name ?? ''`
  if (f.type === 'ref') return f.alias ? `${r}.${f.alias} ?? (${v} == null ? '' : '#' + ${v})` : `${v} == null ? '' : '#' + ${v}`
  return v
}

function apiFile(p) {
  const T = p.table
  const C = p.child
  const L = []
  L.push(`/** Who issues the document, at the top of the page: put the real name and details here. */`)
  L.push(`const ISSUER = { name: t('Your company name'), details: [t('Address · tax number · bank details')] }`)
  L.push('')
  L.push(`export const ${p.routes} = new Hono<Env>()`)
  L.push(`  .use('*', requireUser)`)
  L.push(`  .get('/:id', async (c) => {`)
  L.push(`    const user = c.get('user')`)
  L.push(`    const id = Number(c.req.param('id'))`)
  const access = (table, owned) => (owned ? `visibleTo(user, ${table}.ownerId)` : p.tenants ? `inOrg(user, ${table}.orgId)` : null)
  const joined = p.links.filter((l) => l.nameKey)
  const own = access(T, p.owned)
  const byId = own ? `and(eq(${T}.id, id), ${own})` : `eq(${T}.id, id)`
  if (joined.length) {
    L.push(`    const [r] = await db`)
    L.push(`      .select({ ...getTableColumns(${T}), ${joined.map((l) => `${l.alias}: ${l.table}.${l.nameKey}`).join(', ')} })`)
    L.push(`      .from(${T})`)
    for (const l of joined) {
      const on = `eq(${l.table}.id, ${T}.${l.key})`
      const guard = access(l.table, l.owned)
      L.push(`      .leftJoin(${l.table}, ${guard ? `and(${on}, ${guard})` : on})`)
    }
    L.push(`      .where(${byId})`)
  } else L.push(`    const [r] = await db.select().from(${T}).where(${byId})`)
  L.push(`    if (!r) notFound('${words(p.singular)}')`)
  if (C) {
    const guard = access(C.table, C.owned)
    const on = `eq(${C.table}.${C.link}, r.id)`
    L.push(`    const lineRows = await db`)
    L.push(`      .select()`)
    L.push(`      .from(${C.table})`)
    L.push(`      .where(${guard ? `and(${on}, ${guard})` : on})`)
    L.push(`      .orderBy(asc(${C.table}.id))`)
  }
  L.push(`    return c.html(`)
  L.push(`      printPage({`)
  L.push(`        title: t('{what} No. {n}', { what: ${tr(p.title)}, n: r.id }),`)
  L.push(`        issuer: ISSUER,`)
  L.push(`        date: r.createdAt,`)
  L.push(`        fields: [`)
  for (const f of p.fields) L.push(`          { label: ${tr(labelOf(f))}, value: ${printed(f, 'r')} },`)
  L.push(`        ],`)
  if (C) {
    L.push(`        table: {`)
    L.push(`          columns: [${C.fields.map((f) => `{ title: ${tr(labelOf(f))}${f.type === 'money' || f.type === 'int' ? ', right: true' : ''} }`).join(', ')}],`)
    L.push(`          rows: lineRows.map((x) => [${C.fields.map((f) => printed(f, 'x')).join(', ')}]),`)
    if (C.money) L.push(`          total: { label: t('Total'), value: printMoney(lineRows.reduce((sum, x) => sum + (x.${C.money.key} ?? 0), 0)) },`)
    L.push(`        },`)
  }
  L.push(`        signatures: [${p.signatures.map((s) => tr(s)).join(', ')}],`)
  L.push(`      }),`)
  L.push(`    )`)
  L.push(`  })`)
  const code = L.join('\n')
  const bare = code.replace(/^\s*\/\/.*$/gm, '')
  const H = []
  H.push(`// ${pascal(words(T))}: the ${p.template} print form, generated by \`crmrails add print\`. GET /api/print/${T}/${p.template}/:id is an HTML`)
  H.push(`// page for paper (app/api/_print.ts); the browser prints it or saves it as a PDF. Access as on GET /api/${T}/:id.`)
  H.push(`import { Hono } from 'hono'`)
  H.push(`import { ${['and', 'asc', 'eq', 'getTableColumns'].filter((n) => new RegExp(`(^|[^\\w.$]|\\.\\.\\.)${n}\\(`).test(bare)).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${[...new Set([T, ...joined.map((l) => l.table), ...(C ? [C.table] : [])])].join(', ')} } from '../db/schema'`)
  H.push(`import { requireUser, type Env } from './_guard'`)
  H.push(`import { ${used(bare, ['inOrg', 'notFound', 'visibleTo']).join(', ')} } from './_owned'`)
  H.push(`import { ${used(bare, ['printDate', 'printDateTime', 'printMoney', 'printPage']).join(', ')} } from './_print'`)
  H.push(`import { t } from '../i18n'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

function testFile(p) {
  const T = p.table
  const url = `/print/${T}/${p.template}`
  const ownerKey = p.owned ? 'ownerId' : 'createdBy'
  const label = p.labelField
  const L = []
  const who = p.owned ? 'its owner (and admins) only' : 'everyone signed in'
  L.push(`test(${lit(`the ${p.template} print form shows ${an(words(p.singular))} to ${who}, ready for paper`)}, async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const b = as('manager')`)
  const cols = [`${ownerKey}: a.user.id`]
  if (label) cols.push(`${label.key}: 'Printed <1>'`)
  for (const f of p.uniques) cols.push(`${f.key}: ${sampleOf(f, 61)}`)
  L.push(`  const row = seed(${T}, { ${cols.join(', ')} })`)
  if (p.child) {
    const C = p.child
    const cc = [`${C.link}: row.id`, `${C.owned ? 'ownerId' : 'createdBy'}: a.user.id`]
    if (C.labelField) cc.push(`${C.labelField.key}: 'Line printed 1'`)
    if (C.money) cc.push(`${C.money.key}: 1234`)
    L.push(`  seed(${C.table}, { ${cc.join(', ')} })`)
  }
  L.push(`  const page = await a.request('GET', \`${url}/\${row.id}\`)`)
  L.push(`  expect(page.status).toBe(200)`)
  L.push(`  expect(page.body).toContain('@media print')`)
  L.push(`  expect(page.body).toContain(\`${p.no}\${row.id}\`)`)
  if (label) L.push(`  expect(page.body).toContain('Printed &lt;1&gt;') // the record's text, escaped`)
  if (p.child?.labelField) L.push(`  expect(page.body).toContain('Line printed 1')`)
  L.push(`  expect((await b.request('GET', \`${url}/\${row.id}\`)).status).toBe(${p.owned ? 404 : 200})`)
  if (p.tenants) L.push(`  expect((await as('admin', { org: newOrg().id }).request('GET', \`${url}/\${row.id}\`)).status).toBe(404)`)
  L.push(`  expect((await anon().request('GET', \`${url}/\${row.id}\`)).status).toBe(401)`)
  L.push(`})`)
  const code = L.join('\n')
  return [
    `// ${T}: the ${p.template} print form test written by \`crmrails add print\`. crmrails check runs it.`,
    `import { expect, test } from 'bun:test'`,
    `import { ${[...new Set([T, ...(p.child ? [p.child.table] : [])])].join(', ')} } from '../db/schema'`,
    `import { ${used(code, ['anon', 'as', 'newOrg', 'seed']).join(', ')} } from './harness'`,
    '',
    code,
    '',
  ].join('\n')
}

/** A link to the print form among the buttons of the record page; false when the page is not in the generated shape. */
function cardLink(text, p) {
  // The Edit button of a generated record page (variant="ghost" in apps made before the theme).
  const anchor = text.match(/\n( *)<Button variant="(?:secondary|ghost)"(?: icon="pencil")? onClick=\{\(\) => setForm\(toForm\(r\)\)\}>/)
  if (!anchor) return null
  const pad = anchor[1]
  const a = [
    `${pad}<a className="cr-btn" href={\`/api/print/${p.table}/${p.template}/\${r.id}\`} target="_blank" rel="noreferrer">`,
    `${pad}  {t('Print: {what}', { what: ${tr(p.title)} })}`,
    `${pad}</a>`,
  ].join('\n')
  return text.replace(anchor[0], `\n${a}${anchor[0]}`)
}

export async function addPrint(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const o = parseArgs(argv)
  const config = loadConfig(root)
  const ents = config.entities ?? {}
  const ent = ents[o.table]
  if (!ent) throw new Error(`"${o.table}" was not made by crmrails add entity (crmrails.json has no such entity); have: ${Object.keys(ents).join(', ') || 'none'}`)
  const singular = ent.singular ?? singularOf(o.table)
  const tpl = camel(o.template)
  const known = KNOWN[tpl]
  const title = o.title?.trim() ?? known?.title ?? pascal(words(tpl))
  /** A link of an entity to another made by add entity: where its name comes from and whether it is owned. */
  const linkOf = (f) => {
    const target = ents[f.ref]
    return { ...f, table: f.ref, nameKey: target?.label ?? null, owned: target ? !target.shared : false, alias: target?.label ? `${f.name}Name` : null }
  }
  const parentSingular = ent.parent ? (ents[ent.parent]?.singular ?? singularOf(ent.parent)) : null
  const fields = [
    ...ent.fields.map((f) => (f.type === 'ref' ? linkOf(f) : f)),
    ...(ent.parent ? [linkOf({ name: parentSingular, key: `${parentSingular}Id`, type: 'ref', ref: ent.parent, required: true, label: pascal(words(parentSingular)) })] : []),
  ]
  for (const f of fields) if (f.type === 'ref' && !ents[f.ref]) f.alias = null

  let child = null
  if (o.lines) {
    const ce = ents[o.lines]
    if (!ce) throw new Error(`--lines ${o.lines}: not made by crmrails add entity; have: ${Object.keys(ents).join(', ')}`)
    const links = []
    if (ce.parent === o.table) links.push(`${singular}Id`)
    for (const f of ce.fields.filter((f) => f.type === 'ref' && f.ref === o.table)) links.push(f.key)
    if (!links.length) throw new Error(`--lines ${o.lines}: it has no link to ${o.table}; make it with --parent ${o.table} or ${an(singular)}:ref:${o.table} field`)
    if (links.length > 1) throw new Error(`--lines ${o.lines}: it links to ${o.table} ${links.length} times (${links.join(', ')}); write the form by hand`)
    const cfields = ce.fields.filter((f) => f.key !== links[0]).map((f) => (f.type === 'ref' ? { ...f, alias: null } : f))
    child = {
      table: o.lines,
      link: links[0],
      owned: !ce.shared,
      fields: cfields,
      money: cfields.find((f) => f.type === 'money') ?? null,
      labelField: cfields.find((f) => f.key === ce.label && (f.type === 'text' || f.type === 'email')) ?? null,
    }
  }

  const p = {
    table: o.table,
    singular,
    template: o.template,
    title,
    signatures: known?.signatures ?? ['Issued by', 'Received by'],
    routes: `${o.table}${pascal(tpl)}PrintRoutes`,
    owned: !ent.shared,
    tenants: !!config.tenants,
    // The number sign of the app's language in '{what} No. {n}' (the test looks for it).
    no: numberSign(config.lang ?? 'en'),
    fields,
    links: fields.filter((f) => f.type === 'ref' && f.alias),
    child,
    labelField: fields.find((f) => f.key === ent.label && (f.type === 'text' || f.type === 'email')) ?? null,
    uniques: fields.filter((f) => f.unique && f.type !== 'ref' && f.type !== 'status' && f.key !== ent.label),
  }

  const rel = { api: `app/api/${o.table}${pascal(tpl)}Print.ts`, test: `app/test/${o.table}-${o.template}-print.test.ts` }
  const taken = Object.values(rel).filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`the ${o.template} print form of ${o.table} already exists (${taken.join(', ')}); edit it, or pick another --template`)
  const files = { [rel.api]: apiFile(p), [rel.test]: testFile(p) }
  const cardRel = `app/ui/pages/${pascal(singular)}Card.tsx`
  const cardText = existsSync(join(root, cardRel)) ? readFileSync(join(root, cardRel), 'utf8') : null
  const card = cardText && cardLink(cardText, p)
  if (card) files[cardRel] = card

  const snap = snapshot ? takeSnapshot(root, `before add print ${o.table} ${o.template}`) : null
  const upgraded = ensureTemplateFiles(root, ['app/api/_print.ts'])
  for (const [r, text] of Object.entries(files)) writeFileSync(join(root, r), text)
  // Staff roles (crmrails add role): a role gets this only with a right to read the table in app/db/roles.ts.
  const roles = existsSync(join(root, 'app', 'api', '_roles.ts'))
  if (roles) addAllow(root, { file: rel.api, table: o.table })
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${p.routes} } from './${o.table}${pascal(tpl)}Print'` })
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/print/${o.table}/${o.template}', ${p.routes})` })

  const todo = addTexts(root, {
    known: ['{what} No. {n}', 'Print: {what}', 'Print or save as PDF', 'Total', 'yes', 'no', 'Your company name', 'Address · tax number · bank details', 'Invoice', 'Work order', 'Receipt', 'Issued by', 'Received by', 'Customer signature'],
    own: o.title?.trim() ? [title] : [],
    names: o.title?.trim() ? [] : [title],
  })

  const fresh = loadConfig(root)
  fresh.prints = { ...fresh.prints, [`${o.table}.${o.template}`]: { table: o.table, template: o.template, ...(child ? { lines: child.table } : {}) } }
  saveConfig(root, fresh)

  const out = [`added print form ${o.template} of ${o.table}`]
  out.push(`  page   GET /api/print/${o.table}/${o.template}/:id: HTML for paper (A4, print CSS); the browser's print dialog makes the PDF; access as GET /api/${o.table}/:id`)
  out.push(`  shows  ${fields.length} fields of the ${words(singular)}${child ? `, its ${words(child.table)} as a table${child.money ? ` summed by ${child.money.key}` : ''}` : ''}, ${p.signatures.join(' / ')} lines`)
  out.push(`  files  ${Object.keys(files).join(' ')}${upgraded.length ? ` ${upgraded.join(' ')} (new)` : ''}`)
  if (!card) out.push(`  note   no print link on the record page (${cardRel} is not in the generated shape): add <a href={\`/api/print/${o.table}/${o.template}/\${r.id}\`} target="_blank">…</a> where you want it`)
  out.push(`  edit   ISSUER (your company's name and details) at the top of ${rel.api}; the layout is printPage in app/api/_print.ts`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(todoLine(root, todo))
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}
