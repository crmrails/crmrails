// crmrails add accounts <kind> --record <table> [--sees <table> [--by <field>]]... [--create <table>]... [--reads <table>]... [--signup] [--title <label>]
// Sign-in for people outside the company (residents, dealers, customers, students). Each account belongs to one row of
// --record (a flat, a partner company, a contact) and sees only rows linked to it. Accounts have their own tables,
// cookie and guard: a staff session never opens their routes and theirs never open staff ones or another kind's.
// Writes plain files: the tables, a guard (app/api/_<kind>.ts), sign-in routes, staff routes that invite, the routes of
// their pages, a small cabinet (a shell, list and record pages, a form where --create), and a test.
import { notifyAccount } from './notifications.mjs'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { allowAccountCode } from '../lib/leakfix.mjs'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { addAccountRights, accountRights, ensureRights } from '../lib/rights.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { awaitHelpers } from '../lib/awaits.mjs'
import { addTexts, todoLine } from '../lib/i18n.mjs'
import { ensureTexts, ensureTemplateFiles } from '../lib/upgrade.mjs'
import { totalIsMoney, totalRef } from '../lib/totalrows.mjs'
import { ensureImport } from './total.mjs'
import { an, LIST_MAX, cellOf, fileHref, findTable, formFields, formParts, isChoice, labelOf, linkQueries, lit, localeKeys, pageImports, sampleOf, tr, used, zodOf } from './entity.mjs'

const USAGE = `usage: crmrails add accounts <kind> --record <table> [--sees <table> [--by <field>]]... [--create <table>]... [--reads <table>]... [--signup] [--title <label>]
  <kind>          one word for who they are: resident, dealer, customer, student
  --record flats  each account belongs to one row of this table and sees what is linked to it
  --sees requests [--by flat]  rows of requests whose link to the record is theirs (--by: which link, when there are two)
  --create requests            they may add requests too (linked to their record, whatever they send)
  --reads stock                a --shared table they may look at, every row, read-only
  --signup                     anyone may sign up (a new record is made from their name); without it, staff send invite links
  example: crmrails add accounts resident --record flats --sees requests --create requests`

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')

/** Russian texts of the generated files; English texts derived from table names get a TODO instead. */
export const RU = {
  'Create an account': 'Создать учётную запись',
  'I have an account': 'У меня есть учётная запись',
  'Set your password': 'Задайте пароль',
  'Save and sign in': 'Сохранить и войти',
  Invite: 'Пригласить',
  'Send them this link (it went by e-mail too): {link}': 'Отправьте эту ссылку (она ушла и по почте): {link}',
  'Nobody has access yet': 'Доступа пока ни у кого нет',
  'Your sign-in link': 'Ссылка для входа',
  'Hello, {name}!': 'Здравствуйте, {name}!',
  'Open this link to set your password: {url}': 'Откройте ссылку, чтобы задать пароль: {url}',
  'The link works once and expires in {days} days.': 'Ссылка работает один раз и действует {days} дн.',
  'this invite link was already used or has expired; ask for a new one': 'Ссылка-приглашение уже использована или устарела; попросите новую',
  'this email already has an account; sign in instead': 'У этой почты уже есть учётная запись; войдите',
  'nobody can take this yet: the first account is not created': 'Принять это пока некому: первая учётная запись ещё не создана',
  account: 'учётная запись',
  'My summary': 'Моя сводка',
}

function parseArgs(argv) {
  const out = { kind: null, record: null, sees: [], create: [], reads: [], signup: false, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)(?:=(.*))?$/)
    if (!opt) {
      if (out.kind) throw new Error(`unexpected "${a}"\n${USAGE}`)
      out.kind = a
      continue
    }
    if (opt[1] === 'signup') {
      out.signup = true
      continue
    }
    const value = opt[2] ?? argv[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`--${opt[1]} needs a value\n${USAGE}`)
    if (opt[1] === 'record') out.record = value
    else if (opt[1] === 'sees') out.sees.push({ table: value, by: null })
    else if (opt[1] === 'by') {
      if (!out.sees.length || out.sees.at(-1).by) throw new Error('--by goes right after --sees <table>: --sees requests --by flat')
      out.sees.at(-1).by = value
    } else if (opt[1] === 'create') out.create.push(value)
    else if (opt[1] === 'reads') out.reads.push(value)
    else if (opt[1] === 'title') out.title = value
    else throw new Error(`unknown option --${opt[1]}\n${USAGE}`)
  }
  if (!out.kind) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*$/.test(out.kind) || /s$/.test(out.kind)) throw new Error(`"${out.kind}": name one of them, in camelCase letters, not a plural: resident, dealer, customer`)
  if (['admin', 'manager', 'user', 'staff', 'portal', 'public'].includes(out.kind)) throw new Error(`"${out.kind}" is taken; pick another word for who they are`)
  if (!out.record) throw new Error(`--record <table> is required: the table whose one row an account belongs to\n${USAGE}`)
  for (const t of out.create) if (!out.sees.some((s) => s.table === t)) out.sees.push({ table: t, by: null })
  if (!out.sees.length && !out.reads.length) throw new Error(`an account that sees nothing has nothing to sign in for; add --sees <table> or --reads <table>\n${USAGE}`)
  return out
}

/** The page titles add entity wrote into app/ui/pages.ts (they may be --title labels). */
function titlesOf(root, table) {
  const pages = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  const read = (path) => pages.match(new RegExp(`path: '${path}', title: t\\('((?:\\\\.|[^'])*)'\\)`))?.[1]?.replace(/\\(.)/g, '$1')
  return { title: read(`/${table}`) ?? pascal(words(table)), singular: read(`/${table}/:id`) ?? null }
}

/** What the generator needs about one entity, from crmrails.json (fields with their constant names). */
function entityOf(root, config, table, flag) {
  const ent = config.entities?.[table]
  if (!ent) throw new Error(`${flag} ${table}: no entity ${table} made by crmrails add entity; entities: ${Object.keys(config.entities ?? {}).join(', ') || 'none yet'}`)
  if (!findTable(root, table)) throw new Error(`${flag} ${table}: no table ${table} in app/db`)
  const titles = titlesOf(root, table)
  const fields = (ent.fields ?? []).map((f) => ({ ...f, values: f.values ?? [], refTable: f.ref ?? null, constName: `${snake(ent.singular).toUpperCase()}_${snake(f.name).toUpperCase()}` }))
  return { ...ent, plural: table, Plural: pascal(table), Singular: pascal(ent.singular), fields, title: titles.title, singularTitle: titles.singular ?? pascal(words(ent.singular)), labelField: fields.find((f) => f.key === ent.label) ?? null }
}

export async function addAccounts(argv, { root = findRoot() } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add accounts does not support apps with organizations (--tenants) yet: account tables would need orgId and a check of their own. Staff roles (crmrails add role) do work there')
  const k = opts.kind
  const K = pascal(k)
  if (config.accounts?.[k]) throw new Error(`accounts of kind ${k} exist already; change app/api/${k}.ts by hand`)
  const files = [`app/db/${k}Accounts.ts`, `app/api/_${k}.ts`, `app/api/${k}.ts`, `app/api/${k}-auth.ts`, `app/api/${k}-access.ts`, `app/ui/${K}Shell.tsx`, `app/ui/pages/${K}Join.tsx`, `app/ui/pages/${K}Access.tsx`, `app/ui/pages/${K}Summary.tsx`, `app/test/${k}-accounts.test.ts`]
  const taken = files.filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} exist already; pick another kind`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  for (const p of [k, `${k}-auth`, `${k}-access`]) if (indexText.includes(`'/${p}'`)) throw new Error(`/api/${p} is mounted already in app/api/index.ts; pick another kind`)
  for (const n of [`${k}AuthRoutes`, `${k}AccessRoutes`, `${k}CabinetRoutes`]) if (new RegExp(`\\b${n}\\b`).test(indexText)) throw new Error(`${n} is imported already in app/api/index.ts; pick another kind`)
  for (const t of [`${k}Accounts`, `${k}Sessions`, `${k}Invites`]) if (findTable(root, t)) throw new Error(`a table named ${t} exists already; pick another kind`)

  const rec = entityOf(root, config, opts.record, '--record')
  if (rec.ledger) throw new Error(`--record ${opts.record}: a ledger row is one move, not someone an account can belong to`)
  rec.key = `${rec.singular}Id`
  const reads = opts.reads.map((t) => {
    const r = entityOf(root, config, t, '--reads')
    if (!r.shared) throw new Error(`--reads ${t}: ${t} is owned by managers (made without --shared), so its rows are their private data; an account may read only --shared tables. To show an account its own ${t}, link them to the ${opts.record} row and use --sees ${t}`)
    return r
  })
  const readNames = new Set(opts.reads)
  const sees = opts.sees.map((s) => {
    if (readNames.has(s.table)) throw new Error(`${s.table} is both --sees and --reads; pick one: --sees for the rows linked to the account's ${rec.singular}, --reads for every row of a shared table`)
    const e = entityOf(root, config, s.table, '--sees')
    const links = e.fields.filter((f) => f.ref === opts.record).map((f) => ({ name: f.name, key: f.key, required: f.required }))
    if (e.parent === opts.record) links.unshift({ name: rec.singular, key: `${rec.singular}Id`, required: true })
    let by
    if (s.by) by = links.find((l) => l.name === s.by || l.key === s.by)
    else if (links.length === 1) by = links[0]
    if (!by) {
      throw new Error(
        s.by
          ? `--sees ${s.table} --by ${s.by}: ${s.table} has no link named ${s.by} to ${opts.record}${links.length ? `; links: ${links.map((l) => l.name).join(', ')}` : ''}`
          : links.length
            ? `--sees ${s.table}: it links to ${opts.record} by ${links.map((l) => l.name).join(' and ')}; say which with --by`
            : `--sees ${s.table}: ${s.table} has no link to ${opts.record}; add one (e.g. ${rec.singular}:ref:${opts.record}:required) with crmrails add entity, or pick a table that has it`,
      )
    }
    e.by = by
    e.create = opts.create.includes(s.table)
    // What an account sees of a row: its fields, not the link that makes it theirs, nor links to tables they may not read.
    e.shown = e.fields.filter((f) => f.key !== by.key && (f.type !== 'ref' || readNames.has(f.ref)))
    if (e.create) {
      e.input = e.fields.filter((f) => f.key !== by.key && f.type !== 'status' && f.type !== 'file' && (f.type !== 'ref' || readNames.has(f.ref)))
      const missing = e.fields.filter((f) => f.required && f.key !== by.key && f.type === 'ref' && !readNames.has(f.ref))
      if (missing.length) throw new Error(`--create ${s.table}: ${missing.map((f) => `${f.name} (a link to ${f.ref})`).join(', ')} is required, and an account cannot pick ${missing.map((f) => f.ref).join(', ')}; make it optional, or add --reads ${missing[0].ref} if that table is --shared`)
    }
    return e
  })
  if (new Set(sees.map((e) => e.plural)).size !== sees.length) throw new Error('a table is listed twice in --sees')
  if (opts.signup) {
    const others = rec.fields.filter((f) => f.required && f.key !== rec.labelField?.key && f.type !== 'status')
    if (!rec.labelField || rec.labelField.type !== 'text' || others.length || rec.parent) {
      throw new Error(`--signup makes ${an(rec.singular)} from the sign-up form, which asks a name only; ${opts.record} needs ${others.map((f) => f.name).concat(rec.parent ? [rec.parent] : []).join(', ') || 'a text name field'} too. Leave out --signup (staff send invite links) or make those optional`)
    }
  }
  const title = opts.title ?? K
  const roles = true
  // The totals of their record (crmrails add total): balance owed, hours logged; shown on their summary page.
  const totals = Object.values(config.totals ?? {})
    .filter((x) => x.table === opts.record)
    .map((x) => ({ name: x.name, ref: totalRef(x), expr: x.expr, label: x.label ?? pascal(words(x.name)), money: totalIsMoney(config, x) }))
  const a = { k, K, rec, sees, reads, signup: opts.signup, title, roles, lang: config.lang, totals }

  const snap = takeSnapshot(root, `before add accounts ${k}`)
  const written = {
    [`app/db/${k}Accounts.ts`]: dbFile(a),
    [`app/api/_${k}.ts`]: guardFile(a),
    [`app/api/${k}-auth.ts`]: authFile(a),
    [`app/api/${k}-access.ts`]: accessFile(a),
    [`app/api/${k}.ts`]: routesFile(a),
    [`app/ui/${K}Shell.tsx`]: shellFile(a),
    [`app/ui/pages/${K}Join.tsx`]: joinPage(a),
    [`app/ui/pages/${K}Access.tsx`]: accessPage(a),
    [`app/ui/pages/${K}Summary.tsx`]: summaryPage(a),
    [`app/test/${k}-accounts.test.ts`]: testFile(a),
  }
  for (const e of [...sees, ...reads]) written[`app/ui/pages/${K}${e.Plural}.tsx`] = cabinetPage(a, e)
  for (const [rel, text] of Object.entries(written)) writeFileSync(join(root, rel), text)
  // Apps made before the sign-in basics get the password helpers the auth routes use.
  ensureTemplateFiles(root, ['app/api/_password.ts'])
  ensureTexts(root, ['Set a new password', 'Hello, {name}. To set a new password, open this link within 30 minutes: {link} If you did not ask for it, ignore this message.', 'Forgot your password?', 'If this e-mail has an account, a link to set a new password is on its way. It works for 30 minutes.'])

  const inserts = [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${k}Accounts'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${k}AuthRoutes } from './${k}-auth'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${k}AccessRoutes } from './${k}-access'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${k}CabinetRoutes } from './${k}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${k}-auth', ${k}AuthRoutes)` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${k}-access', ${k}AccessRoutes)` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${k}', ${k}CabinetRoutes)` },
    { file: 'app/ui/App.tsx', marker: 'app-imports', line: `import { ${K}Shell } from './${K}Shell'` },
    { file: 'app/ui/App.tsx', marker: 'shells', line: `if (path === '/${k}' || portal?.page.path.startsWith('/${k}/')) return <${K}Shell page={portal?.page} params={portal?.params ?? {}} />` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${K}Join } from './pages/${K}Join'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${K}Summary } from './pages/${K}Summary'` },
    // Their first page: their own record and its totals.
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/summary', title: t('My summary'), component: ${K}Summary, portal: true },` },
  ]
  for (const e of [...sees, ...reads]) {
    const comps = e.by ? `${K}${e.Plural}, ${K}${e.Singular}` : `${K}${e.Plural}`
    inserts.push({ file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${comps} } from './pages/${K}${e.Plural}'` })
    inserts.push({ file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/${e.plural}', title: ${tr(e.title)}, component: ${K}${e.Plural}, portal: true },` })
    if (e.by) inserts.push({ file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/${e.plural}/:id', title: ${tr(e.singularTitle)}, component: ${K}${e.Singular}, portal: true },` })
  }
  inserts.push({ file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/join/:token', title: ${tr(title)}, component: ${K}Join, public: true },` })
  const card = `app/ui/pages/${rec.Singular}Card.tsx`
  const cardText = existsSync(join(root, card)) ? readFileSync(join(root, card), 'utf8') : ''
  const tab = cardText.includes(`// crmrails:${rec.singular}-tabs`) && cardText.includes(`// crmrails:${rec.singular}-imports`)
  if (tab) {
    inserts.push({ file: card, marker: `${rec.singular}-imports`, line: `import { ${K}Access } from './${K}Access'` })
    inserts.push({ file: card, marker: `${rec.singular}-tabs`, line: `{ key: '${k}-access', title: ${tr(`${title} access`)}, content: <${K}Access ${rec.key}={r.id} /> },` })
  }
  for (const ins of inserts) insertAtMarker(root, ins)
  // Tables and fields were given their texts by add entity; what is still missing gets a TODO.
  const names = [`${title} access`, `New ${words(sees.find((e) => e.create)?.singular ?? 'record')}`]
  for (const e of [...sees, ...reads]) names.push(e.title, e.singularTitle, ...e.fields.map(labelOf))
  const todo = addTexts(root, { known: RU, own: opts.title ? [title] : [], names: [...(opts.title ? [] : [title]), ...new Set(names)] })
  const fresh = loadConfig(root)
  fresh.accounts = {
    ...(fresh.accounts ?? {}),
    [k]: { record: opts.record, recordKey: rec.key, sees: sees.map((e) => ({ table: e.plural, by: e.by.key, ...(e.create ? { create: true } : {}) })), reads: opts.reads, signup: opts.signup },
  }
  saveConfig(root, fresh)
  const rightsAdded = addAccountRights(root, k, opts.record, accountRights(fresh.accounts[k]))

  const out = [`added ${k} accounts: each belongs to one ${rec.singular} (${opts.record}) and sees ${[...sees.map((e) => `its ${e.plural}${e.create ? ' (and adds them)' : ''}`), ...reads.map((r) => `every ${r.plural} row, read-only`)].join(', ')}`]
  out.push(`  sign-in /#/${k} (cookie ${k}_sid, separate from staff): ${opts.signup ? 'sign-up open to anyone, or ' : ''}an invite link staff send from ${tab ? `the "${title} access" tab of /#/${opts.record}/:id` : `POST /api/${k}-access { ${rec.key}, email, name }`}`)
  out.push(`  api    /api/${k}-auth (me, join, login, logout${opts.signup ? ', signup' : ''}) · /api/${k}-access (staff: invite, list, remove) · /api/${k}/<table> (their rows: ${[...sees.map((e) => `${e.plural} GET${e.create ? ' POST' : ''}`), ...reads.map((r) => `${r.plural} GET`)].join(', ')})`)
  out.push(`  pages  /#/${k}/summary (their ${rec.singular} and its totals${totals.length ? `: ${totals.map((x) => x.name).join(', ')}` : '; add total on ' + opts.record + ' adds them'}), ${[...sees, ...reads].map((e) => `/#/${k}/${e.plural}`).join(', ')}, /#/${k}/join/<token>`)
  out.push(`  files  ${Object.keys(written).join(' ')}`)
  out.push(`  rules  every query in app/api/${k}.ts keeps mine(c.get('account'), <table>.${sees[0]?.by.key ?? rec.key}); what they see of a row: the *Fields objects at its top`)
  if (!tab) out.push(`  by hand: ${card} has no tabs marker; put <${K}Access ${rec.key}={…} /> from ./${K}Access where staff should invite`)
  if (rightsAdded) out.push(`  rights app/rights.ts ACCOUNT_RIGHTS.${k}: what they see (check compares their answers with it); staff invite only with create on ${opts.record} there`)
  if (config.notifications) out.push(`  notify ${notifyAccount(root, k).join(' ')}: "Where to notify me" in their cabinet (/#/${k}/notifications)`)
  out.push(`snapshot: ${snap}`)
  if (todo.length) out.push(todoLine(root, todo))
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
  else out.push('next: bunx crmrails db')
  out.push('next: bunx crmrails check, then bunx crmrails try')
  console.log(out.join('\n'))
  return 0
}

// ---------------------------------------------------------------------------- server files

function dbFile({ k, K, rec }) {
  const R = rec.key
  const col = snake(R)
  return `// ${K} accounts: people outside the company with their own sign-in (crmrails add accounts). Each account belongs to
// one ${words(rec.singular)} and sees only rows linked to it. Separate from staff users: own tables, own cookie, own guard.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { ${rec.plural} } from './${rec.plural}'

export const ${k}Accounts = sqliteTable(
  '${snake(k)}_accounts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // The ${words(rec.singular)} this account belongs to; several accounts may share one. Deleting it removes their access.
    ${R}: integer('${col}')
      .notNull()
      .references(() => ${rec.plural}.id, { onDelete: 'cascade' }),
    email: text('email').notNull().unique(),
    name: text('name').notNull(),
    passwordHash: text('password_hash').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('${snake(k)}_accounts_${col.replace(/_id$/, '')}').on(t.${R})],
)

export const ${k}Sessions = sqliteTable('${snake(k)}_sessions', {
  id: text('id').primaryKey(),
  accountId: integer('account_id')
    .notNull()
    .references(() => ${k}Accounts.id, { onDelete: 'cascade' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
})

/** One-time links: invites from staff, and forgot-password links (accountId: the one account the link resets). Only the SHA-256 of the token is stored. */
export const ${k}Invites = sqliteTable('${snake(k)}_invites', {
  tokenHash: text('token_hash').primaryKey(),
  ${R}: integer('${col}')
    .notNull()
    .references(() => ${rec.plural}.id, { onDelete: 'cascade' }),
  accountId: integer('account_id').references(() => ${k}Accounts.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  name: text('name').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  usedAt: integer('used_at', { mode: 'timestamp' }),
})
`
}

function guardFile({ k, K, rec, sees }) {
  const R = rec.key
  const S = sees[0]
  return `// ${K} accounts (crmrails add accounts): their session and the filter for their rows. Their own cookie and guard: a staff
// session never opens ${an(words(k))} route, and ${an(words(k))} session never opens a staff route or another kind's.
//   File header:  // crmrails:account ${k}
//   Router:       new Hono<AccountEnv>().use('*', requireAccount)
//   Every query:  .where(mine(c.get('account'), ${S ? `${S.plural}.${S.by.key}` : `<table>.${R}`}))
//   New rows:     ${R}: c.get('account').${R} — never from the request body
//   Per table:    .use('/<table>/*', allowAccount('<table>')) — what app/rights.ts ACCOUNT_RIGHTS.${k} gives them, without its hidden columns
import { createMiddleware } from 'hono/factory'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { and, eq, gt } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { db } from '../db/client'
import { ${k}Accounts, ${k}Sessions } from '../db/schema'
import { ACCOUNT_RIGHTS } from '../rights'
import { actionOf, strip } from './_rights'

export const COOKIE = '${snake(k)}_sid'
const SESSION_DAYS = 30

export type Account = { id: number; ${R}: number; email: string; name: string }
export type AccountEnv = { Variables: { account: Account } }

export async function accountFromSession(sid: string | undefined): Promise<Account | null> {
  if (!sid) return null
  const [row] = await db
    .select({ id: ${k}Accounts.id, ${R}: ${k}Accounts.${R}, email: ${k}Accounts.email, name: ${k}Accounts.name })
    .from(${k}Sessions)
    .innerJoin(${k}Accounts, eq(${k}Accounts.id, ${k}Sessions.accountId))
    .where(and(eq(${k}Sessions.id, hashToken(sid)), gt(${k}Sessions.expiresAt, new Date())))
  return row ?? null
}

/** A signed-in ${words(k)}, or 401. Sets c.get('account'). */
export const requireAccount = createMiddleware<AccountEnv>(async (c, next) => {
  const account = await accountFromSession(getCookie(c, COOKIE))
  if (!account) throw new HTTPException(401, { message: 'sign in first' })
  c.set('account', account)
  await next()
})

${allowAccountCode(k)}
/** Filter for "rows of this ${words(k)}": the row's link to ${rec.plural} is the account's ${words(rec.singular)}. */
export function mine(account: Account, column: SQLiteColumn) {
  return eq(column, account.${R})
}

/** A new session; the cookie gets the id, the table only its hash (a copy of the database signs nobody in). */
export async function startSession(accountId: number) {
  const id = crypto.randomUUID() + crypto.randomUUID()
  await db.insert(${k}Sessions).values({ id: hashToken(id), accountId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86400_000) })
  return id
}

export const cookieOptions = {
  httpOnly: true,
  sameSite: 'Lax' as const,
  path: '/',
  secure: process.env.NODE_ENV === 'production',
  maxAge: SESSION_DAYS * 86400,
}

export const hashToken = (token: string) => new Bun.CryptoHasher('sha256').update(token).digest('hex')
`
}

/** Who on the team owns what an account adds (and the record made at sign-up): code for one function. */
function teamOwner({ k, rec }, { forRecord = false } = {}) {
  if (!rec.shared && !forRecord) {
    return [
      `/** Who on the team owns what ${an(words(k))} adds: the owner of their ${words(rec.singular)}. */`,
      `async function teamOwner(account: Account) {`,
      `  const [linked] = await db.select({ ownerId: ${rec.plural}.ownerId }).from(${rec.plural}).where(eq(${rec.plural}.id, account.${rec.key}))`,
      `  if (!linked) notFound('${words(rec.singular)}')`,
      `  return linked.ownerId`,
      `}`,
    ]
  }
  return [
    `/** Who on the team owns what ${an(words(k))} ${forRecord ? 'signs up with' : 'adds'}: the first admin${rec.shared ? ` (${rec.plural} are shared, nobody owns one)` : ''}. */`,
    `async function teamOwner() {`,
    `  const [admin] = await db.select({ id: users.id }).from(users).where(eq(users.role, 'admin')).orderBy(asc(users.id)).limit(1)`,
    `  if (!admin) throw new HTTPException(503, { message: 'nobody can take this yet: the first account is not created' })`,
    `  return admin.id`,
    `}`,
  ]
}

function authFile(a) {
  const { k, K, rec, signup } = a
  const R = rec.key
  const label = rec.labelField
  const L = []
  L.push(`// crmrails:public — ${words(k)} sign-in (crmrails add accounts): open before signing in, every write rate-limited.`)
  L.push(signup ? `// Accounts come from staff invites (POST /api/${k}-access) or from sign-up, which makes a new ${words(rec.singular)}.` : `// Accounts come from staff invites (POST /api/${k}-access); there is no sign-up.`)
  const body = []
  body.push(`const password = z.string().min(8)`)
  body.push('')
  if (signup) body.push(...teamOwner(a, { forRecord: true }), '')
  body.push(`export const ${k}AuthRoutes = new Hono()`)
  body.push(`  .get('/me', async (c) => {`)
  body.push(`    const account = await accountFromSession(getCookie(c, COOKIE))`)
  if (label) {
    body.push(`    const [linked] = account ? await db.select({ label: ${rec.plural}.${label.key} }).from(${rec.plural}).where(eq(${rec.plural}.id, account.${R})) : []`)
    body.push(`    return c.json({ account: account ? { name: account.name, email: account.email, record: String(linked?.label ?? '') } : null, signup: ${signup} })`)
  } else body.push(`    return c.json({ account: account ? { name: account.name, email: account.email, record: '' } : null, signup: ${signup} })`)
  body.push(`  })`)
  body.push(`  // An invite link: set a password, get signed in. Each link works once, for 7 days.`)
  body.push(`  .post('/join', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ token: z.string().min(10), password })), async (c) => {`)
  body.push(`    const { token, password } = c.req.valid('json')`)
  body.push(`    const [invite] = await db`)
  body.push(`      .select()`)
  body.push(`      .from(${k}Invites)`)
  body.push(`      .where(and(eq(${k}Invites.tokenHash, hashToken(token)), isNull(${k}Invites.usedAt), gt(${k}Invites.expiresAt, new Date())))`)
  body.push(`    if (!invite) throw new HTTPException(410, { message: 'this invite link was already used or has expired; ask for a new one' })`)
  body.push(`    const [existing] = await db.select({ id: ${k}Accounts.id }).from(${k}Accounts).where(eq(${k}Accounts.email, invite.email))`)
  body.push(`    // An invite to an e-mail that already has an account answers 409; that person signs in or uses "Forgot your password?".`)
  body.push(`    if (existing && invite.accountId !== existing.id) throw new HTTPException(409, { message: 'this email already has an account; sign in instead' })`)
  body.push(`    const passwordHash = await hashPassword(password)`)
  body.push(`    const accountId = await db.transaction(async (tx) => {`)
  body.push(`      await tx.update(${k}Invites).set({ usedAt: new Date() }).where(eq(${k}Invites.tokenHash, invite.tokenHash))`)
  body.push(`      // A forgot-password link names its account: a new password, and every other session ends.`)
  body.push(`      if (existing) {`)
  body.push(`        await tx.update(${k}Accounts).set({ passwordHash }).where(eq(${k}Accounts.id, existing.id))`)
  body.push(`        await tx.delete(${k}Sessions).where(eq(${k}Sessions.accountId, existing.id))`)
  body.push(`        return existing.id`)
  body.push(`      }`)
  body.push(`      const [created] = await tx.insert(${k}Accounts).values({ ${R}: invite.${R}, email: invite.email, name: invite.name, passwordHash }).returning({ id: ${k}Accounts.id })`)
  body.push(`      return created.id`)
  body.push(`    })`)
  body.push(`    setCookie(c, COOKIE, await startSession(accountId), cookieOptions)`)
  body.push(`    return c.json({ ok: true })`)
  body.push(`  })`)
  body.push(`  // Forgot password: the same answer for any address; an account gets a one-time link (30 minutes) to /join, which sets a new password.`)
  body.push(`  .post('/forgot', rateLimit({ max: 5, windowSec: 600 }), body(z.object({ email: z.email().toLowerCase() })), async (c) => {`)
  body.push(`    const { email } = c.req.valid('json')`)
  body.push(`    const [account] = await db.select().from(${k}Accounts).where(eq(${k}Accounts.email, email))`)
  body.push(`    if (account) {`)
  body.push(`      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')`)
  body.push(`      await db.insert(${k}Invites).values({ tokenHash: hashToken(token), ${R}: account.${R}, accountId: account.id, email, name: account.name, expiresAt: new Date(Date.now() + 30 * 60_000) })`)
  body.push(`      const link = \`\${(process.env.APP_URL ?? new URL(c.req.url).origin).replace(/\\/$/, '')}/#/${k}/join/\${token}\``)
  body.push(`      await sendMail({`)
  body.push(`        to: email,`)
  body.push(`        subject: t('Set a new password'),`)
  body.push(`        text: t('Hello, {name}. To set a new password, open this link within 30 minutes: {link} If you did not ask for it, ignore this message.', { name: account.name, link }),`)
  body.push(`      })`)
  body.push(`    }`)
  body.push(`    return c.json({ ok: true })`)
  body.push(`  })`)
  body.push(`  .post('/login', rateLimit({ max: 10, windowSec: 300 }), body(z.object({ email: z.email().toLowerCase(), password })), async (c) => {`)
  body.push(`    const { email, password } = c.req.valid('json')`)
  body.push(`    const [account] = await db.select().from(${k}Accounts).where(eq(${k}Accounts.email, email))`)
  body.push(`    if (!account || !(await verifyPassword(password, account.passwordHash))) throw new HTTPException(401, { message: 'wrong email or password' })`)
  body.push(`    setCookie(c, COOKIE, await startSession(account.id), cookieOptions)`)
  body.push(`    return c.json({ ok: true })`)
  body.push(`  })`)
  body.push(`  .post('/logout', rateLimit({ max: 30, windowSec: 60 }), async (c) => {`)
  body.push(`    const sid = getCookie(c, COOKIE)`)
  body.push(`    if (sid) await db.delete(${k}Sessions).where(eq(${k}Sessions.id, hashToken(sid)))`)
  body.push(`    deleteCookie(c, COOKIE, { path: '/' })`)
  body.push(`    return c.json({ ok: true })`)
  body.push(`  })`)
  if (signup) {
    const owner = rec.shared ? 'createdBy' : 'ownerId'
    body.push(`  // Anyone may sign up (crmrails add accounts --signup): a new ${words(rec.singular)} named after them, owned by the first admin.`)
    body.push(`  .post('/signup', rateLimit({ max: 5, windowSec: 3600 }), body(z.object({ name: z.string().trim().min(1).max(200), email: z.email().toLowerCase(), password })), async (c) => {`)
    body.push(`    const { name, email, password } = c.req.valid('json')`)
    body.push(`    if ((await db.select({ id: ${k}Accounts.id }).from(${k}Accounts).where(eq(${k}Accounts.email, email))).length) {`)
    body.push(`      throw new HTTPException(409, { message: 'this email already has an account; sign in instead' })`)
    body.push(`    }`)
    body.push(`    const owner = await teamOwner()`)
    body.push(`    const passwordHash = await hashPassword(password)`)
    body.push(`    const accountId = await db.transaction(async (tx) => {`)
    body.push(`      const [linked] = await tx.insert(${rec.plural}).values({ ${label.key}: name, ${owner}: owner }).returning({ id: ${rec.plural}.id })`)
    body.push(`      const [created] = await tx.insert(${k}Accounts).values({ ${R}: linked.id, email, name, passwordHash }).returning({ id: ${k}Accounts.id })`)
    body.push(`      return created.id`)
    body.push(`    })`)
    body.push(`    setCookie(c, COOKIE, await startSession(accountId), cookieOptions)`)
    body.push(`    return c.json({ ok: true })`)
    body.push(`  })`)
  }
  const code = body.join('\n')
  L.push(`import { Hono } from 'hono'`)
  L.push(`import { getCookie, setCookie, deleteCookie } from 'hono/cookie'`)
  L.push(`import { HTTPException } from 'hono/http-exception'`)
  L.push(`import { z } from 'zod'`)
  L.push(`import { ${used(code, ['and', 'asc', 'eq', 'gt', 'isNull']).join(', ')} } from 'drizzle-orm'`)
  L.push(`import { db } from '../db/client'`)
  L.push(`import { ${used(code, [rec.plural, `${k}Accounts`, `${k}Invites`, `${k}Sessions`, 'users']).join(', ')} } from '../db/schema'`)
  L.push(`import { rateLimit } from './_guard'`)
  L.push(`import { body } from './_validate'`)
  L.push(`import { COOKIE, accountFromSession, cookieOptions, hashToken, startSession } from './_${k}'`)
  L.push(`import { hashPassword, verifyPassword } from './_password'`)
  L.push(`import { sendMail } from './_mail'`)
  L.push(`import { t } from '../i18n'`)
  return L.join('\n') + '\n\n' + code + '\n'
}

function accessFile({ k, K, rec, roles }) {
  const R = rec.key
  return `// Staff give ${words(k)}s access to one ${words(rec.singular)}: an invite link (shown once and e-mailed; only its SHA-256 is stored),
// the accounts of ${an(words(rec.singular))}, removing one. Only someone who sees the ${words(rec.singular)} (visibleTo) can. Generated by \`crmrails add accounts\`.
import { Hono } from 'hono'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${rec.plural}, ${k}Accounts, ${k}Invites } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { assertVisible, notFound } from './_owned'
import { allow } from './_rights'
import { hashToken } from './_${k}'
import { sendMail } from './_mail'
import { t } from '../i18n'

const INVITE_DAYS = 7

export const ${k}AccessRoutes = new Hono<Env>()
  .use('*', requireUser, allow('${rec.plural}'))
  // ?${R}=5: who has access to that ${words(rec.singular)}.
  .get('/', query(z.object({ ${R}: z.coerce.number().int() })), async (c) => {
    const { ${R} } = c.req.valid('query')
    await assertVisible(c.get('user'), ${rec.plural}, ${R}, '${words(rec.singular)}')
    return c.json(
      await db
        .select({ id: ${k}Accounts.id, name: ${k}Accounts.name, email: ${k}Accounts.email, createdAt: ${k}Accounts.createdAt })
        .from(${k}Accounts)
        .where(eq(${k}Accounts.${R}, ${R})),
    )
  })
  .post('/', body(z.object({ ${R}: z.number().int(), email: z.email().toLowerCase(), name: z.string().trim().min(1).max(200) })), async (c) => {
    const { ${R}, email, name } = c.req.valid('json')
    await assertVisible(c.get('user'), ${rec.plural}, ${R}, '${words(rec.singular)}')
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
    const expiresAt = new Date(Date.now() + INVITE_DAYS * 86400_000)
    await db.insert(${k}Invites).values({ tokenHash: hashToken(token), ${R}, email, name, expiresAt })
    // The same link by e-mail (mail_outbox; delivered only when MAIL_PROVIDER is set). APP_URL makes it absolute.
    const url = \`\${(process.env.APP_URL ?? new URL(c.req.url).origin).replace(/\\/$/, '')}/#/${k}/join/\${token}\`
    await sendMail({
      to: email,
      subject: t('Your sign-in link'),
      text: [t('Hello, {name}!', { name }), t('Open this link to set your password: {url}', { url }), t('The link works once and expires in {days} days.', { days: INVITE_DAYS })].join('\\n\\n'),
    })
    return c.json({ link: \`/#/${k}/join/\${token}\`, expiresAt })
  })
  .delete('/:id', async (c) => {
    const [account] = await db.select({ ${R}: ${k}Accounts.${R} }).from(${k}Accounts).where(eq(${k}Accounts.id, Number(c.req.param('id'))))
    if (!account) notFound('account')
    await assertVisible(c.get('user'), ${rec.plural}, account.${R}, 'account')
    await db.delete(${k}Accounts).where(eq(${k}Accounts.id, Number(c.req.param('id'))))
    return c.json({ ok: true })
  })
`
}

/** The column object of a row an account sees: { id, <fields>, <link>Name, createdAt }. */
function fieldsOf(e, fields, joins) {
  return `{ id: ${e.plural}.id, ${fields.map((f) => `${f.key}: ${e.plural}.${f.key}`).join(', ')}${joins.map((j) => `, ${j.alias}: ${j.table}.${j.label}`).join('')}, createdAt: ${e.plural}.createdAt }`
}

/** Links of a row to tables the account may read and that have a name to show: joined for that name. */
function joinsOf(e, a) {
  return e.shown
    .filter((f) => f.type === 'ref')
    .map((f) => {
      const r = a.reads.find((x) => x.plural === f.ref)
      return r?.labelField ? { key: f.key, table: r.plural, label: r.labelField.key, alias: `${f.name}Name` } : null
    })
    .filter(Boolean)
}

/**
 * GET /<table>/:id/<field> (/:n for a list of files) for each file field of a table the account sees: the file of a row
 * the same filter lets them see (`where`: their rows; null: every row of a shared --reads table). Read-only: an account
 * does not upload or remove files.
 */
function downloads(e, where) {
  const T = e.plural
  const out = []
  for (const f of e.fields.filter((x) => x.type === 'file')) {
    const id = `eq(${T}.id, Number(c.req.param('id')))`
    out.push(`  // ${pascal(words(f.name))}: sent only when the ${words(e.singular)} is ${where ? 'theirs' : 'readable'}, as on the staff route.`)
    out.push(`  .get('/${T}/:id/${f.key}${f.many ? '/:n' : ''}', async (c) => {`)
    out.push(`    const [row] = await db.select({ files: ${T}.${f.key} }).from(${T}).where(${where ? `and(${id}, ${where})` : id})`)
    out.push(f.many ? `    const file = row?.files?.[Number(c.req.param('n'))]` : `    const file = row?.files`)
    out.push(`    if (!file) notFound('file')`)
    out.push(`    return sendStored(c, file.path, { name: file.name, mime: file.mime, inline: true })`)
    out.push(`  })`)
  }
  return out
}

function routesFile(a) {
  const { k, K, rec, sees, reads } = a
  const R = rec.key
  const B = []
  B.push(`const page = z.object({ limit: z.coerce.number().int().min(1).max(${LIST_MAX}).default(50), offset: z.coerce.number().int().min(0).default(0) })`)
  B.push('')
  const consts = new Set()
  for (const e of sees) {
    const joins = joinsOf(e, a)
    B.push(`/** What ${an(words(k))} sees of each of their ${words(e.plural)}: its fields; not who on the team owns it, nor links to what they may not read. */`)
    B.push(`const ${e.singular}Fields = ${fieldsOf(e, e.shown, joins)}`)
    for (const f of e.shown.filter(isChoice)) consts.add(f.constName)
    if (e.create) {
      B.push(`const new${e.Singular} = z.object({`)
      for (const f of e.input) {
        B.push(`  ${f.key}: ${zodOf(f)},`)
        if (isChoice(f)) consts.add(f.constName)
      }
      B.push(`})`)
    }
    B.push('')
  }
  for (const r of reads) {
    r.shown = r.fields.filter((f) => f.type !== 'ref')
    B.push(`/** What ${an(words(k))} sees of the shared ${words(r.plural)}: every row, these fields, read-only. */`)
    B.push(`const ${r.singular}Fields = ${fieldsOf(r, r.shown, [])}`)
    B.push('')
  }
  if (sees.some((e) => e.create)) B.push(...teamOwner(a), '')
  const uniqueInput = sees.some((e) => e.create && e.input.some((f) => f.unique))
  if (uniqueInput) {
    B.push(`/** A duplicate of a unique value answers 409, naming only the field. */`)
    B.push(`async function refuseDuplicates<T>(save: () => PromiseLike<T>): Promise<T> {`)
    B.push(`  try {`)
    B.push(`    return await save()`)
    B.push(`  } catch (e) {`)
    B.push(`    if (uniqueViolation(e)) throw new HTTPException(409, { message: 'this value already exists' })`)
    B.push(`    throw e`)
    B.push(`  }`)
    B.push(`}`)
    B.push('')
  }
  const rt = rec.plural
  B.push(`/**`)
  B.push(` * What ${an(words(k))} sees of their own ${words(rec.singular)} on their summary page: its name and its totals (crmrails add total adds`)
  B.push(` * new ones here). A function: a total over a period (this year) is taken on every call.`)
  B.push(` */`)
  B.push(`const summaryFields = () => ({`)
  B.push(`  id: ${rt}.id,`)
  if (rec.labelField) B.push(`  ${rec.labelField.key}: ${rt}.${rec.labelField.key},`)
  for (const x of a.totals) B.push(`  ${x.name}: ${x.ref},`)
  B.push(`  // crmrails:${k}-summary`)
  B.push(`})`)
  B.push('')
  B.push(`export const ${k}CabinetRoutes = new Hono<AccountEnv>()`)
  B.push(`  .use('*', requireAccount)`)
  B.push(`  // What app/rights.ts ACCOUNT_RIGHTS.${k} gives them on each table (403 otherwise), without the columns it hides.`)
  B.push(`  .use('/summary', allowAccount('${rt}'))`)
  for (const e of [...sees, ...reads]) B.push(`  .use('/${e.plural}/*', allowAccount('${e.plural}'))`)
  B.push(`  // Their own ${words(rec.singular)} only: its id is the account's ${R}.`)
  B.push(`  .get('/summary', async (c) => {`)
  B.push(`    const [row] = await db.select(summaryFields()).from(${rt}).where(mine(c.get('account'), ${rt}.id))`)
  B.push(`    if (!row) notFound('${words(rec.singular)}')`)
  B.push(`    return c.json(row)`)
  B.push(`  })`)
  for (const e of sees) {
    const T = e.plural
    const joins = joinsOf(e, a)
    const from = (where) => `db.select(${e.singular}Fields).from(${T})${joins.map((j) => `.leftJoin(${j.table}, eq(${j.table}.id, ${T}.${j.key}))`).join('')}.where(${where})`
    B.push(`  .get('/${T}', query(page), async (c) => {`)
    B.push(`    const f = c.req.valid('query')`)
    B.push(`    const where = mine(c.get('account'), ${T}.${e.by.key})`)
    B.push(`    const rows = await ${from('where')}.orderBy(desc(${T}.id)).limit(f.limit).offset(f.offset)`)
    B.push(`    const [{ total }] = await db.select({ total: count() }).from(${T}).where(where)`)
    B.push(`    return c.json({ rows, total })`)
    B.push(`  })`)
    B.push(`  .get('/${T}/:id', async (c) => {`)
    B.push(`    const [row] = await ${from(`and(eq(${T}.id, Number(c.req.param('id'))), mine(c.get('account'), ${T}.${e.by.key}))`)}`)
    B.push(`    if (!row) notFound('${words(e.singular)}')`)
    B.push(`    return c.json(row)`)
    B.push(`  })`)
    B.push(...downloads(e, `mine(c.get('account'), ${T}.${e.by.key})`))
    if (e.create) {
      const owner = e.shared ? 'createdBy' : 'ownerId'
      B.push(`  // A new ${words(e.singular)} is always linked to the account's own ${words(rec.singular)}, whatever the body says.`)
      B.push(`  .post('/${T}', body(new${e.Singular}), async (c) => {`)
      B.push(`    const account = c.get('account')`)
      B.push(`    const data = c.req.valid('json')`)
      for (const f of e.input.filter((f) => f.type === 'ref')) {
        B.push(`    if (data.${f.key} != null && !(await db.select({ id: ${f.ref}.id }).from(${f.ref}).where(eq(${f.ref}.id, data.${f.key}))).length) notFound('${words(f.name)}')`)
      }
      B.push(`    const owner = await teamOwner(${rec.shared ? '' : 'account'})`)
      const insert = `db.insert(${T}).values({ ...data, ${e.by.key}: account.${R}, ${owner}: owner }).returning({ id: ${T}.id })`
      B.push(`    const [{ id }] = await ${e.input.some((f) => f.unique) ? `refuseDuplicates(() => ${insert})` : insert}`)
      B.push(`    return c.json((await ${from(`eq(${T}.id, id)`)})[0])`)
      B.push(`  })`)
    }
  }
  for (const r of reads) {
    const T = r.plural
    B.push(`  .get('/${T}', query(page), async (c) => {`)
    B.push(`    const f = c.req.valid('query')`)
    B.push(`    const rows = await db.select(${r.singular}Fields).from(${T}).orderBy(desc(${T}.id)).limit(f.limit).offset(f.offset)`)
    B.push(`    const [{ total }] = await db.select({ total: count() }).from(${T})`)
    B.push(`    return c.json({ rows, total })`)
    B.push(`  })`)
    B.push(`  .get('/${T}/:id', async (c) => {`)
    B.push(`    const [row] = await db.select(${r.singular}Fields).from(${T}).where(eq(${T}.id, Number(c.req.param('id'))))`)
    B.push(`    if (!row) notFound('${words(r.singular)}')`)
    B.push(`    return c.json(row)`)
    B.push(`  })`)
    B.push(...downloads(r, null))
  }
  const code = B.join('\n')
  const tables = [...new Set([...sees.map((e) => e.plural), ...reads.map((r) => r.plural), rec.plural, ...sees.flatMap((e) => joinsOf(e, a).map((j) => j.table)), ...sees.flatMap((e) => (e.create ? e.input.filter((f) => f.type === 'ref').map((f) => f.ref) : []))])]
  const H = []
  H.push(`// crmrails:account ${k}`)
  H.push(`// The routes of ${words(k)}s' own pages: rows linked to their ${words(rec.singular)} only${reads.length ? `, and the shared ${reads.map((r) => words(r.plural)).join(', ')} read-only` : ''}.`)
  H.push(`// Generated by \`crmrails add accounts\`; edit freely. Every query of their rows keeps mine(c.get('account'), <table>.<link>);`)
  H.push(`// crmrails check calls each route as another ${words(k)} and as staff, and fails on a leak.`)
  H.push(`import { Hono } from 'hono'`)
  if (code.includes('HTTPException')) H.push(`import { HTTPException } from 'hono/http-exception'`)
  H.push(`import { z } from 'zod'`)
  H.push(`import { ${used(code, ['and', 'asc', 'count', 'desc', 'eq']).join(', ')} } from 'drizzle-orm'`)
  H.push(`import { ${used(code, ['db', 'uniqueViolation']).join(', ')} } from '../db/client'`)
  H.push(`import { ${[...tables, ...used(code, ['users']), ...[...consts].filter((c) => used(code, [c]).length)].join(', ')} } from '../db/schema'`)
  if (a.totals.length) H.push(`import { ${a.totals.map((x) => x.expr).join(', ')} } from '../db/totals'`)
  H.push(`import { ${used(code, ['body', 'query']).join(', ')} } from './_validate'`)
  H.push(`import { notFound } from './_owned'`)
  if (code.includes('sendStored(')) H.push(`import { sendStored } from './_files'`)
  H.push(`import { ${['allowAccount', 'mine', 'requireAccount', ...(code.includes('account: Account') ? ['type Account'] : []), 'type AccountEnv'].join(', ')} } from './_${k}'`)
  return H.join('\n') + '\n\n' + code + '\n'
}

// ---------------------------------------------------------------------------- pages

function shellFile({ k, K, title, signup }) {
  const text = `// ${K}s' own pages (crmrails add accounts): their sign-in (cookie ${snake(k)}_sid), their navigation, nothing of the staff app.
import { useEffect, useState, type FormEvent } from 'react'
import { client, call } from './api'
import { pages } from './pages'
import { ParamsContext, usePath } from './App'
import { AuthCard, Avatar, Button, CabinetNav, ErrorText, Field, Icon, Input, Loading, Menu, ModeSwitch, PublicHeader, Toasts, iconFor, useAction, useQuery, type Page } from './kit'
import { t } from '../i18n'

/** The pages of ${words(k)}s: paths under /${k}/. */
const own = pages.filter((p) => p.portal && p.path.startsWith('/${k}/'))

export function ${K}Shell({ page, params }: { page?: Page; params: Record<string, string> }) {
  const me = useQuery(() => call(client.api['${k}-auth'].me.$get()))
  const path = usePath()
  useEffect(() => {
    window.addEventListener('crmrails:signed-out', me.reload)
    return () => window.removeEventListener('crmrails:signed-out', me.reload)
  }, [me.reload])

  if (!me.data) return <Loading error={me.error} />
  if (!me.data.account) return <SignIn signup={me.data.signup} onDone={me.reload} />
  const menu = own.filter((p) => !p.hidden && !p.path.includes(':'))
  const current = page ?? menu[0]
  const Current = current.component
  const signOut = async () => {
    await call(client.api['${k}-auth'].logout.$post())
    me.reload()
  }
  const account = me.data.account
  return (
    <div className="cr-public">
      <PublicHeader
        end={
          <>
            <span className="cr-account-tag">{account.record || ${tr(title)}}</span>
            <Menu
              label={t('Your account')}
              button={
                <>
                  <Avatar name={account.name} />
                  <span>{account.name}</span>
                  <Icon name="chevron-down" size={14} />
                </>
              }
            >
              <div className="cr-menu__head">{account.name}</div>
              <div className="cr-menu__label">{t('Theme')}</div>
              <ModeSwitch />
              <div className="cr-sep" />
              <button type="button" className="cr-menu-item cr-menu-item--danger" role="menuitem" data-close onClick={signOut}>
                <Icon name="log-out" />
                {t('Sign out')}
              </button>
            </Menu>
          </>
        }
      />
      <CabinetNav links={menu.map((p) => ({ href: \`#\${p.path}\`, label: p.title, icon: p.icon ?? iconFor(p.path), current: p === current || path.startsWith(p.path + '/') }))} />
      <main className="cr-public__main">
        <ParamsContext.Provider value={params}>
          <Current key={path} />
        </ParamsContext.Provider>
      </main>
      <Toasts />
    </div>
  )
}

function SignIn({ signup, onDone }: { signup: boolean; onDone: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  // @signup
  const [form, setForm] = useState({ name: '', email: '', password: '' })
  const action = useAction(async () => {
    @send
    onDone()
  })
  // Forgot password: a one-time link to the e-mail (30 minutes); the answer is the same whether the account exists or not.
  const [sent, setSent] = useState(false)
  const forgot = useAction(async () => {
    await call(client.api['@k-auth'].forgot.$post({ json: { email: form.email } }))
    setSent(true)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    action.run()
  }
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value })
  return (
    <AuthCard title={mode === 'signup' ? t('Create an account') : t('Sign in')}>
        <form onSubmit={submit}>
          {mode === 'signup' && (
            <Field label={t('Name')}>
              <Input value={form.name} onChange={set('name')} required />
            </Field>
          )}
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={set('email')} required />
          </Field>
          <Field label={t('Password')}>
            <Input type="password" value={form.password} onChange={set('password')} minLength={8} required />
          </Field>
          <ErrorText error={action.error} />
          <Button busy={action.busy}>{mode === 'signup' ? t('Create an account') : t('Sign in')}</Button>
          {mode === 'login' && (
            <Button type="button" variant="ghost" disabled={!form.email || forgot.busy} onClick={() => forgot.run()}>
              {t('Forgot your password?')}
            </Button>
          )}
          {sent && <p className="cr-muted">{t('If this e-mail has an account, a link to set a new password is on its way. It works for 30 minutes.')}</p>}
          <ErrorText error={forgot.error} />
          {signup && (
            <Button type="button" variant="ghost" onClick={() => setMode(mode === 'signup' ? 'login' : 'signup')}>
              {mode === 'signup' ? t('I have an account') : t('Create an account')}
            </Button>
          )}
        </form>
    </AuthCard>
  )
}
`
  const send = signup
    ? `if (mode === 'signup') await call(client.api['${k}-auth'].signup.$post({ json: form }))\n    else await call(client.api['${k}-auth'].login.$post({ json: { email: form.email, password: form.password } }))`
    : `// No sign-up for ${words(k)}s (crmrails add accounts without --signup): staff send invite links.\n    if (mode === 'login') await call(client.api['${k}-auth'].login.$post({ json: { email: form.email, password: form.password } }))`
  return text.replace('  // @signup\n', '').replace('@send', send).replace("'@k-auth'", `'${k}-auth'`)
}

function joinPage({ k, K }) {
  return `// /#/${k}/join/<token>: ${an(words(k))} sets a password from the invite link and is signed in. Generated by \`crmrails add accounts\`.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { AuthCard, Button, ErrorText, Field, Input, useAction } from '../kit'
import { t } from '../../i18n'

export function ${K}Join() {
  const { token } = useParams<{ token: string }>()
  const [password, setPassword] = useState('')
  const join = useAction(async () => {
    await call(client.api['${k}-auth'].join.$post({ json: { token, password } }))
    window.location.hash = '/${k}'
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    join.run()
  }
  return (
    <AuthCard title={t('Set your password')}>
        <form onSubmit={submit}>
          <Field label={t('Password')}>
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} required />
          </Field>
          <ErrorText error={join.error} />
          <Button busy={join.busy}>{t('Save and sign in')}</Button>
        </form>
    </AuthCard>
  )
}
`
}

function accessPage({ k, K, rec }) {
  const R = rec.key
  return `// Who of the ${words(k)}s may sign in for one ${words(rec.singular)}: a tab on its page. Generated by \`crmrails add accounts\`.
// An invite link works once, for 7 days; it is shown here once and e-mailed.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, ErrorText, Field, Input, Table, date, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

export function ${K}Access({ ${R} }: { ${R}: number }) {
  const accounts = useQuery(() => call(client.api['${k}-access'].$get({ query: { ${R}: String(${R}) } })), [${R}])
  const [form, setForm] = useState({ name: '', email: '' })
  const [link, setLink] = useState<string | null>(null)
  const invite = useAction(async () => {
    const sent = await call(client.api['${k}-access'].$post({ json: { ${R}, ...form } }))
    setLink(window.location.origin + sent.link)
    setForm({ name: '', email: '' })
  })
  const remove = useAction(async (id: number) => {
    await call(client.api['${k}-access'][':id'].$delete({ param: { id: String(id) } }))
    accounts.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    invite.run()
  }
  return (
    <div className="cr-stack">
      <ErrorText error={accounts.error ?? remove.error} />
      <Table
        rows={accounts.data}
        empty={t('Nobody has access yet')}
        columns={[
          { key: 'name', title: t('Name'), render: (a) => a.name },
          { key: 'email', title: t('Email'), render: (a) => a.email },
          { key: 'since', title: t('Since'), render: (a) => date(a.createdAt) },
          { key: 'x', title: '', render: (a) => <Button variant="secondary" onClick={() => remove.run(a.id)}>{t('Remove')}</Button> },
        ]}
      />
      <form onSubmit={submit} className="cr-form-grid">
        <Field label={t('Name')}>
          <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
        </Field>
        <Field label={t('Email')}>
          <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
        </Field>
        <ErrorText error={invite.error} />
        <Button disabled={invite.busy}>{t('Invite')}</Button>
      </form>
      {link && <p>{t('Send them this link (it went by e-mail too): {link}', { link })}</p>}
    </div>
  )
}
`
}

/** A list page of one table for an account (and, for rows linked to them, its record page and an add form). */
function cabinetPage(a, e) {
  const { k, K } = a
  const own = !!e.by
  const api = `client.api.${k}.${e.plural}`
  const url = `/${k}/${e.plural}`
  const joins = own ? joinsOf(e, a) : []
  // The shapes the entity.mjs helpers take: fields with their links, read from the account's routes.
  const link = (f) => {
    const r = a.reads.find((x) => x.plural === f.ref)
    const label = r?.labelField?.key ?? null
    return { key: f.key, name: f.name, table: f.ref, label, alias: `${f.name}Name`, query: `${f.ref}List`, url: `${k}.${f.ref}`, listArgs: `{ query: { limit: '${LIST_MAX}' } }`, items: `${f.ref}List.data?.rows`, hasCard: false }
  }
  const shown = e.shown.map((f) => (f.type === 'ref' ? { ...f, link: { ...link(f), label: joins.some((j) => j.key === f.key) ? link(f).label : null } } : f))
  const view = { plural: e.plural, fields: shown, flow: null, status: null, parent: null, links: [] }
  const labelCell = e.labelField && shown.includes(e.labelField) ? `r.${e.labelField.key} || '#' + r.id` : "'#' + r.id"
  const first = own ? `<a href={link('${url}/:id', { id: r.id })}>{${labelCell}}</a>` : labelCell
  const cols = [`{ key: 'name', title: ${tr(e.labelField && shown.includes(e.labelField) ? labelOf(e.labelField) : e.singularTitle)}, render: (r) => ${first} }`]
  // File links go to the account's own download route (/api/<kind>/<table>/:id/<field>), which checks the row is theirs.
  const at = { url: `${k}/${e.plural}` }
  for (const f of shown.filter((f) => f !== e.labelField)) cols.push(`{ key: '${f.key}', title: ${tr(labelOf(f))}, render: (r) => ${cellOf(f, 'r', at)} }`)
  cols.push(`{ key: 'createdAt', title: t('Added'), render: (r) => date(r.createdAt) }`)
  const L = []
  L.push(`const PAGE = 50`)
  let form = null
  if (own && e.create) {
    const input = e.input.map((f) => (f.type === 'ref' ? { ...f, link: link(f) } : f))
    form = { plural: e.plural, fields: input, flow: null, status: null, parent: null, links: input.filter((f) => f.type === 'ref').map((f) => f.link) }
    L.push(`const empty = { ${formParts(form).init.join(', ')} }`)
  }
  L.push('')
  L.push(`export function ${K}${e.Plural}() {`)
  L.push(`  const [offset, setOffset] = useState(0)`)
  L.push(`  const rows = useQuery(() => call(${api}.$get({ query: { limit: String(PAGE), offset: String(offset) } })), [offset])`)
  if (form) {
    L.push(...linkQueries(form, '  '))
    L.push(`  const [form, setForm] = useState(empty)`)
    L.push(`  const add = useAction(async () => {`)
    L.push(`    const f = form`)
    L.push(`    await call(${api}.$post({ json: { ${formParts(form).toJson.join(', ')} } }))`)
    L.push(`    setForm(empty)`)
    L.push(`    rows.reload()`)
    L.push(`  })`)
    L.push(`  const submit = (e: FormEvent) => {`)
    L.push(`    e.preventDefault()`)
    L.push(`    add.run()`)
    L.push(`  }`)
    L.push(`  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })`)
  }
  L.push(`  return (`)
  L.push(`    <div className="cr-stack">`)
  L.push(`      <PageHeader title={${tr(e.title)}} count={rows.data?.total} />`)
  L.push(`      <ErrorText error={rows.error} />`)
  L.push(`      <Table`)
  L.push(`        rows={rows.data?.rows}`)
  L.push(`        columns={[`)
  for (const c of cols) L.push(`          ${c},`)
  L.push(`        ]}`)
  L.push(`      />`)
  L.push(`      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`)
  if (form) {
    L.push(`      <Card title={${tr(`New ${words(e.singular)}`)}}>`)
    L.push(`        <form onSubmit={submit} className="cr-form-grid">`)
    L.push(formFields(form, 10))
    L.push(`          <ErrorText error={add.error} />`)
    L.push(`          <Button busy={add.busy}>{t('Send')}</Button>`)
    L.push(`        </form>`)
    L.push(`      </Card>`)
  }
  L.push(`    </div>`)
  L.push(`  )`)
  L.push(`}`)
  if (own) {
    const fileValue = (f) => `<FileField files={${f.many ? `r.${f.key} ?? []` : `r.${f.key} ? [r.${f.key}] : []`}} href={${f.many ? `(n) => ${fileHref(at, f, 'r', 'n')}` : `() => ${fileHref(at, f, 'r')}`}} />`
    const items = shown.map((f) => `{ label: ${tr(labelOf(f))}, value: ${f.type === 'file' ? fileValue(f) : cellOf(f, 'r', at)} }`)
    items.push(`{ label: t('Added'), value: date(r.createdAt) }`)
    const S = tr(e.singularTitle)
    L.push('')
    L.push(`export function ${K}${e.Singular}() {`)
    L.push(`  const { id } = useParams<{ id: string }>()`)
    L.push(`  const row = useQuery(() => call(${api}[':id'].$get({ param: { id } })), [id])`)
    L.push(`  const r = row.data`)
    L.push(`  if (!r) return <Card title={${S}}>{row.error ? <ErrorText error={row.error} /> : <Skeleton />}</Card>`)
    L.push(`  return (`)
    L.push(`    <div className="cr-stack">`)
    L.push(`      <PageHeader back={{ href: link('${url}'), label: ${tr(e.title)} }} title={${e.labelField && shown.includes(e.labelField) ? `String(r.${e.labelField.key} || ${S} + ' #' + r.id)` : `${S} + ' #' + r.id`}} />`)
    L.push(`      <Card title={t('Details')}>`)
    L.push(`        <DetailList`)
    L.push(`          items={[`)
    for (const i of items) L.push(`            ${i},`)
    L.push(`          ]}`)
    L.push(`        />`)
    L.push(`      </Card>`)
    L.push(`    </div>`)
    L.push(`  )`)
    L.push(`}`)
  }
  const code = L.join('\n')
  const head = `// ${pascal(words(e.plural))} ${an(words(k))} account sees${own ? ` (those linked to its ${words(a.rec.singular)})` : ' (shared, read-only)'}: /#${url}${own ? ` and /#${url}/<id>` : ''}.\n// Generated by \`crmrails add accounts\`; the API (app/api/${k}.ts) answers ${own ? 'only those rows' : 'every row, nothing to change'}.`
  const fields = [...shown, ...(form?.fields ?? [])].filter((f, i, all) => all.findIndex((x) => x.key === f.key) === i)
  const imports = pageImports({ ...view, fields }, code, { params: own })
  return `${head}\n${imports}\n\n${code}\n`
}

/** /#/<kind>/summary: the account's own record, its name and its totals. */
function summaryPage({ k, K, rec, totals }) {
  const cell = (x) => (x.money ? `money(r.${x.name})` : `r.${x.name}`)
  const L = []
  L.push(`// The summary ${an(words(k))} sees of their own ${words(rec.singular)}: its name and its totals. Generated by \`crmrails add accounts\`;`)
  L.push(`// data from GET /api/${k}/summary (app/api/${k}.ts, summaryFields). crmrails add total on ${rec.plural} adds a line here.`)
  L.push(`import { client, call } from '../api'`)
  L.push(`import { ${['Card', 'DetailList', 'ErrorText', ...(totals.some((x) => x.money) ? ['money'] : []), 'useQuery'].join(', ')} } from '../kit'`)
  L.push(`import { t } from '../../i18n'`)
  L.push('')
  L.push(`export function ${K}Summary() {`)
  L.push(`  const row = useQuery(() => call(client.api.${k}.summary.$get()))`)
  L.push(`  const r = row.data`)
  L.push(`  if (!r) return <Card title={t('My summary')}>{row.error ? <ErrorText error={row.error} /> : <p className="cr-muted">{t('Loading…')}</p>}</Card>`)
  L.push(`  return (`)
  L.push(`    <Card title={${rec.labelField ? `String(r.${rec.labelField.key} || t('My summary'))` : `t('My summary')`}}>`)
  L.push(`      <DetailList`)
  L.push(`        items={[`)
  for (const x of totals) L.push(`          { label: ${tr(x.label)}, value: ${cell(x)} },`)
  L.push(`          // crmrails:${k}-summary-items`)
  L.push(`        ]}`)
  L.push(`      />`)
  L.push(`    </Card>`)
  L.push(`  )`)
  L.push(`}`)
  return L.join('\n') + '\n'
}

/**
 * A new total (crmrails add total) of a table that accounts belong to: on their summary (GET /api/<kind>/summary and its
 * page). Returns what it changed, for the summary of add total; nothing when the files lost their markers.
 */
export function addToSummaries(root, config, t) {
  const done = []
  for (const [k, acc] of Object.entries(config.accounts ?? {})) {
    if (acc.record !== t.table) continue
    const api = `app/api/${k}.ts`
    const page = `app/ui/pages/${pascal(k)}Summary.tsx`
    const apiText = existsSync(join(root, api)) ? readFileSync(join(root, api), 'utf8') : ''
    if (!apiText.includes(`// crmrails:${k}-summary`)) {
      done.push(`not on the ${k} summary: ${api} has no "// crmrails:${k}-summary" line; add ${t.name}: ${t.ref} to what GET /summary selects`)
      continue
    }
    insertAtMarker(root, { file: api, marker: `${k}-summary`, line: `${t.name}: ${t.ref},` })
    writeFileSync(join(root, api), ensureImport(readFileSync(join(root, api), 'utf8'), [t.expr], '../db/totals'))
    const pageText = existsSync(join(root, page)) ? readFileSync(join(root, page), 'utf8') : ''
    if (pageText.includes(`// crmrails:${k}-summary-items`)) {
      insertAtMarker(root, { file: page, marker: `${k}-summary-items`, line: `{ label: ${tr(t.label)}, value: ${t.money ? `money(r.${t.name})` : `r.${t.name}`} },` })
      if (t.money) writeFileSync(join(root, page), ensureImport(readFileSync(join(root, page), 'utf8'), ['money'], '../kit'))
    }
    done.push(`${k} accounts see it on /#/${k}/summary (GET /api/${k}/summary)`)
  }
  return done
}

// ---------------------------------------------------------------------------- test

function testFile(a) {
  const { k, K, rec, sees } = a
  const R = rec.key
  const S = sees.find((e) => e.create) ?? sees[0]
  const owned = !rec.shared
  const T = []
  T.push(`/** A ${words(k)} of ${words(rec.singular)} \`${R}\`, signed in: request(method, '/${k}/...', json?) calls /api with their cookie. */`)
  T.push(`async function ${k}(${R}: number) {`)
  T.push(`  const [account] = await db.insert(${k}Accounts).values({ ${R}, email: \`${k}-\${crypto.randomUUID()}@example.test\`, name: 'Test ${words(k)}', passwordHash: 'x' }).returning()`)
  T.push(`  const sid = crypto.randomUUID()`)
  T.push(`  await db.insert(${k}Sessions).values({ id: hashToken(sid), accountId: account.id, expiresAt: new Date(Date.now() + 86400_000) })`)
  T.push(`  return { account, request: (method: string, path: string, json?: unknown) => send(\`\${COOKIE}=\${sid}\`, method, path, json) }`)
  T.push(`}`)
  T.push('')
  T.push(`async function send(cookie: string, method: string, path: string, json?: unknown) {`)
  T.push(`  const headers: Record<string, string> = { 'content-type': 'application/json' }`)
  T.push(`  if (cookie) headers.cookie = cookie`)
  T.push(`  const res = await api.request(\`/api\${path}\`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }, { ip: \`test-${k}-\${crypto.randomUUID()}\` })`)
  T.push(`  return { status: res.status, cookie: res.headers.get('set-cookie') ?? '', body: await res.json().catch(() => null) }`)
  T.push(`}`)
  T.push('')
  if (S) {
    const P = S.plural
    T.push(`test('${an(words(k))} sees only the ${words(P)} of their own ${words(rec.singular)}', async () => {`)
    T.push(`  const mine = seed(${rec.plural})`)
    T.push(`  const theirs = seed(${rec.plural})`)
    T.push(`  const a = ${k}(mine.id)`)
    T.push(`  const own = seed(${P}, { ${S.by.key}: mine.id })`)
    T.push(`  const other = seed(${P}, { ${S.by.key}: theirs.id })`)
    T.push(`  const list = await a.request('GET', '/${k}/${P}')`)
    T.push(`  expect(list.status).toBe(200)`)
    T.push(`  expect(list.body.rows.map((r: { id: number }) => r.id)).toEqual([own.id])`)
    T.push(`  expect((await a.request('GET', \`/${k}/${P}/\${other.id}\`)).status).toBe(404)`)
    T.push(`})`)
    T.push('')
  }
  const F = sees.map((e) => ({ e, f: e.fields.find((x) => x.type === 'file') })).find((x) => x.f)
  if (F) {
    const P = F.e.plural
    const f = F.f
    T.push(`test('${an(words(k))} downloads the ${words(f.name)} of ${an(words(F.e.singular))} of their own ${words(rec.singular)}, never another one\\'s', async () => {`)
    T.push(`  const mine = seed(${rec.plural})`)
    T.push(`  const theirs = seed(${rec.plural})`)
    T.push(`  // A file as the staff upload route stores it: the bytes under UPLOADS_DIR, { path, name, mime, size } in the column.`)
    T.push(`  const file = { path: \`test/\${crypto.randomUUID()}.pdf\`, name: 'test.pdf', mime: 'application/pdf', size: 27 }`)
    T.push(`  mkdirSync(join(UPLOADS_DIR, 'test'), { recursive: true })`)
    T.push(`  writeFileSync(join(UPLOADS_DIR, file.path), '%PDF-1.4 crmrails test file')`)
    const value = f.many ? '[file]' : 'file'
    T.push(`  const own = seed(${P}, { ${F.e.by.key}: mine.id, ${f.key}: ${value} })`)
    T.push(`  const other = seed(${P}, { ${F.e.by.key}: theirs.id, ${f.key}: ${value} })`)
    T.push(`  const a = ${k}(mine.id)`)
    const at = (id) => `\`/${k}/${P}/\${${id}}/${f.key}${f.many ? '/0' : ''}\``
    T.push(`  expect((await a.request('GET', ${at('own.id')})).status).toBe(200)`)
    T.push(`  expect((await a.request('GET', ${at('other.id')})).status).toBe(404)`)
    T.push(`})`)
    T.push('')
  }
  if (S?.create) {
    const P = S.plural
    const refs = S.input.filter((f) => f.type === 'ref' && f.required)
    const vals = S.input.filter((f) => f.type !== 'ref' && (f.required || f.unique)).map((f) => `${f.key}: ${sampleOf(f, 1)}`)
    for (const f of refs) vals.push(`${f.key}: seed(${f.ref}).id`)
    T.push(`test('${an(words(S.singular))} ${an(words(k))} adds is of their ${words(rec.singular)}, whatever the body says${owned ? `, and the owner of the ${words(rec.singular)} sees it` : ''}', async () => {`)
    T.push(owned ? `  const owner = as('manager')` : `  const owner = as('admin')`)
    T.push(`  const mine = seed(${rec.plural}${owned ? ', { ownerId: owner.user.id }' : ''})`)
    T.push(`  const theirs = seed(${rec.plural})`)
    T.push(`  const created = await ${k}(mine.id).request('POST', '/${k}/${P}', { ${[...vals, `${S.by.key}: theirs.id`].join(', ')} })`)
    T.push(`  expect(created.status).toBe(200)`)
    T.push(`  const seen = await owner.request('GET', \`/${P}/\${created.body.id}\`)`)
    T.push(`  expect(seen.status).toBe(200)`)
    T.push(`  expect(seen.body.${S.by.key}).toBe(mine.id)`)
    T.push(`})`)
    T.push('')
  }
  T.push(`test('${an(words(k))} sees the summary of their own ${words(rec.singular)}, never another one', async () => {`)
  T.push(`  const mine = seed(${rec.plural})`)
  T.push(`  const theirs = seed(${rec.plural})`)
  T.push(`  expect((await ${k}(mine.id).request('GET', '/${k}/summary')).body.id).toBe(mine.id)`)
  T.push(`  expect((await ${k}(theirs.id).request('GET', '/${k}/summary')).body.id).toBe(theirs.id)`)
  T.push(`  expect((await send('', 'GET', '/${k}/summary')).status).toBe(401)`)
  T.push(`})`)
  T.push('')
  const staffPath = S ? `/${S.plural}` : `/${rec.plural}`
  const ownPath = S ? `/${k}/${S.plural}` : `/${k}/${a.reads[0].plural}`
  T.push(`test('${words(k)}s and staff never open each other\\'s routes', async () => {`)
  T.push(`  const a = ${k}(seed(${rec.plural}).id)`)
  T.push(`  expect((await a.request('GET', '${staffPath}')).status).toBe(401)`)
  T.push(`  expect((await a.request('GET', '/users/names')).status).toBe(401)`)
  T.push(`  expect((await as('admin').request('GET', '${ownPath}')).status).toBe(401)`)
  T.push(`})`)
  T.push('')
  T.push(`test('${owned ? `only staff who see the ${words(rec.singular)} invite ${an(words(k))}` : `staff invite ${an(words(k))}`}; the link works once and signs them in', async () => {`)
  T.push(owned ? `  const owner = as('manager')` : `  const owner = as('admin')`)
  T.push(`  const linked = seed(${rec.plural}${owned ? ', { ownerId: owner.user.id }' : ''})`)
  T.push(`  const invite = { ${R}: linked.id, email: \`new-\${crypto.randomUUID()}@example.test\`, name: 'New ${words(k)}' }`)
  if (owned) T.push(`  expect((await as('manager').request('POST', '/${k}-access', invite)).status).toBe(404)`)
  T.push(`  const sent = await owner.request('POST', '/${k}-access', invite)`)
  T.push(`  expect(sent.status).toBe(200)`)
  T.push(`  const token = String(sent.body.link).split('/').pop()`)
  T.push(`  const joined = await send('', 'POST', '/${k}-auth/join', { token, password: 'secret-123' })`)
  T.push(`  expect(joined.status).toBe(200)`)
  T.push(`  expect(joined.cookie).toContain(\`\${COOKIE}=\`)`)
  T.push(`  expect((await send(joined.cookie.split(';')[0], 'GET', '${ownPath}')).status).toBe(200)`)
  T.push(`  expect((await send('', 'POST', '/${k}-auth/join', { token, password: 'secret-123' })).status).toBe(410)`)
  T.push(`})`)
  T.push('')
  T.push(`test('an invite to the e-mail of an existing account changes nothing on it: not its password, sessions or ${words(rec.singular)}', async () => {`)
  T.push(`  const a = ${k}(seed(${rec.plural}).id)`)
  T.push(`  const other = seed(${rec.plural})`)
  T.push(`  const sent = await as('admin').request('POST', '/${k}-access', { ${R}: other.id, email: a.account.email, name: 'Someone else' })`)
  T.push(`  const token = String(sent.body.link).split('/').pop()`)
  T.push(`  expect((await send('', 'POST', '/${k}-auth/join', { token, password: 'taken-over-123' })).status).toBe(409)`)
  T.push(`  const [after] = await db.select().from(${k}Accounts).where(eq(${k}Accounts.id, a.account.id))`)
  T.push(`  expect([after.${R}, after.passwordHash]).toEqual([a.account.${R}, a.account.passwordHash])`)
  T.push(`  expect((await a.request('GET', '${ownPath}')).status).toBe(200)`)
  T.push(`})`)
  T.push('')
  T.push(`test('a forgotten password: the same answer for any e-mail; the link sets a new password once and ends the other sessions', async () => {`)
  T.push(`  const a = ${k}(seed(${rec.plural}).id)`)
  T.push(`  const unknown = await send('', 'POST', '/${k}-auth/forgot', { email: 'nobody-${k}@example.test' })`)
  T.push(`  const known = await send('', 'POST', '/${k}-auth/forgot', { email: a.account.email })`)
  T.push(`  expect([known.status, known.body]).toEqual([unknown.status, unknown.body])`)
  T.push(`  const [mail] = await db.select().from(mailOutbox).where(eq(mailOutbox.to, a.account.email)).orderBy(desc(mailOutbox.id)).limit(1)`)
  T.push(`  const token = String(mail?.text.match(/#\\/${k}\\/join\\/([\\w-]+)/)?.[1])`)
  T.push(`  const joined = await send('', 'POST', '/${k}-auth/join', { token, password: 'new-secret-123' })`)
  T.push(`  expect(joined.status).toBe(200)`)
  T.push(`  expect((await a.request('GET', '${ownPath}')).status).toBe(401)`)
  T.push(`  expect((await send('', 'POST', '/${k}-auth/login', { email: a.account.email, password: 'new-secret-123' })).status).toBe(200)`)
  T.push(`  expect((await send('', 'POST', '/${k}-auth/join', { token, password: 'other-secret-123' })).status).toBe(410)`)
  T.push(`})`)
  const code = T.join('\n')
  const H = []
  H.push(`// ${K} accounts: tests written by \`crmrails add accounts\`. crmrails check runs them, and its probe calls every`)
  H.push(`// route as another ${words(k)} and as staff. Add the rules of what ${words(k)}s may do here.`)
  H.push(`import { expect, test } from 'bun:test'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { desc, eq } from 'drizzle-orm'`)
  if (F) H.push(`import { mkdirSync, writeFileSync } from 'node:fs'`, `import { join } from 'node:path'`, `import { UPLOADS_DIR } from '../api/_files'`)
  const tables = [...new Set([rec.plural, ...(S ? [S.plural] : []), ...(F ? [F.e.plural] : []), ...(S?.create ? S.input.filter((f) => f.type === 'ref' && f.required).map((f) => f.ref) : []), `${k}Accounts`, `${k}Sessions`, 'mailOutbox'])]
  H.push(`import { ${tables.join(', ')} } from '../db/schema'`)
  H.push(`import { api } from '../api'`)
  H.push(`import { COOKIE, hashToken } from '../api/_${k}'`)
  H.push(`import { as, seed } from './harness'`)
  return H.join('\n') + '\n\n' + awaitHelpers(code, ['as', 'seed', 'newOrg', k]) + '\n'
}
