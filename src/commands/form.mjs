// crmrails add form <plural> [field ...] [--path <url>] [--title <label>] [--also <plural>] [--assign first-admin|round-robin]
// A public page and a rate-limited public endpoint that create a row of an entity made by `crmrails add entity`
// (and, with --also, a linked row of a second entity), owned by a person picked with app/api/_assign.ts.
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { an, ensureActivity, labelOf, lit, localeKeys, sample, sampleOf, tr, used } from './entity.mjs'
import { publicReadTables } from './booking.mjs'
import { ensureLeads, leadTable } from './leads.mjs'
import { generateMigration } from './db.mjs'
import { hasBun } from '../lib/run.mjs'

const USAGE = `usage: crmrails add form <plural> [field ...] [--path <url>] [--title <label>] [--also <plural>] [--assign first-admin|round-robin]
  fields: which fields of <plural> visitors fill in (default: all its text, email, number, date and choice fields,
          and links to tables marked // crmrails:public-read, which visitors pick from a list)
  --also <plural>: also create one row of that entity, linked to the new row (e.g. a lead deal for a new contact)
  example: crmrails add form contacts name email phone --path contact-us --title "Contact us" --also deals`

const FORM_TYPES = new Set(['text', 'email', 'int', 'money', 'date', 'datetime', 'enum', 'bool'])
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())

function parseArgs(argv) {
  const out = { plural: null, names: [], path: null, title: null, also: null, assign: 'first-admin' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z]+)/)?.[1]
    if (!opt) {
      if (!out.plural) out.plural = a
      else out.names.push(a)
      continue
    }
    if (!['path', 'title', 'also', 'assign'].includes(opt)) throw new Error(`unknown option ${a}\n${USAGE}`)
    out[opt] = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
  }
  if (!out.plural) throw new Error(USAGE)
  if (!['first-admin', 'round-robin'].includes(out.assign)) throw new Error('--assign is first-admin or round-robin')
  return out
}

export async function addForm(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  const entity = config.entities?.[opts.plural]
  if (!entity) throw new Error(`add form works on entities made by crmrails add entity; "${opts.plural}" is not one (have: ${Object.keys(config.entities ?? {}).join(', ') || 'none'})`)
  if (entity.ledger) throw new Error(`${opts.plural} is a ledger; a public form on it is not generated`)
  if (entity.parent) throw new Error(`${opts.plural} needs ${an(entity.parent)} row (--parent); a visitor cannot pick one, so no form is generated`)
  // A link a visitor may pick: to a shared entity whose table the app marks public-read (visitors may see its names).
  const open = publicReadTables(root)
  const whyNot = (f) => {
    const target = config.entities?.[f.ref]
    if (target && !target.shared) return `${f.ref} rows belong to managers; a visitor cannot pick one`
    if (!open.has(f.ref) && !open.has(f.ref.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase())) {
      return `visitors cannot see ${f.ref}. If the user agrees strangers may see their names, add // crmrails:public-read: ${f.ref} to its app/db file; otherwise make the link optional`
    }
    if (!target?.label) return `${f.ref} has no text field to show in the list`
    return null
  }
  for (const f of entity.fields.filter((f) => f.type === 'ref' && f.required)) {
    const why = whyNot(f)
    if (why) throw new Error(`${opts.plural} has a required link ${f.name} to ${f.ref}: ${why}`)
  }
  const pickable = (f) => f.type === 'ref' && !whyNot(f)
  const fields = opts.names.length
    ? opts.names.map((n) => {
        const f = entity.fields.find((x) => x.name === n)
        if (!f) throw new Error(`${opts.plural} has no field "${n}" (fields: ${entity.fields.map((x) => x.name).join(', ')})`)
        if (f.type === 'ref' && !pickable(f)) throw new Error(`"${n}" links to ${f.ref}: ${whyNot(f)}`)
        if (!FORM_TYPES.has(f.type) && f.type !== 'ref') throw new Error(`"${n}" is ${an(f.type)} field; a visitor cannot fill it in`)
        return f
      })
    : entity.fields.filter((f) => FORM_TYPES.has(f.type) || pickable(f))
  // The lists visitors pick links from: id and the label column only.
  const picks = fields
    .filter((f) => f.type === 'ref')
    .map((f) => ({ ...f, table: f.ref, label: config.entities[f.ref].label, singular: config.entities[f.ref].singular }))
  const missing = entity.fields.filter((f) => f.required && f.type !== 'status' && f.type !== 'bool' && !fields.includes(f))
  if (missing.length) throw new Error(`${missing.map((f) => f.name).join(', ')} ${missing.length > 1 ? 'are' : 'is'} required; add ${missing.length > 1 ? 'them' : 'it'} to the form`)
  const singular = entity.singular
  const path = opts.path ?? `new-${singular.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()}`
  if (!/^[a-z][a-z0-9-]*$/.test(path)) throw new Error(`--path "${path}": lowercase letters, digits and -, e.g. contact-us`)
  const title = opts.title ?? `New ${singular}`
  const Comp = pascal(camel(path))
  const router = `${camel(path)}Form`
  const ownerKey = entity.shared ? 'createdBy' : 'ownerId'
  // In an app with organizations the form names its organization in the path: /#/<path>/<slug>.
  const tenants = !!config.tenants
  const orgValue = tenants ? ', orgId: org.id' : ''

  // --also: a second row linked to the new one, e.g. a deal for a new contact.
  let also = null
  if (opts.also) {
    const other = config.entities?.[opts.also]
    if (!other) throw new Error(`--also ${opts.also}: not an entity made by crmrails add entity`)
    const link = other.parent === opts.plural ? { key: `${singular}Id` } : other.fields.find((f) => f.type === 'ref' && f.ref === opts.plural)
    if (!link) throw new Error(`--also ${opts.also}: it has no link to ${opts.plural}; add a field like ${singular}:ref:${opts.plural}`)
    const labelKey = other.label
    const stuck = other.fields.filter((f) => f.required && f.type !== 'status' && f.type !== 'bool' && f.key !== labelKey && f.key !== link.key)
    if (stuck.length) throw new Error(`--also ${opts.also}: ${stuck.map((f) => f.name).join(', ')} must be filled and the form cannot know it; make it optional`)
    if (other.parent && other.parent !== opts.plural) throw new Error(`--also ${opts.also}: it needs ${an(other.parent)} row`)
    also = { plural: opts.also, singular: other.singular, linkKey: link.key, labelKey, ownerKey: other.shared ? 'createdBy' : 'ownerId' }
  }
  const files = [`app/api/form-${path}.ts`, `app/ui/pages/${Comp}.tsx`, `app/test/form-${path}.test.ts`]
  const taken = files.filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`a form at ${path} exists (${taken.join(', ')}); pick another --path`)

  const snap = snapshot ? takeSnapshot(root, `before add form ${path}`) : null
  const logFrom = ensureActivity(root).from
  const label = entity.label && fields.some((f) => f.key === entity.label) ? `row.${entity.label}` : null
  const summary = label ? `\`${title}: \${${label}}\`` : lit(title)

  // ---- endpoint
  const zod = (f) => {
    const base = {
      text: f.required ? 'z.string().trim().min(1).max(2000)' : 'z.string().trim().max(2000)',
      email: 'z.email().max(200)',
      int: 'z.number().int()',
      money: 'z.number().int().min(0)',
      date: 'z.coerce.date()',
      datetime: 'z.coerce.date()',
      enum: `z.enum(${constOf(singular, f)})`,
      bool: 'z.boolean()',
      ref: 'z.number().int()',
    }[f.type]
    return f.required ? base : `${base}.nullable().optional()`
  }
  const A = []
  A.push(`const form = z.object({`)
  for (const f of fields) A.push(`  ${f.key}: ${zod(f)},`)
  A.push(`  website: z.string().optional(), // honeypot: hidden in the page, only bots fill it`)
  A.push(`})`)
  A.push('')
  // In an app with organizations the path names the organization (/:org, its slug); an unknown slug answers 404.
  const orgLine = `  const [org] = await db.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, c.req.param('org')))`
  const orgMissing = `  if (!org) throw new HTTPException(404, { message: 'organization not found' })`
  const route = tenants ? '/:org' : '/'
  if (picks.length) {
    A.push(`export const ${router} = new Hono()`)
    A.push(`  // What visitors pick from: id and name only (${picks.map((p) => p.table).join(', ')} marked crmrails:public-read in app/db)${tenants ? ", of the form's organization" : ''}`)
    A.push(`  .get('${tenants ? '/:org/options' : '/options'}', rateLimit({ max: 60, windowSec: 60 }), async (c) => {`)
    if (tenants) A.push('  ' + orgLine, '  ' + orgMissing)
    A.push(`    return c.json({`)
    for (const p of picks) A.push(`      ${p.name}: await db.select({ id: ${p.table}.id, name: ${p.table}.${p.label} }).from(${p.table})${tenants ? `.where(eq(${p.table}.orgId, org.id))` : ''}.orderBy(asc(${p.table}.id)),`)
    A.push(`    })`)
    A.push(`  })`)
    A.push(`  .post('${route}', rateLimit({ max: 5, windowSec: 600 }), body(form), async (c) => {`)
  } else A.push(`export const ${router} = new Hono().post('${route}', rateLimit({ max: 5, windowSec: 600 }), body(form), async (c) => {`)
  A.push(`  const { website, ...data } = c.req.valid('json')`)
  A.push(`  if (website) return c.json({ ok: true }) // a bot: pretend success, store nothing`)
  if (tenants) A.push(orgLine, orgMissing)
  for (const p of picks) {
    const id = `eq(${p.table}.id, data.${p.key})`
    const has = `(await db.select({ id: ${p.table}.id }).from(${p.table}).where(${tenants ? `and(${id}, eq(${p.table}.orgId, org.id))` : id})).length`
    A.push(`  if (${p.required ? '' : `data.${p.key} != null && `}!${has}) throw new HTTPException(400, { message: 'pick ${an(p.singular)} from the list' })`)
  }
  if (tenants) A.push(`  const owner = await pickAssignee(assignMode(process.env.FORM_ASSIGN, '${opts.assign}'), { orgId: org.id, ownerColumn: ${opts.plural}.${ownerKey} })`)
  else {
    A.push(`  if (!(await db.select({ id: users.id }).from(users).limit(1)).length) return c.json({ ok: false })`)
    A.push(`  const owner = await pickAssignee(assignMode(process.env.FORM_ASSIGN, '${opts.assign}'), { ownerColumn: ${opts.plural}.${ownerKey} })`)
  }
  A.push(`  await db.transaction(async (tx) => {`)
  A.push(`    const [row] = await tx`)
  A.push(`      .insert(${opts.plural})`)
  A.push(`      .values({ ...data, ${ownerKey}: owner.id${orgValue} })`)
  A.push(`      .returning()`)
  A.push(`    await logActivity(owner, '${singular}', row.id, 'created', ${summary}, tx)`)
  if (also) {
    const values = [...(also.labelKey ? [`${also.labelKey}: ${summary}`] : []), `${also.linkKey}: row.id`, `${also.ownerKey}: owner.id`, ...(tenants ? ['orgId: org.id'] : [])]
    A.push(`    const [${also.singular}] = await tx`)
    A.push(`      .insert(${also.plural})`)
    A.push(`      .values({ ${values.join(', ')} })`)
    A.push(`      .returning()`)
    A.push(`    await logActivity(owner, '${also.singular}', ${also.singular}.id, 'created', ${summary}, tx)`)
  }
  A.push(`  })`)
  A.push(`  return c.json({ ok: true })`)
  A.push(`})`)
  let apiCode = A.join('\n')
  const enums = fields.filter((f) => f.type === 'enum').map((f) => constOf(singular, f))
  let apiHead = [
    `// crmrails:public — the form at /#/${path}${tenants ? '/<organization slug>' : ''}: a visitor's request becomes ${an(singular)}${also ? ` and ${an(also.singular)}` : ''}${tenants ? ' of that organization' : ''}. Generated by \`crmrails add form\`.`,
    `// Owner: FORM_ASSIGN = first-admin | round-robin (app/api/_assign.ts), '${opts.assign}' when unset. Rate-limited per IP;`,
    `// answers { ok } only, so a visitor never reads data back.`,
    `import { Hono } from 'hono'`,
    ...(picks.length || tenants ? [`import { HTTPException } from 'hono/http-exception'`] : []),
    `import { z } from 'zod'`,
    ...(picks.length || tenants ? [`import { ${[...(picks.length && tenants ? ['and'] : []), ...(picks.length ? ['asc'] : []), 'eq'].join(', ')} } from 'drizzle-orm'`] : []),
    `import { db } from '../db/client'`,
    `import { ${[...new Set([opts.plural, ...(also ? [also.plural] : []), tenants ? 'organizations' : 'users', ...picks.map((p) => p.table), ...enums])].join(', ')} } from '../db/schema'`,
    `import { assignMode, pickAssignee } from './_assign'`,
    `import { rateLimit } from './_guard'`,
    `import { body } from './_validate'`,
    `import { logActivity } from '${logFrom}'`,
  ]
  // Apps without organizations: the request is saved by an exported function, so a form on other sites
  // (crmrails add embed) saves it the same way; where the visitor came from is kept; the owner gets an e-mail.
  const leads = !tenants
  const Fields = `${camel(path)}Fields`
  const save = `save${Comp}`
  if (leads) {
    const S = []
    S.push(`export const ${Fields} = z.object({`)
    for (const f of fields) S.push(`  ${f.key}: ${zod(f)},`)
    S.push(`  website: z.string().optional(), // honeypot: hidden in the page, only bots fill it`)
    S.push(`  source: leadSource.optional(), // UTM, referrer and page`)
    S.push(`})`)
    S.push('')
    S.push(`/** A visitor's request → a ${singular}${also ? ` and a ${also.singular}` : ''}. false when nobody can take it yet (no account). */`)
    S.push(`export async function ${save}({ website, source, ...data }: z.infer<typeof ${Fields}>, via = 'form:${path}') {`)
    S.push(`  if (website) return true // a bot: pretend success, store nothing`)
    for (const p of picks) {
      const has = `(await db.select({ id: ${p.table}.id }).from(${p.table}).where(eq(${p.table}.id, data.${p.key}))).length`
      S.push(`  if (${p.required ? '' : `data.${p.key} != null && `}!${has}) throw new HTTPException(400, { message: 'pick a ${p.singular} from the list' })`)
    }
    S.push(`  if (!(await db.select({ id: users.id }).from(users).limit(1)).length) return false`)
    S.push(`  const owner = await assignLead({ entity: '${opts.plural}', ownerColumn: ${opts.plural}.${ownerKey}, values: data, source, mode: assignMode(process.env.FORM_ASSIGN, '${opts.assign}') })`)
    S.push(`  const row = await db.transaction(async (tx) => {`)
    S.push(`    const [row] = await tx`)
    S.push(`      .insert(${opts.plural})`)
    S.push(`      .values({ ...data, ${ownerKey}: owner.id })`)
    S.push(`      .returning()`)
    S.push(`    await logActivity(owner, '${singular}', row.id, 'created', ${summary}, tx)`)
    S.push(`    await recordSource('${opts.plural}', row.id, via, source, tx)`)
    if (also) {
      const values = [...(also.labelKey ? [`${also.labelKey}: ${summary}`] : []), `${also.linkKey}: row.id`, `${also.ownerKey}: owner.id`]
      S.push(`    const [${also.singular}] = await tx`)
      S.push(`      .insert(${also.plural})`)
      S.push(`      .values({ ${values.join(', ')} })`)
      S.push(`      .returning()`)
      S.push(`    await logActivity(owner, '${also.singular}', ${also.singular}.id, 'created', ${summary}, tx)`)
      S.push(`    await recordSource('${also.plural}', ${also.singular}.id, via, source, tx)`)
    }
    S.push(`    return row`)
    S.push(`  })`)
    S.push(`  await notifyOwner(owner, ${summary}, \`/${opts.plural}/\${row.id}\`, source)`)
    S.push(`  return true`)
    S.push(`}`)
    S.push('')
    if (picks.length) {
      S.push(`export const ${router} = new Hono()`)
      S.push(`  // What visitors pick from: id and name only (${picks.map((p) => p.table).join(', ')} marked crmrails:public-read in app/db)`)
      S.push(`  .get('/options', rateLimit({ max: 60, windowSec: 60 }), async (c) => {`)
      S.push(`    return c.json({`)
      for (const p of picks) S.push(`      ${p.name}: await db.select({ id: ${p.table}.id, name: ${p.table}.${p.label} }).from(${p.table}).orderBy(asc(${p.table}.id)),`)
      S.push(`    })`)
      S.push(`  })`)
      S.push(`  .post('/', rateLimit({ max: 5, windowSec: 600 }), body(${Fields}), async (c) => c.json({ ok: await ${save}(c.req.valid('json')) }))`)
    } else S.push(`export const ${router} = new Hono().post('/', rateLimit({ max: 5, windowSec: 600 }), body(${Fields}), async (c) => c.json({ ok: await ${save}(c.req.valid('json')) }))`)
    apiCode = S.join('\n')
    apiHead = [
      `// crmrails:public — the form at /#/${path}: a visitor's request becomes a ${singular}${also ? ` and a ${also.singular}` : ''}. Generated by \`crmrails add form\`.`,
      `// Owner: LEAD_RULES in _leads.ts, then FORM_ASSIGN = first-admin | round-robin (app/api/_assign.ts), '${opts.assign}' when unset;`,
      `// the owner gets an e-mail. UTM, referrer and page go to lead_sources. Rate-limited per IP; answers { ok } only,`,
      `// so a visitor never reads data back. ${save} also saves the same form sent from other sites (crmrails add embed).`,
      `import { Hono } from 'hono'`,
      ...(picks.length ? [`import { HTTPException } from 'hono/http-exception'`, `import { asc, eq } from 'drizzle-orm'`] : []),
      `import { z } from 'zod'`,
      `import { db } from '../db/client'`,
      `import { ${[...new Set([opts.plural, ...(also ? [also.plural] : []), 'users', ...picks.map((p) => p.table), ...enums])].join(', ')} } from '../db/schema'`,
      `import { assignMode } from './_assign'`,
      `import { rateLimit } from './_guard'`,
      `import { assignLead, leadSource, notifyOwner, recordSource } from './_leads'`,
      `import { body } from './_validate'`,
      `import { logActivity } from '${logFrom}'`,
    ]
  }

  // ---- page
  const init = fields.map((f) => (f.type === 'bool' ? `${f.name}: false` : f.type === 'enum' ? `${f.name}: ${f.required ? `${constOf(singular, f)}[0]` : "''"} as string` : `${f.name}: ''`))
  const pickOf = (f) => picks.find((p) => p.key === f.key)
  const json = fields.map((f) => {
    const k = `f.${f.name}`
    const v = {
      text: f.required ? k : `${k} || null`,
      email: f.required ? k : `${k} || null`,
      int: f.required ? `Number(${k})` : `${k} === '' ? null : Number(${k})`,
      money: f.required ? `Math.round(Number(${k}) * 100)` : `${k} === '' ? null : Math.round(Number(${k}) * 100)`,
      date: f.required ? k : `${k} || null`,
      datetime: f.required ? `new Date(${k}).toISOString()` : `${k} ? new Date(${k}).toISOString() : null`,
      enum: f.required ? `${k} as (typeof ${constOf(singular, f)})[number]` : `(${k} || null) as (typeof ${constOf(singular, f)})[number] | null`,
      bool: k,
      ref: f.required ? `Number(${k})` : `${k} ? Number(${k}) : null`,
    }[f.type]
    return `${f.key}: ${v}`
  })
  const inputs = fields.map((f) => {
    const req = f.required ? ' required' : ''
    let input
    if (f.type === 'bool') input = `<input type="checkbox" checked={form.${f.name}} onChange={(e) => setForm({ ...form, ${f.name}: e.target.checked })} />`
    else if (f.type === 'enum') input = `<Select value={form.${f.name}} onChange={set('${f.name}')} options={[${f.required ? '' : "{ value: '', label: '—' }, "}...${constOf(singular, f)}.map((v) => ({ value: v, label: t(v) }))]} />`
    else if (pickOf(f)) input = `<Select value={form.${f.name}} onChange={set('${f.name}')}${req} options={[{ value: '', label: '—' }, ...(options.data?.${f.name} ?? []).map((o) => ({ value: o.id, label: String(o.name ?? '#' + o.id) }))]} />`
    else {
      const type = { text: '', email: ' type="email"', int: ' type="number" step="1"', money: ' type="number" step="0.01" min="0"', date: ' type="date"', datetime: ' type="datetime-local"' }[f.type]
      input = `<Input${type} value={form.${f.name}} onChange={set('${f.name}')}${req} />`
    }
    return `        <Field label={${tr(labelOf(f))}}>\n          ${input}\n        </Field>`
  })
  const P = []
  P.push(`const empty = { ${[...init, "website: ''"].join(', ')} }`)
  P.push('')
  P.push(`export function ${Comp}() {`)
  if (tenants) P.push(`  const { org } = useParams<{ org: string }>()`)
  if (picks.length) P.push(`  const options = useQuery(() => call(client.api.forms[${lit(path)}]${tenants ? "[':org'].options.$get({ param: { org } })" : '.options.$get()'}))`)
  P.push(`  const [form, setForm] = useState(empty)`)
  P.push(`  const [sent, setSent] = useState(false)`)
  P.push(`  const send = useAction(async () => {`)
  P.push(`    const f = form`)
  P.push(`    const r = await call(client.api.forms[${lit(path)}]${tenants ? "[':org'].$post({ param: { org }, " : '.$post({ '}json: { ${[...json, 'website: f.website', ...(leads ? ['source: pageSource()'] : [])].join(', ')} } }))`)
  P.push(`    if (!r.ok) throw new Error(t('The form is not open yet'))`)
  P.push(`    setSent(true)`)
  P.push(`    setForm(empty)`)
  P.push(`  })`)
  P.push(`  const submit = (e: FormEvent) => {`)
  P.push(`    e.preventDefault()`)
  P.push(`    send.run()`)
  P.push(`  }`)
  P.push(`  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })`)
  P.push('')
  P.push(`  if (sent) {`)
  P.push(`    return (`)
  P.push(`      <div className="cr-narrow">`)
  P.push(`        <Card>`)
  P.push(`          <EmptyState icon="circle-check" title={t('Thank you!')}>`)
  P.push(`            {t('We got your request and will contact you soon.')}`)
  P.push(`          </EmptyState>`)
  P.push(`        </Card>`)
  P.push(`      </div>`)
  P.push(`    )`)
  P.push(`  }`)
  P.push(`  return (`)
  P.push(`    <div className="cr-narrow">`)
  P.push(`    <Card title={${tr(title)}}>`)
  P.push(`      <form onSubmit={submit} className="cr-form">`)
  if (picks.length) P.push(`        <ErrorText error={options.error} />`)
  P.push(...inputs)
  P.push(`        {/* Honeypot: invisible to people; bots fill it and are ignored. */}`)
  P.push(`        <input name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" style={{ position: 'absolute', left: '-9999px' }} aria-hidden="true" />`)
  P.push(`        <ErrorText error={send.error} />`)
  P.push(`        <Button size="lg" busy={send.busy}>{t('Send')}</Button>`)
  P.push(`      </form>`)
  P.push(`    </Card>`)
  P.push(`    </div>`)
  P.push(`  )`)
  P.push(`}`)
  const pageCode = P.join('\n')
  const pageHead = [
    `// Public page /#/${path}${tenants ? '/<organization slug>' : ''}: no sign-in, no navigation. Generated by \`crmrails add form\`; the endpoint is app/api/form-${path}.ts.`,
    `import { useState, type FormEvent } from 'react'`,
    `import { client, call } from '../api'`,
    ...(tenants ? [`import { useParams } from '../App'`] : []),
    ...(leads ? [`import { pageSource } from '../leadSource'`] : []),
    `import { ${used(pageCode, ['Button', 'Card', 'EmptyState', 'ErrorText', 'Field', 'Input', 'Select', 'useAction', 'useQuery']).join(', ')} } from '../kit'`,
    `import { t } from '../../i18n'`,
    ...(enums.length ? [`import { ${enums.join(', ')} } from '../../db/${opts.plural}'`] : []),
  ]

  // ---- test
  // visitor(n): unique fields get n in their value, so the tests' sends never collide on a unique index.
  const sent = fields.filter((f) => f.required || f.unique)
  const visitorCode = `(${sent.some((f) => f.unique && !pickOf(f)) ? 'n' : '_n'} = 1) => ({ ${sent.map((f) => `${f.key}: ${pickOf(f) ? `${f.name}Row.id` : f.unique ? sample(f).code : sampleOf(f, 1)}`).join(', ')} })`
  const url = `/forms/${path}${tenants ? '/${org.slug}' : ''}`
  const T = []
  if (tenants) T.push(`const org = newOrg()`)
  const inForm = tenants ? ', { orgId: org.id }' : ''
  for (const p of picks.filter((p) => p.required)) T.push(`const ${p.name}Row = seed(${p.table}${inForm})`)
  T.push(`const visitor = ${visitorCode}`)
  T.push(`const newest = async () => (await db.select().from(${opts.plural}).orderBy(desc(${opts.plural}.id)).limit(1))[0]`)
  T.push('')
  T.push(`test('a visitor sends the form; ${opts.assign === 'first-admin' ? 'an admin owns the new row' : 'a team member owns the new row'}, other managers do not see it', async () => {`)
  T.push(`  ${tenants ? `as('admin', { org: org.id })` : `as('admin')`}`)
  T.push(`  const b = as('manager'${tenants ? ', { org: org.id }' : ''})`)
  T.push(`  expect((await anon().request('POST', \`${url}\`, ${leads ? "{ ...visitor(), source: { utm_source: 'test-ads', utm_campaign: 'spring' } }" : 'visitor()'})).body).toEqual({ ok: true })`)
  T.push(`  const row = (await newest())!`)
  T.push(`  const [owner] = await db.select().from(users).where(eq(users.id, row.${ownerKey}))`)
  if (opts.assign === 'first-admin') T.push(`  expect(owner.role).toBe('admin')`)
  else T.push(`  expect(owner.id).toBeGreaterThan(0)`)
  if (!entity.shared) T.push(`  expect((await b.request('GET', \`/${opts.plural}/\${row.id}\`)).status).toBe(404)`)
  if (tenants) T.push(`  expect(row.orgId).toBe(org.id)`)
  if (also) T.push(`  expect((await db.select().from(${also.plural}).where(eq(${also.plural}.${also.linkKey}, row.id)))[0]?.${also.ownerKey}).toBe(owner.id)`)
  if (leads) {
    T.push(`  // Where the visitor came from is kept with the row, and the owner got an e-mail about it.`)
    T.push(`  const [source] = await db.select().from(leadSources).where(and(eq(leadSources.entity, '${opts.plural}'), eq(leadSources.rowId, row.id)))`)
    T.push(`  expect([source.via, source.utmSource, source.utmCampaign]).toEqual(['form:${path}', 'test-ads', 'spring'])`)
    T.push(`  expect((await db.select().from(mailOutbox).where(eq(mailOutbox.to, owner.email))).length).toBeGreaterThan(0)`)
  }
  T.push(`})`)
  T.push('')
  if (tenants) {
    T.push(`test('a form without a known organization is refused; another organization never sees the row', async () => {`)
    T.push(`  as('admin', { org: org.id })`)
    T.push(`  const other = as('admin', { org: newOrg().id })`)
    T.push(`  expect((await anon().request('POST', '/forms/${path}/no-such-organization', visitor(2))).status).toBe(404)`)
    T.push(`  expect((await anon().request('POST', \`${url}\`, visitor(2))).status).toBe(200)`)
    T.push(`  expect((await other.request('GET', \`/${opts.plural}/\${(await newest())!.id}\`)).status).toBe(404)`)
    T.push(`})`)
    T.push('')
  }
  T.push(`test('a bot that fills the hidden field gets ok and stores nothing', async () => {`)
  T.push(`  ${tenants ? `as('admin', { org: org.id })` : `as('admin')`}`)
  T.push(`  const before = (await newest())?.id`)
  T.push(`  expect((await anon().request('POST', \`${url}\`, { ...visitor(3), website: 'spam.example' })).body).toEqual({ ok: true })`)
  T.push(`  expect((await newest())?.id).toBe(before)`)
  T.push(`})`)
  T.push('')
  if (picks.length) {
    const p = picks[0]
    T.push(`test('visitors pick ${p.name} from a list of ids and names; a made-up id is refused', async () => {`)
    T.push(`  ${tenants ? `as('admin', { org: org.id })` : `as('admin')`}`)
    T.push(`  const row = seed(${p.table}${inForm})`)
    T.push(`  const list = (await anon().request('GET', \`${url}/options\`)).body.${p.name}`)
    T.push(`  expect(list.find((o: { id: number }) => o.id === row.id)).toEqual({ id: row.id, name: row.${p.label} })`)
    T.push(`  expect((await anon().request('POST', \`${url}\`, { ...visitor(4), ${p.key}: row.id + 1000 })).status).toBe(400)`)
    if (tenants) {
      T.push(`  // A row of another organization is neither offered nor accepted.`)
      T.push(`  const theirs = seed(${p.table}, { orgId: newOrg().id })`)
      T.push(`  expect(list.some((o: { id: number }) => o.id === theirs.id)).toBe(false)`)
      T.push(`  expect((await anon().request('POST', \`${url}\`, { ...visitor(5), ${p.key}: theirs.id })).status).toBe(400)`)
    }
    T.push(`})`)
    T.push('')
  }
  T.push(`test('one address is rate-limited after 5 sends in 10 minutes', async () => {`)
  T.push(`  ${tenants ? `as('admin', { org: org.id })` : `as('admin')`}`)
  T.push(`  let last = 0`)
  T.push(`  for (let i = 0; i < 6; i++) last = (await anon({ ip: '203.0.113.9' }).request('POST', \`${url}\`, visitor(10 + i))).status`)
  T.push(`  expect(last).toBe(429)`)
  T.push(`})`)
  const testCode = T.join('\n')
  const testHead = [
    `// The public form at /#/${path}: tests written by \`crmrails add form\`. crmrails check runs them.`,
    `import { expect, test } from 'bun:test'`,
    `import { ${used(testCode, ['and', 'desc', 'eq']).join(', ')} } from 'drizzle-orm'`,
    `import { db } from '../db/client'`,
    `import { ${[...new Set([opts.plural, ...(also ? [also.plural] : []), 'users', ...picks.map((p) => p.table), ...(leads ? ['leadSources', 'mailOutbox'] : [])])].join(', ')} } from '../db/schema'`,
    `import { ${used(testCode, ['anon', 'as', 'newOrg', 'seed']).join(', ')} } from './harness'`,
  ]

  const leadsAdded = leads ? ensureLeads(root) : false
  writeFileSync(join(root, files[0]), `${apiHead.join('\n')}\n\n${apiCode}\n`)
  writeFileSync(join(root, files[1]), `${pageHead.join('\n')}\n\n${pageCode}\n`)
  writeFileSync(join(root, files[2]), `${testHead.join('\n')}\n\n${testCode}\n`)
  for (const ins of [
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${router} } from './form-${path}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/forms/${path}', ${router})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${Comp} } from './pages/${Comp}'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}${tenants ? '/:org' : ''}', title: ${tr(title)}, component: ${Comp}, public: true },` },
  ]) {
    insertAtMarker(root, ins)
  }
  if (config.lang === 'ru' && !/[^\x00-\x7f]/.test(title) && !localeKeys(root).has(title)) {
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(title)}: ${lit(title)}, // TODO translate` })
  }
  const tabs = leads ? [opts.plural, ...(also ? [also.plural] : [])].map((p) => leadTable(root, p)).filter(Boolean) : []
  // crmrails try sends the form once as a visitor.
  const fresh = loadConfig(root)
  fresh.forms = { ...fresh.forms, [path]: { entity: opts.plural, fields: fields.map((f) => f.key), ...(also ? { also: also.plural } : {}) } }
  saveConfig(root, fresh)

  const out = [`added public form /#/${path}${tenants ? '/<organization slug>' : ''} (no sign-in) → POST /api/forms/${path}${tenants ? '/<slug>' : ''} creates ${opts.plural}${also ? ` + a linked ${also.singular}` : ''}; answers { ok: true } only${tenants ? '; unknown slug: 404' : ''}`]
  out.push(`  json   ${fields.map((f) => `${f.key}${f.required ? '*' : ''}`).join(', ')}${fields.some((f) => f.required) ? ' (* required)' : ''}; a filled "website" field is a bot: ok, nothing stored`)
  if (picks.length) out.push(`  lists  GET /api/forms/${path}${tenants ? '/<slug>' : ''}/options: id and name of ${picks.map((p) => p.table).join(', ')} (marked public-read), for the visitor to pick`)
  out.push(`  owner  ${opts.assign === 'first-admin' ? 'the first admin' : 'team members in turn'}${tenants ? ' of that organization' : ''} (${leads ? 'LEAD_RULES in app/api/_leads.ts first; ' : ''}FORM_ASSIGN=first-admin|round-robin overrides)${leads ? ', who gets an e-mail' : ''}; 5 sends per 10 min per IP`)
  if (leads) out.push(`  source UTM, referrer and page of each request in lead_sources${tabs.length ? `; a Source tab on ${tabs.join(', ')}` : ''}; on other sites: crmrails add embed ${path} --allow <site>`)
  out.push(`  files  ${files.join(' ')}`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (leadsAdded && migrate) out.push(hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit')) ? `migration: ${generateMigration(root).message}` : 'next: bunx crmrails db')
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

/** The constant `crmrails add entity` named the values of an enum field: DEAL_STAGE. */
function constOf(singular, f) {
  const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
  return `${snake(singular)}_${snake(f.name)}`
}
