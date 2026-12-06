// The app as crmrails knows it, one JSON object (crmrails status --json): tables and fields, who may do what with each,
// public pages and writes, messages and scheduled jobs, payments, integrations (names of .env keys, never values), deploy
// targets. Built from the app's code (app/rights.ts and app/db through src/status/read.ts, pages.ts and app/api as text) and
// crmrails.json; the same function reads a snapshot (.crmrails/snapshots/<id>) or a git ref, so two models can be compared
// (crmrails changes, src/lib/changes.mjs). MODEL_VERSION changes only when a field changes meaning or goes away.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { FRAMEWORK_ROOT } from './paths.mjs'
import { run } from './run.mjs'

export const MODEL_VERSION = 1
const ACTIONS = ['read', 'create', 'update', 'delete', 'export', 'reassign']
/** Tables that keep the machinery going (sign-in, logs, the scheduler): not described to the owner one by one. */
export const SYSTEM_TABLE = /^(sessions|auth_tokens|invites|activities|hook_deliveries|job_runs|mail_outbox|notify_codes|notify_contacts|payment_events|reminders_sent|lead_sources)$|_(sessions|invites|tokens|codes)$|^__/
/** Which integration a key of .env belongs to (the first match). */
const INTEGRATIONS = [
  ['payments', /^(STRIPE_|PAYMENTS_|PAY_)/],
  ['email', /^(MAIL_|RESEND_|POSTMARK_|SMTP_)/],
  ['telegram', /^TELEGRAM_/],
  ['sms', /^(SMS_|TWILIO_|VONAGE_|NEXMO_|MESSAGEBIRD_)/],
  ['backups', /^BACKUP_S3_/],
  ['servers', /^(HETZNER_|DIGITALOCEAN_|HCLOUD_|DO_)/],
  ['webhooks', /^HOOK_/],
]

const words = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const readText = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : '')
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

const pick = (env, keys) => Object.fromEntries(keys.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]))

/**
 * Run src/status/read.ts once for several folders of the app (the app, snapshots, unpacked git refs): their rights and
 * tables. Throws when bun is missing; a folder whose code does not load gets { error }. cwd: where it runs (the app root,
 * or an empty temporary folder for a git ref the person trusted with --trust-ref); it needs node_modules there.
 */
export function readCode(root, dirs, { cwd = root } = {}) {
  const r = spawnSync('bun', ['--no-env-file', join(FRAMEWORK_ROOT, 'src', 'status', 'read.ts'), ...dirs], {
    cwd,
    encoding: 'utf8',
    // The two files are imported, that is run, with the file access of this user: whatever they open by path, they can
    // read. What they do not get: the variables of this environment (only the paths below; DATABASE_* point at nothing)
    // and the values of .env (bun does not load it: --no-env-file). So only code that is the app's own runs here: the app,
    // its snapshots, and git commits already in the history of HEAD (gitModel refuses others unless --trust-ref).
    env: { ...pick(process.env, ['PATH', 'HOME', 'TMPDIR', 'SYSTEMROOT', 'USERPROFILE', 'TEMP', 'TMP']), DATABASE_PATH: ':memory:', DATABASE_URL: 'pglite:memory', NODE_ENV: 'test' },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (r.error?.code === 'ENOENT') throw new Error('bun is needed to read the app (https://bun.sh)')
  if (r.status !== 0) throw new Error(`could not read the app: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}

/** The node_modules folder the app's drizzle-orm comes from (the app's own, or one of a folder above it). */
function modulesOf(root) {
  for (let d = root; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules', 'drizzle-orm'))) return join(d, 'node_modules')
    if (dirname(d) === d) throw new Error('drizzle-orm is not installed in this app: run "bun install" first')
  }
}

/** Names of the keys set (non-empty) in .env and .env.production; values are never read into the model. */
export function envKeys(dir) {
  const keys = new Set()
  for (const f of ['.env', '.env.production']) {
    for (const line of readText(join(dir, f)).split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(\S)?/)
      if (m && m[2] !== undefined && m[2] !== '#') keys.add(m[1])
    }
  }
  return [...keys].sort()
}

/** The app's dictionary for lang (app/locales/<lang>.ts and its packs): English → translation. */
export function dictionary(dir, lang) {
  const out = {}
  if (!lang || lang === 'en') return out
  const ldir = join(dir, 'app', 'locales')
  if (!existsSync(ldir)) return out
  for (const f of readdirSync(ldir).filter((f) => new RegExp(`^${lang}(\\.[\\w-]+)?\\.ts$`).test(f))) {
    for (const line of readText(join(ldir, f)).split('\n')) {
      const m = line.match(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:\s*(['"])((?:\\.|(?!\3).)*)\3/)
      // A text left in English for the agent to translate is no translation.
      if (m && !/TODO translate/.test(line)) out[m[2].replace(/\\(.)/g, '$1')] = m[4].replace(/\\(.)/g, '$1')
    }
  }
  return out
}

/** Entries of app/ui/pages.ts: path, the English title of t('…'), and who opens it. */
function pagesOf(dir) {
  const out = []
  for (const line of readText(join(dir, 'app', 'ui', 'pages.ts')).split('\n')) {
    if (line.trim().startsWith('//')) continue
    const m = line.match(/\{\s*path:\s*(['"`])([^'"`]+)\1(.*)\}/)
    if (!m) continue
    const title = m[3].match(/title:\s*t\(\s*(['"])((?:\\.|(?!\1).)*)\1/)?.[2] ?? m[3].match(/title:\s*(['"])((?:\\.|(?!\1).)*)\1/)?.[2] ?? m[2]
    out.push({ path: m[2], title, role: m[3].match(/\brole:\s*['"]([\w-]+)['"]/)?.[1] ?? null, public: /\bpublic:\s*true/.test(m[3]), portal: /\bportal:\s*true/.test(m[3]) })
  }
  return out
}

/** The header comments of a file: where crmrails:public, crmrails:hook and crmrails:account <kind> are. */
function headerOf(text) {
  const head = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!t.startsWith('//')) break
    head.push(t)
  }
  return head.join('\n')
}

/**
 * Public routes that take data (POST, PUT, PATCH, DELETE in app/api files marked crmrails:public or crmrails:hook): one
 * entry per file, with what crmrails knows it is for (a form of crmrails.json, a webhook, sign-in, pay links).
 */
function publicWrites(dir, config) {
  const api = join(dir, 'app', 'api')
  if (!existsSync(api)) return []
  const index = readText(join(api, 'index.ts'))
  const out = []
  for (const name of readdirSync(api).sort()) {
    if (!name.endsWith('.ts') || name.startsWith('_') || name === 'index.ts' || name.endsWith('.test.ts')) continue
    const text = readText(join(api, name))
    const head = headerOf(text)
    if (!/\/\/\s*crmrails:(public|hook)\b/.test(head)) continue
    const methods = [...new Set([...text.matchAll(/\.(post|put|patch|delete)\(\s*['"`]/g)].map((m) => m[1].toUpperCase()))].sort()
    if (!methods.length) continue
    const exports = [...text.matchAll(/export const (\w+)\s*=\s*new Hono/g)].map((m) => m[1])
    const mount = exports.map((e) => index.match(new RegExp(`\\.route\\(\\s*['"\`]([^'"\`]+)['"\`]\\s*,\\s*${e}\\s*\\)`))?.[1]).find(Boolean) ?? null
    const file = `app/api/${name}`
    const base = name.replace(/\.ts$/, '')
    const formPath = base.startsWith('form-') ? base.slice(5) : null
    const form = formPath && config.forms?.[formPath] ? { path: formPath, table: config.forms[formPath].entity, also: config.forms[formPath].also ?? null } : null
    const hook = head.match(/crmrails:hook\s+([\w-]+)/)?.[1] ?? null
    const what = form ? 'form' : hook ? 'hook' : /(^|-)auth$/.test(base) ? 'signin' : base === 'pay' ? 'pay' : /telegram|sms/.test(base) ? 'messages' : 'other'
    out.push({
      file,
      path: mount ? `/api${mount}` : null,
      methods,
      what,
      ...(form ? { form: form.path, table: form.table } : {}),
      ...(hook ? { source: hook, table: config.hooks?.[hook]?.entity ?? null } : {}),
      ...(what === 'signin' && base !== 'auth' ? { account: base.replace(/-auth$/, '') } : {}),
    })
  }
  return out
}

/** Tables named after `// crmrails:<marker>:` in app/db: public-read, public-fields. */
function marked(dir, marker) {
  const out = new Set()
  const db = join(dir, 'app', 'db')
  if (!existsSync(db)) return out
  for (const f of readdirSync(db).filter((f) => f.endsWith('.ts'))) {
    for (const m of readText(join(db, f)).matchAll(new RegExp(`//\\s*crmrails:${marker}:\\s*([^\\n]+)`, 'g'))) for (const x of m[1].trim().split(/[\s,]+/)) if (x) out.add(x)
  }
  return out
}

/** Reminders and jobs listed in app/jobs/index.ts, with what crmrails.json says about each. */
function jobsOf(dir, config) {
  const text = readText(join(dir, 'app', 'jobs', 'index.ts'))
  const list = (name) => {
    const m = text.match(new RegExp(`export const ${name}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\]`))
    return m ? [...m[1].matchAll(/^\s*(\w+),?\s*$/gm)].map((x) => x[1]) : []
  }
  const out = []
  for (const name of list('reminders')) {
    const r = config.reminders?.[name] ?? {}
    out.push({ name, kind: 'reminder', ...(r.table ? { table: r.table, field: r.field, ...(r.before ? { before: r.before } : {}), ...(r.after ? { after: r.after } : {}), to: r.to ?? null } : {}) })
  }
  for (const name of list('jobs')) {
    const j = config.jobs?.[name] ?? {}
    out.push({ name, kind: 'job', ...(j.every ? { every: j.every } : {}), ...(j.at ? { at: j.at } : {}) })
  }
  return out
}

/** What a person sees for a field: its =Label from crmrails.json, or the column key in words (salaryCents → Salary). */
function fieldLabel(key, cfgField) {
  if (cfgField?.label) return cfgField.label
  if (cfgField?.name) return cap(words(cfgField.name))
  return cap(words(key.replace(/(Cents|Id|Bp|Milli)$/, '') || key))
}

/** The kind of a field in the owner's words: money, date, link, choice… (crmrails.json first, the column otherwise). */
function fieldType(key, col, cfgField) {
  if (cfgField?.type === 'ref' || col.link) return 'link'
  if (cfgField?.type) return { enum: 'choice', status: 'choice', int: 'number' }[cfgField.type] ?? cfgField.type
  if (/Cents$/.test(key) && col.data === 'number') return 'money'
  if (col.values) return 'choice'
  if (col.data === 'date') return 'datetime'
  if (col.data === 'boolean') return 'bool'
  if (col.data === 'number' || col.data === 'bigint') return 'number'
  if (col.data === 'json') return 'data'
  return 'text'
}

/**
 * The model of the app in `dir` from what readCode gave for it (`code`). env: the names of .env keys set (null when not
 * known, as for a git ref). Throws when the code did not load.
 */
export function buildModel(dir, code, { env = null } = {}) {
  if (code?.error) throw new Error(`the app's code does not load (${code.error}); fix it first (bunx crmrails check)`)
  const config = readJson(join(dir, 'crmrails.json')) ?? {}
  const pages = pagesOf(dir)
  const pageTitle = new Map(pages.filter((p) => !p.path.includes(':')).map((p) => [p.path.split('/')[1], p.title]))
  const kebab = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()
  const R = code.rights ?? { RIGHTS: {}, ACCOUNT_RIGHTS: {}, ADMIN_ONLY: [], OWNER_STAYS: [], GLOBAL_UNIQUE: [] }
  const publicRead = marked(dir, 'public-read')
  const publicFields = marked(dir, 'public-fields')
  const roles = Object.keys(R.RIGHTS ?? {})
  const norm = (r) => {
    if (!r || r.rows === 'none') return null
    const can = ACTIONS.filter((a) => r.can?.includes(a))
    if (!can.length) return null
    return { rows: r.rows, can, ...(r.hide?.length ? { hide: [...r.hide].sort() } : {}) }
  }
  const tables = {}
  for (const [exp, t] of Object.entries(code.tables ?? {})) {
    const entity = config.entities?.[exp] ?? null
    const cfgFields = new Map((entity?.fields ?? []).map((f) => [f.key ?? f.name, f]))
    const fields = {}
    for (const [key, col] of Object.entries(t.columns)) {
      if (col.primary || key === 'ownerId' || key === 'createdAt' || key === 'createdBy' || key === 'orgId') continue
      const f = cfgFields.get(key)
      const type = fieldType(key, col, f)
      fields[key] = { label: fieldLabel(key, f), type, ...(col.notNull && !col.hasDefault ? { required: true } : {}), ...(col.link ? { link: col.link } : {}), ...(col.values ? { values: col.values } : {}) }
    }
    const access = {}
    for (const role of roles) {
      const r = norm(R.RIGHTS[role]?.[exp] ?? R.RIGHTS[role]?.['*'])
      if (r) access[role] = r
    }
    for (const [kind, a] of Object.entries(R.ACCOUNT_RIGHTS ?? {})) {
      const r = norm(a.rights?.[exp])
      if (r) access[`account:${kind}`] = r
    }
    const pub = publicRead.has(exp) || publicRead.has(t.sql)
    const pubFields = [...publicFields].filter((s) => s.split('.')[0] === exp || s.split('.')[0] === t.sql).map((s) => s.split('.')[1])
    tables[exp] = {
      sql: t.sql,
      label: pageTitle.get(exp) ?? pageTitle.get(kebab(exp)) ?? entity?.title ?? cap(words(exp)),
      ...(SYSTEM_TABLE.test(t.sql) ? { system: true } : {}),
      ...(entity ? { entity: true, ...(entity.shared ? { shared: true } : {}), ...(entity.ledger ? { ledger: true } : {}) } : {}),
      fields,
      access,
      ...(pub ? { public: pubFields.length ? pubFields : ['*'] } : {}),
    }
  }
  const accounts = {}
  for (const [kind, a] of Object.entries(R.ACCOUNT_RIGHTS ?? {})) accounts[kind] = { record: a.record, ...(config.accounts?.[kind]?.signup ? { signup: true } : {}) }
  const payments = {}
  for (const [table, p] of Object.entries(config.payments ?? {})) payments[table] = { kind: p.kind ?? 'one-time', for: p.for ?? 'owner', amount: p.amount ?? null, ...(p.uses ? { uses: p.uses } : {}) }
  const integrations = {}
  if (env) {
    for (const key of env) {
      const hit = INTEGRATIONS.find(([, re]) => re.test(key))
      if (!hit) continue
      ;(integrations[hit[0]] ??= []).push(key)
    }
  }
  const deploy = Object.entries(config.deploy ?? {}).map(([name, d]) => ({ name, kind: d.app ? 'fly' : String(d.host ?? '').startsWith('local:') ? 'folder' : 'server', ...(d.domain ? { domain: d.domain } : {}) }))
  return {
    model: MODEL_VERSION,
    app: { lang: config.lang ?? 'en', db: config.db === 'postgres' ? 'postgres' : 'sqlite', ...(config.tenants ? { tenants: true } : {}) },
    tables,
    roles,
    accounts,
    adminOnly: [...(R.ADMIN_ONLY ?? [])].sort(),
    ownerStays: [...(R.OWNER_STAYS ?? [])].sort(),
    globalUnique: [...(R.GLOBAL_UNIQUE ?? [])].sort(),
    public: {
      pages: pages.filter((p) => p.public).map((p) => ({ path: p.path, title: p.title })),
      writes: publicWrites(dir, config),
    },
    portal: pages.filter((p) => p.portal).map((p) => ({ path: p.path, title: p.title })),
    messages: { channels: ['email', ...(config.notifications?.channels ?? [])] },
    jobs: jobsOf(dir, config),
    payments,
    invoices: config.invoices ? { customer: config.invoices.customer, ...(config.invoices.accounts ? { accounts: config.invoices.accounts } : {}) } : null,
    integrations: env ? integrations : null,
    deploy,
  }
}

// ---- snapshots and git refs ----

export const SNAP_DIR = '.crmrails/snapshots'

/** Snapshot ids, oldest first. */
export const snapshotIds = (root) => (existsSync(join(root, SNAP_DIR)) ? readdirSync(join(root, SNAP_DIR)).filter((d) => /^\d{4}-/.test(d)).sort() : [])

/** When a snapshot was taken, from its id (2026-12-05T10-11-12-345Z). */
export const snapshotTime = (id) => new Date(id.replace(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, '$1:$2:$3.$4Z'))

/**
 * Models of the app now (`current: true`) and of snapshots, read with one bun process; a snapshot's code part is kept in
 * its folder (.code.json) the first time, since a snapshot never changes.
 */
export function modelsOf(root, { snapshots = [], current = true } = {}) {
  const todo = []
  const codes = new Map()
  for (const id of snapshots) {
    const cache = join(root, SNAP_DIR, id, '.code.json')
    const cached = readJson(cache)
    if (cached && !cached.error) codes.set(id, cached)
    else todo.push(id)
  }
  const dirs = [...(current ? [root] : []), ...todo.map((id) => join(root, SNAP_DIR, id))]
  const read = dirs.length ? readCode(root, dirs) : []
  let at = 0
  const now = current ? read[at++] : null
  for (const id of todo) {
    const c = read[at++]
    codes.set(id, c)
    if (!c.error) writeFileSync(join(root, SNAP_DIR, id, '.code.json'), JSON.stringify(c))
  }
  const snapEnv = (id) => readJson(join(root, SNAP_DIR, id, '.env-keys.json'))
  return {
    current: current ? buildModel(root, now, { env: envKeys(root) }) : null,
    // A snapshot whose code did not load (taken mid-edit) has no model: null.
    snapshots: new Map(
      snapshots.map((id) => {
        try {
          return [id, buildModel(join(root, SNAP_DIR, id), codes.get(id), { env: snapEnv(id) })]
        } catch {
          return [id, null]
        }
      }),
    ),
  }
}

/**
 * The model of the app at a git commit. Reading it runs that commit's app/rights.ts and app/db/schema.ts, so only a commit
 * already in the history of HEAD (an ancestor: code that was the app's own) is read as is, under .crmrails/tmp. Any other
 * (another branch, a fetched commit, someone else's tag) is refused unless the person says they trust it (`trust`,
 * --trust-ref); then its files are unpacked into an empty temporary folder outside the app, which is also where it runs.
 */
export function gitModel(root, ref, { trust = false } = {}) {
  const top = run('git', ['-C', root, 'rev-parse', '--show-toplevel'])
  if (top.status !== 0) throw new Error(`"${ref}" is not a snapshot (crmrails snapshot lists them in ${SNAP_DIR}) and this app is not in a git repository`)
  const prefix = relative(top.stdout.trim(), root).split('\\').join('/')
  const sha = run('git', ['-C', root, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (sha.status !== 0) throw new Error(`"${ref}" is neither a snapshot of ${SNAP_DIR} nor a git commit`)
  const commit = sha.stdout.trim()
  const ancestor = run('git', ['-C', root, 'merge-base', '--is-ancestor', commit, 'HEAD']).status === 0
  if (!ancestor && !trust) {
    throw new Error(
      `"${ref}" is not in the history of the current commit (HEAD), so its code is not this app's yet. Reading it would run its app/rights.ts and app/db/schema.ts on this computer, and code from a branch or a commit someone else wrote can read any file here, .env included. Nothing was run. Compare with a commit of this branch, or check out ${ref} and run crmrails changes there; if you have read its app/rights.ts and app/db/schema.ts and trust them, add --trust-ref, which runs that commit's code with your file access.`,
    )
  }
  const base = ancestor ? join(root, '.crmrails', 'tmp') : mkdtempSync(join(tmpdir(), 'crmrails-ref-'))
  const dir = join(base, `git-${commit.slice(0, 12)}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  try {
    const tree = prefix ? `${commit}:${prefix}` : commit
    const archive = spawnSync('git', ['-C', root, 'archive', '--format=tar', tree], { maxBuffer: 512 * 1024 * 1024 })
    if (archive.status !== 0) throw new Error(`git archive ${ref}: ${String(archive.stderr).trim().split('\n').pop()}`)
    const untar = spawnSync('tar', ['-xf', '-', '-C', dir], { input: archive.stdout })
    if (untar.status !== 0) throw new Error(`could not unpack ${ref}: ${String(untar.stderr).trim()}`)
    if (!existsSync(join(dir, 'crmrails.json'))) throw new Error(`${ref} has no crmrails.json in ${prefix || 'the repository root'}: the app did not exist there yet`)
    if (ancestor) {
      const [code] = readCode(root, [dir])
      return buildModel(dir, code, { env: null })
    }
    // A trusted commit from elsewhere: the temporary folder is its working folder, with only a link to the app's packages.
    rmSync(join(base, 'node_modules'), { recursive: true, force: true })
    symlinkSync(modulesOf(root), join(base, 'node_modules'), 'junction')
    const [code] = readCode(root, [dir], { cwd: base })
    return buildModel(dir, code, { env: null })
  } finally {
    rmSync(ancestor ? dir : base, { recursive: true, force: true })
  }
}
