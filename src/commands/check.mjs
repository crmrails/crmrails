import { readFileSync, existsSync, cpSync, readdirSync, rmSync, mkdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { findRoot, listFiles, loadConfig } from '../lib/project.mjs'
import { hasBun, localBin, run } from '../lib/run.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { unapprovedDataLoss, ALLOW_MARKER } from './db.mjs'
import { SECRET_PATTERNS } from '../lib/secrets.mjs'
import { importConfigProblems, lineOfKey } from '../import/config.mjs'
import { TABLE_FN, dialectOf } from '../lib/dialect.mjs'
import { themeWarnings } from '../lib/theme.mjs'
import { LANGUAGE_NAMES, written } from '../lib/i18n.mjs'
import { unshippableEnv } from '../deploy/common.mjs'

const MAX_ERRORS = 25

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
}

/**
 * The Dockerfile and fly.toml keep the guarantees of a deploy: no secrets or local data in the image, every piece of data
 * on the volume (a container's own disk is new on every deploy), the app not run as root, one always-on machine on Fly
 * (the reminders and jobs run inside the app's process). Static, so check stays fast; crmrails try builds the image.
 */
function dockerRules(root) {
  const errors = []
  const dockerfile = join(root, 'Dockerfile')
  if (existsSync(dockerfile)) {
    // continuation lines (ENV A=1 \\ B=2) read as one
    const text = readFileSync(dockerfile, 'utf8').replace(/\\\r?\n/g, ' ')
    const ignore = existsSync(join(root, '.dockerignore')) ? readFileSync(join(root, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim()) : []
    const missing = ['.env*', 'data.db*', 'node_modules'].filter((p) => !ignore.includes(p))
    if (missing.length) errors.push({ check: 'docker', file: '.dockerignore', message: `the image would take ${missing.join(', ')} from this folder (secrets, local data or this machine's dependencies)`, fix: `list ${missing.join(', ')} in .dockerignore (crmrails help deploy)` })
    const copiesEnv = text.match(/^\s*(?:COPY|ADD)\b[^\n]*\.env/im)
    if (copiesEnv) errors.push({ check: 'docker', file: 'Dockerfile', line: lineOf(text, copiesEnv.index), message: 'the Dockerfile copies a .env file into the image', fix: 'remove it: the host passes secrets as environment variables (fly secrets, the host panel)' })
    const volume = text.match(/^\s*VOLUME\s+\[?\s*["']?(\/[\w/-]+)/m)?.[1]
    const env = (name) => text.match(new RegExp(`^\\s*ENV\\b[^\\n]*\\b${name}=(\\S+)`, 'm'))?.[1]
    const postgres = dialectOf(root) === 'postgres'
    const paths = postgres ? { UPLOADS_DIR: env('UPLOADS_DIR'), BACKUP_DIR: env('BACKUP_DIR') } : { DATABASE_PATH: env('DATABASE_PATH'), UPLOADS_DIR: env('UPLOADS_DIR'), BACKUP_DIR: env('BACKUP_DIR') }
    const outside = Object.entries(paths).filter(([, v]) => !volume || !v || !(v === volume || v.startsWith(volume + '/')))
    if (outside.length) errors.push({ check: 'docker', file: 'Dockerfile', line: 1, message: `${outside.map(([k, v]) => `${k}=${v ?? '(not set)'}`).join(', ')} not on the volume ${volume ?? '(no VOLUME line)'}: that data would be lost on every deploy`, fix: 'keep VOLUME /data and ENV DATABASE_PATH=/data/data.db UPLOADS_DIR=/data/uploads BACKUP_DIR=/data/backups as crmrails wrote them' })
    const lastUser = [...text.matchAll(/^\s*USER\s+(\S+)/gm)].pop()
    const dropsRoot = /^\s*ENTRYPOINT\b[^\n]*deploy\/entrypoint\.sh/m.test(text)
    if ((lastUser && /^(root|0)(:|$)/.test(lastUser[1])) || (!dropsRoot && !lastUser)) errors.push({ check: 'docker', file: 'Dockerfile', line: lastUser ? lineOf(text, lastUser.index) : 1, message: 'the app would run as root in the container', fix: 'keep ENTRYPOINT ["sh", "/app/deploy/entrypoint.sh"] (it runs the app as the user bun), or end with USER bun' })
  }
  const flyPath = join(root, 'fly.toml')
  if (existsSync(flyPath)) {
    const text = readFileSync(flyPath, 'utf8')
    const stops = text.match(/^\s*auto_stop_machines\s*=\s*("?)(?!off|false)\w+\1/m)
    if (stops) errors.push({ check: 'docker', file: 'fly.toml', line: lineOf(text, stops.index), message: 'Fly would stop the machine when nobody visits: reminders and jobs would not run, and the app answers slowly after a pause', fix: 'auto_stop_machines = "off" and min_machines_running = 1' })
    const many = text.match(/^\s*min_machines_running\s*=\s*([2-9]|\d{2,})/m)
    if (many) errors.push({ check: 'docker', file: 'fly.toml', line: lineOf(text, many.index), message: 'more than one machine: each would have its own volume, so its own database, and jobs would run twice', fix: 'min_machines_running = 1 (one machine; crmrails help deploy)' })
    if (!/destination\s*=\s*["']\/data["']/.test(text)) errors.push({ check: 'docker', file: 'fly.toml', line: 1, message: 'no volume at /data: the database and the uploads would be lost on every deploy', fix: '[[mounts]] source = "data" destination = "/data"' })
  }
  return errors
}

/** TypeScript errors, parsed to {file, line, message}. */
function typecheck(root) {
  const r = run(localBin(root, 'tsc'), ['--noEmit', '-p', '.'], { cwd: root })
  if (r.status === 0) return []
  const errors = []
  for (const line of (r.stdout + r.stderr).split('\n')) {
    const m = line.match(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/)
    if (m) errors.push({ check: 'types', file: m[1], line: Number(m[2]), message: `${m[3]}: ${m[4]}` })
  }
  if (!errors.length) errors.push({ check: 'types', message: (r.stdout + r.stderr).trim().slice(0, 500) })
  const seen = new Set()
  return errors.filter((e) => {
    const key = `${e.file}:${e.line}:${e.message}`
    return seen.has(key) ? false : seen.add(key)
  })
}

/** Secrets must not appear in code, and browser code must not read server env. */
function secrets(root) {
  const errors = []
  const files = listFiles(join(root, 'app'), (rel, name) => name === 'node_modules').map((f) => `app/${f}`)
  files.push('server.ts')
  for (const rel of files.filter((f) => /\.(tsx?|jsx?|html|css|json)$/.test(f))) {
    const path = join(root, rel)
    if (!existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    for (const [re, what] of SECRET_PATTERNS) {
      const m = text.match(re)
      if (m) errors.push({ check: 'secrets', file: rel, line: lineOf(text, m.index), message: `${what} written in code`, fix: 'move it to .env and read it on the server with process.env.NAME' })
    }
    if (rel.startsWith('app/ui/')) {
      const m = text.match(/process\.env|Bun\.env|import\.meta\.env/)
      if (m) errors.push({ check: 'secrets', file: rel, line: lineOf(text, m.index), message: 'browser code reads environment variables', fix: 'read env only in app/api and return what the page needs from an endpoint' })
    }
  }
  return errors
}

/**
 * Settings of .env and .env.production that a server cannot read back as Bun does (ship writes each as one KEY=value line
 * that systemd and its own loader read unchanged): a value over several lines, or one with both kinds of quotes.
 */
function envQuotes(root) {
  const warnings = []
  for (const file of ['.env', '.env.production']) {
    for (const { key, line } of unshippableEnv(join(root, file))) {
      warnings.push({ check: 'env', file, line, message: `${key}: a value over several lines or with both ' and " cannot be passed to a server as it is`, fix: `write ${key} on one line, with only one kind of quote in it (e.g. replace line breaks with \\n and read them back in code)` })
    }
  }
  return warnings
}

/** Import configs (imports/*.json): readable, and no credentials in them; those live in .env. */
function importConfigs(root) {
  const dir = join(root, 'imports')
  const errors = []
  for (const f of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []) {
    const rel = `imports/${f}`
    const text = readFileSync(join(dir, f), 'utf8')
    let config
    try {
      config = JSON.parse(text)
    } catch (e) {
      errors.push({ check: 'imports', file: rel, message: `not valid JSON: ${e.message}`, fix: 'fix the JSON syntax' })
      continue
    }
    for (const p of importConfigProblems(config, text)) {
      errors.push({ check: 'imports', file: rel, line: p.at !== undefined ? lineOf(text, p.at) : lineOfKey(text, p.key), message: p.message, fix: p.fix })
    }
  }
  return errors
}

/** "public", "portal", "account" (// crmrails:account <kind>) or "staff", from the comment lines at the top of an API file. */
export function headerKind(text) {
  const head = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    if (!t.startsWith('//')) break
    head.push(t)
  }
  const h = head.join('\n')
  if (/\/\/\s*crmrails:(public|hook)\b/.test(h)) return 'public'
  if (/\/\/\s*crmrails:portal\b/.test(h)) return 'portal'
  if (/\/\/\s*crmrails:account\s+\w+/.test(h)) return 'account'
  return 'staff'
}

/**
 * Static rules for API files. The route probe (below) is the real access check; the
 * requireUser/requireRole text match here only runs when bun is missing and the probe cannot.
 */
function apiGuards(root, { probed }) {
  const errors = []
  for (const f of listFiles(join(root, 'app', 'api'))) {
    if (!f.endsWith('.ts') || f === 'index.ts' || f.endsWith('.test.ts') || f.split(/[\\/]/).pop().startsWith('_')) continue
    const text = readFileSync(join(root, 'app', 'api', f), 'utf8')
    const kind = headerKind(text)
    if (kind === 'portal') {
      if (!/import\s*\{[^}]*\brequirePortal\b[^}]*\}\s*from\s*['"]\.\/_portal['"]/.test(text)) {
        errors.push({ check: 'auth', file: `app/api/${f}`, line: 1, message: 'portal file does not use requirePortal', fix: "import { requirePortal, mine } from './_portal' and start the router with .use('*', requirePortal)" })
      }
      continue
    }
    if (kind === 'account') {
      const of = text.match(/\/\/\s*crmrails:account\s+(\w+)/)[1]
      if (!new RegExp(`import\\s*\\{[^}]*\\brequireAccount\\b[^}]*\\}\\s*from\\s*['"]\\./_${of}['"]`).test(text)) {
        errors.push({ check: 'auth', file: `app/api/${f}`, line: 1, message: `${of} accounts file does not use requireAccount from ./_${of}`, fix: `import { requireAccount, mine } from './_${of}' and start the router with .use('*', requireAccount)` })
      }
      continue
    }
    if (kind === 'public') {
      // Open to anyone: every endpoint that changes data must be rate-limited, or bots can flood it.
      // Route definitions only: the method's first argument is a path string, unlike db.delete(table).
      const writes = [...text.matchAll(/\.(post|patch|put|delete)\(\s*['"`]/g)]
      const unlimited = writes.filter((m) => !text.slice(m.index, m.index + 200).includes('rateLimit('))
      for (const m of unlimited) {
        errors.push({ check: 'auth', file: `app/api/${f}`, line: lineOf(text, m.index), message: `public ${m[1].toUpperCase()} endpoint has no rate limit`, fix: "add rateLimit({ max: 5, windowSec: 600 }) from ./_guard as the first handler of this endpoint" })
      }
      // A public GET that looks something up by what the visitor sends (a number, a code, a date) can be
      // brute-forced: it needs a rate limit too. Plain GETs without input (a catalog page) do not.
      const routes = [...text.matchAll(/\.(get|post|patch|put|delete)\(\s*['"`]([^'"`]*)['"`]/g)]
      routes.forEach((m, i) => {
        if (m[1] !== 'get') return
        const def = text.slice(m.index, i + 1 < routes.length ? routes[i + 1].index : text.length)
        const takesInput = m[2].includes(':') || /\bquery\(|req\.query|req\.param/.test(def)
        if (takesInput && !def.includes('rateLimit(')) {
          errors.push({ check: 'auth', file: `app/api/${f}`, line: lineOf(text, m.index), message: `public GET ${m[2]} looks rows up by what the visitor sends and has no rate limit (codes and numbers can be guessed)`, fix: "add rateLimit({ max: 30, windowSec: 60 }) from ./_guard as the first handler of this endpoint" })
        }
      })
      continue
    }
    if (probed || /requireUser|requireRole/.test(text)) continue
    errors.push({ check: 'auth', file: `app/api/${f}`, line: 1, message: 'endpoints have no access check', fix: "add .use('*', requireUser) (or requireRole('admin')) from ./_guard; if the endpoints must be open to anyone, put the comment // crmrails:public at the top and tell the user" })
  }
  // Server-rendered pages (app/site/*.ts) are public by nature: the same rate-limit rule applies.
  for (const f of existsSync(join(root, 'app', 'site')) ? listFiles(join(root, 'app', 'site')) : []) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue
    const text = readFileSync(join(root, 'app', 'site', f), 'utf8')
    for (const m of text.matchAll(/\.(post|patch|put|delete)\(\s*['"`]/g)) {
      if (text.slice(m.index, m.index + 200).includes('rateLimit(')) continue
      errors.push({ check: 'auth', file: `app/site/${f}`, line: lineOf(text, m.index), message: `public ${m[1].toUpperCase()} endpoint has no rate limit`, fix: "add rateLimit({ max: 5, windowSec: 600 }) from ../api/_guard as the first handler of this endpoint" })
    }
  }
  return errors
}

// Tables that belong to the whole app, not to one organization.
const ORG_FREE_TABLES = new Set(['sessions', 'organizations', 'mailOutbox', 'jobRuns', 'remindersSent', 'authTokens'])

/** In an app with organizations (crmrails.json "tenants"): every table in app/db has orgId, or its rows are shared by every organization. */
function tenantTables(root, config) {
  if (!config.tenants) return []
  const errors = []
  for (const f of listFiles(join(root, 'app', 'db')).filter((f) => f.endsWith('.ts') && f !== 'client.ts' && f !== 'schema.ts')) {
    const text = readFileSync(join(root, 'app', 'db', f), 'utf8')
    for (const m of text.matchAll(new RegExp(`export const (\\w+)\\s*=\\s*${TABLE_FN}\\(`, 'g'))) {
      if (ORG_FREE_TABLES.has(m[1])) continue
      const block = text.slice(m.index, m.index + 4000)
      const end = block.search(/\n\)/)
      if (/\borgId\s*:/.test(end > 0 ? block.slice(0, end) : block)) continue
      errors.push({
        check: 'tenants',
        file: `app/db/${f}`,
        line: lineOf(text, m.index),
        message: `table ${m[1]} has no orgId, so every organization shares its rows`,
        fix: "add orgId: integer('org_id').notNull().references(() => organizations.id) (import organizations from './auth'), set it from c.get('user').orgId and filter queries with inOrg/visibleTo; then bunx crmrails db",
      })
    }
  }
  return errors
}

/**
 * Cross-origin posts (crmrails add embed): the allowlist names sites. cors() without an origin, origin '*', or a '*' in
 * ORIGINS of a form on other sites would let any page on the internet post into the app from a visitor's browser.
 * Webhook receivers (// crmrails:hook <source> <ENV>) need their mapping; the probe calls them.
 */
function crossOrigin(root) {
  const errors = []
  const fix = "name each site: export const ORIGINS = ['https://mysite.com'] (bunx crmrails add embed <form> --allow mysite.com rewrites it)"
  for (const f of listFiles(join(root, 'app', 'api'))) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts')) continue
    const rel = `app/api/${f}`
    const text = readFileSync(join(root, 'app', 'api', f), 'utf8')
    for (const m of text.matchAll(/\bcors\(\s*\)|\borigin\s*:\s*['"`]\*['"`]/g)) {
      errors.push({ check: 'cors', file: rel, line: lineOf(text, m.index), message: 'CORS lets every site post here', fix })
    }
    if (/^\/\/\s*crmrails:embed\b/m.test(text)) {
      const m = text.match(/^export const ORIGINS = \[(.*)\]$/m)
      const bad = m ? [...m[1].matchAll(/['"`]([^'"`]*)['"`]/g)].map((x) => x[1]).filter((o) => !/^https?:\/\/[^*/\s]+$/.test(o)) : []
      if (!m) errors.push({ check: 'cors', file: rel, line: 1, message: 'a form on other sites without its list of sites (export const ORIGINS = [...])', fix })
      else if (bad.length) errors.push({ check: 'cors', file: rel, line: lineOf(text, m.index), message: `ORIGINS has ${bad.map((b) => `"${b}"`).join(', ')}: only full origins of named sites (https://mysite.com), no wildcards`, fix })
    }
    const hook = text.match(/^\/\/\s*crmrails:hook\s+([\w-]+)\s+([A-Z][A-Z0-9_]*)/m)
    if (hook && !existsSync(join(root, 'imports', `${hook[1]}.json`))) {
      errors.push({ check: 'hooks', file: rel, line: 1, message: `webhook ${hook[1]} has no mapping imports/${hook[1]}.json`, fix: 'write it in the format of crmrails import with "hook": { "secretEnv": "' + hook[2] + '" } (bunx crmrails help leads)' })
    }
  }
  return errors
}

/** Every router file must be mounted in app/api/index.ts, otherwise its endpoints silently do not exist. */
function apiMounted(root) {
  const index = join(root, 'app', 'api', 'index.ts')
  if (!existsSync(index)) return [{ check: 'structure', file: 'app/api/index.ts', message: 'missing' }]
  const text = readFileSync(index, 'utf8')
  const errors = []
  for (const f of listFiles(join(root, 'app', 'api'))) {
    const base = f.replace(/\.ts$/, '')
    if (!f.endsWith('.ts') || f === 'index.ts' || f.endsWith('.test.ts') || base.split(/[\\/]/).pop().startsWith('_')) continue
    if (!text.includes(`'./${base}'`)) errors.push({ check: 'structure', file: `app/api/${f}`, line: 1, message: 'router is not mounted', fix: `import it in app/api/index.ts and add .route('/<path>', <name>Routes) above "// crmrails:routes"` })
  }
  for (const marker of ['imports', 'routes']) {
    if (!text.includes(`// crmrails:${marker}`)) errors.push({ check: 'structure', file: 'app/api/index.ts', message: `marker // crmrails:${marker} was removed`, fix: 'put it back; crmrails add uses it' })
  }
  return errors
}

/**
 * Reminders and jobs (app/jobs) run only when they are listed in app/jobs/index.ts and server.ts starts the scheduler;
 * otherwise nothing fails and nothing is ever sent.
 */
function jobsWired(root) {
  const dir = join(root, 'app', 'jobs')
  const index = join(dir, 'index.ts')
  if (!existsSync(index)) return []
  const text = readFileSync(index, 'utf8')
  const errors = []
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'index.ts' && !f.startsWith('_') && !f.endsWith('.test.ts'))) {
    const base = f.replace(/\.ts$/, '')
    const imp = text.match(new RegExp(`import\\s*\\{([^}]*)\\}\\s*from\\s*['"]\\./${base}['"]`))
    const names = imp ? imp[1].split(',').map((n) => n.trim()).filter(Boolean) : []
    const listed = names.some((n) => text.split(new RegExp(`\\b${n}\\b`)).length > 2)
    if (!listed) errors.push({ check: 'jobs', file: `app/jobs/${f}`, line: 1, message: 'this reminder or job is not listed in app/jobs/index.ts, so it never runs', fix: `import it in app/jobs/index.ts and add it to reminders (or jobs) above "// crmrails:reminders" (or "// crmrails:jobs")` })
  }
  const server = existsSync(join(root, 'server.ts')) ? readFileSync(join(root, 'server.ts'), 'utf8') : ''
  if (!/^\s*startScheduler\(/m.test(server)) errors.push({ check: 'jobs', file: 'server.ts', line: 1, message: 'server.ts does not call startScheduler(), so no reminder or job in app/jobs ever runs', fix: "import { startScheduler } from './app/jobs' and call startScheduler() after runMigrations()" })
  return errors
}

function migrations(root) {
  return unapprovedDataLoss(root).map((m) => ({
    check: 'migrations',
    file: m.file,
    line: 1,
    message: `migration deletes data: ${m.statements.join(', ')}; the app will refuse to start`,
    fix: `ask the user. If they agree, add the line "${ALLOW_MARKER}" at the top of the file; otherwise revert the schema change and run bunx crmrails db`,
  }))
}

/**
 * Schema edited but no migration generated: run drizzle-kit generate into a temp copy of drizzle/
 * and see whether it would create a new migration.
 */
function migrationDrift(root) {
  // drizzle-kit mangles absolute --out paths, so the scratch copy lives inside the app (.crmrails is git-ignored).
  const rel = join('.crmrails', `drift-${process.pid}`)
  const tmp = join(root, rel)
  rmSync(tmp, { recursive: true, force: true })
  try {
    const src = join(root, 'drizzle')
    if (existsSync(src)) cpSync(src, tmp, { recursive: true })
    else mkdirSync(tmp, { recursive: true })
    const before = readdirSync(tmp).filter((f) => f.endsWith('.sql')).length
    const dialect = dialectOf(root) === 'postgres' ? 'postgresql' : 'sqlite'
    const r = run(localBin(root, 'drizzle-kit'), ['generate', '--dialect', dialect, '--schema', './app/db/schema.ts', '--out', `./${rel}`], { cwd: root })
    const output = (r.stdout + r.stderr).trim()
    // drizzle-kit can exit 0 after an exception, so look at the output too.
    if (r.status !== 0 || /\bError\b|ENOENT|errno/.test(output)) {
      return [{ check: 'migrations', message: 'could not compare the schema with migrations: ' + output.split('\n').slice(-3).join(' '), fix: 'run bunx crmrails db and read its message' }]
    }
    const after = readdirSync(tmp).filter((f) => f.endsWith('.sql')).length
    if (after > before) return [{ check: 'migrations', file: 'app/db', message: 'schema changed but no migration was generated', fix: 'run bunx crmrails db' }]
    return []
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** The literal parts and the ${…} expressions of the template that starts at the backtick `start`. */
function readTemplate(text, start) {
  const literal = []
  const exprs = []
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\') {
      i++
      continue
    }
    if (ch === '`') return { literal: literal.join(''), exprs }
    if (ch === '$' && text[i + 1] === '{') {
      let depth = 0
      let j = i + 1
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++
        else if (text[j] === '}' && --depth === 0) break
      }
      exprs.push({ code: text.slice(i + 2, j), before: literal.join('') })
      literal.push(' ')
      i = j
      continue
    }
    literal.push(ch)
  }
  return null
}

/**
 * A subquery written as sql`(select … ${items.id})` that reads a column of a table it does not select from.
 * In a select from one table drizzle prints sql`` columns without their table name, so ${items.id} becomes "id" and
 * means the subquery's own id: the total comes out wrong for every row, with no error.
 */
function correlatedSql(root) {
  const errors = []
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules').map((f) => `app/${f}`)) {
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel)) continue
    const text = readFileSync(join(root, rel), 'utf8')
    for (const m of text.matchAll(/\bsql(?:<[^>`]*>)?`/g)) {
      const tpl = readTemplate(text, m.index + m[0].length - 1)
      if (!tpl || !/\bselect\b/i.test(tpl.literal)) continue
      const from = new Set(tpl.exprs.filter((e) => /\b(from|join)\s*$/i.test(e.before)).map((e) => e.code.trim()))
      const outside = tpl.exprs.map((e) => e.code.trim().match(/^([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)$/)).find((c) => c && !from.has(c[1]))
      if (!outside) continue
      errors.push({
        check: 'sql',
        file: rel,
        line: lineOf(text, m.index),
        message: `a subquery in sql\`\` reads \${${outside[0]}} from outside it; in a select from one table drizzle prints it as "${outside[2]}" without the table, and inside the subquery that names the subquery's own column: wrong values, no error`,
        fix: `build the subquery with QueryBuilder from drizzle-orm/${dialectOf(root) === 'postgres' ? 'pg' : 'sqlite'}-core, as bunx crmrails add total does in app/db/totals.ts (bunx crmrails help totals)`,
      })
    }
  }
  return errors
}

const MAX_I18N_WARNINGS = 30
const unescape = (s) => s.replace(/\\(.)/g, '$1')

/** Entries of app/locales/<lang>*.ts: key → where it is and whether it is still a TODO. */
function dictionary(root, lang) {
  const entries = new Map()
  const dir = join(root, 'app', 'locales')
  const own = new RegExp(`^${lang}(\\.[\\w-]+)?\\.ts$`)
  for (const f of listFiles(dir).filter((f) => own.test(f))) {
    readFileSync(join(dir, f), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const m = line.match(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:\s*(['"])((?:\\.|(?!\3).)*)\3\s*,?\s*(\/\/.*)?$/)
        if (m) entries.set(unescape(m[2]), { file: `app/locales/${f}`, line: i + 1, todo: /TODO translate/.test(m[5] ?? '') })
      })
  }
  return entries
}

/** Server messages the browser shows (translateError in app/i18n.ts): HTTPException messages and { error } bodies. */
const SERVER_MESSAGE = /(?:new HTTPException\(\s*\d{3}\s*,\s*\{\s*message|\.json\(\s*\{\s*error)\s*:\s*(['"])((?:\\.|(?!\1).)*)\1/g

/**
 * In an app not in English (crmrails.json "lang"): every literal t('…') under app/, and every literal server message under
 * app/ outside the pages, needs an entry in app/locales/<lang>*.ts. Missing ones and entries still marked // TODO translate
 * are warnings, not errors: the page falls back to English.
 */
export function translations(root, config = loadConfig(root)) {
  const lang = config.lang ?? 'en'
  if (lang === 'en') return []
  const name = LANGUAGE_NAMES[lang] ?? lang
  const file = `app/locales/${lang}.ts`
  const dict = dictionary(root, lang)
  const warnings = []
  for (const [key, e] of dict) {
    if (e.todo) warnings.push({ check: 'i18n', file: e.file, line: e.line, message: `'${key}' is not translated yet (// TODO translate)`, fix: `put the ${name} text in place of the second '${key}' and remove the TODO comment` })
  }
  // A server message reaches the browser in English unless the dictionary has it (or its "<what> not found" pattern).
  const shown = (key) => {
    if (dict.has(key)) return true
    const m = key.match(/^(.+) (not found|already exists)$/)
    return !!m && dict.has(`{what} ${m[2]}`) && (dict.has(m[1]) || written(m[1]))
  }
  const missing = []
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules' || name === 'locales').map((f) => `app/${f}`)) {
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel) || rel === 'app/i18n.ts') continue
    const text = readFileSync(join(root, rel), 'utf8')
    for (const m of text.matchAll(/(?<![\w.$])t\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const key = unescape(m[2])
      // Text written in the app's language already (labels like make:text:label=Марка) needs no entry.
      if (written(key) || dict.has(key)) continue
      missing.push({ check: 'i18n', file: rel, line: lineOf(text, m.index), message: `'${key}' has no ${name} translation; the page shows English`, fix: `add '${key}': '<${name}>' to ${file}` })
    }
    if (rel.startsWith('app/ui/') || rel.startsWith('app/test/')) continue
    for (const m of text.matchAll(SERVER_MESSAGE)) {
      const key = unescape(m[2])
      if (written(key) || shown(key)) continue
      missing.push({ check: 'i18n', file: rel, line: lineOf(text, m.index), message: `the server message '${key}' has no ${name} translation; the browser shows it in English`, fix: `add '${key}': '<${name}>' to ${file}` })
    }
  }
  warnings.push(...missing.slice(0, MAX_I18N_WARNINGS))
  if (missing.length > MAX_I18N_WARNINGS) warnings.push({ check: 'i18n', message: `${missing.length - MAX_I18N_WARNINGS} more texts without a translation`, fix: `add them to ${file}; run the check again to see them` })
  return warnings
}

/**
 * The app has one database (crmrails.json "db"): code written for the other one compiles, but its tables are not in the
 * migrations and its queries fail at run time.
 */
function dialectCode(root) {
  const postgres = dialectOf(root) === 'postgres'
  const wrong = postgres ? /['"](drizzle-orm\/sqlite-core|drizzle-orm\/bun-sqlite|drizzle-orm\/sqlite-proxy|bun:sqlite)['"]/ : /['"](drizzle-orm\/pg-core|drizzle-orm\/node-postgres|drizzle-orm\/pglite|pg|@electric-sql\/pglite)['"]/
  const errors = []
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules').map((f) => `app/${f}`)) {
    if (!/\.tsx?$/.test(rel) || rel === 'app/db/client.ts') continue
    const text = readFileSync(join(root, rel), 'utf8')
    const m = text.match(new RegExp(`(?:from|import)\\s*${wrong.source}`))
    if (!m) continue
    errors.push({
      check: 'database',
      file: rel,
      line: lineOf(text, m.index),
      message: postgres ? `imports ${m[1]} in a Postgres app (crmrails.json "db": "postgres")` : `imports ${m[1]} in a SQLite app`,
      fix: postgres
        ? "define tables with pgTable from 'drizzle-orm/pg-core' (serial, text, integer, boolean, timestamp, jsonb) and query through db from app/db/client (bunx crmrails help database)"
        : "define tables with sqliteTable from 'drizzle-orm/sqlite-core' and query through db from app/db/client",
    })
  }
  return errors
}

const PROBE_MARK = '@@crmrails-probe@@'

/**
 * Load the app's routers in bun against an empty in-memory database and call every route:
 * no session must get 401/403, and manager B must never see or change manager A's rows.
 */
function routeProbe(root) {
  const r = spawnSync('bun', [join(FRAMEWORK_ROOT, 'src', 'probe', 'probe.ts'), root], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DATABASE_PATH: ':memory:', DATABASE_URL: 'pglite:memory', NODE_ENV: 'test' },
  })
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith(PROBE_MARK))
  if (!line) {
    const why = r.error?.code === 'ETIMEDOUT' ? 'timed out after 60 s' : ((r.stderr ?? '') + (r.stdout ?? '')).trim().split('\n').slice(-3).join(' ')
    return { errors: [{ check: 'probe', message: `route probe failed: ${why}`, fix: 'run "bun server.ts" to see the error and fix it' }], warnings: [], stats: null }
  }
  return JSON.parse(line.slice(PROBE_MARK.length))
}

/** bun test, when the app has tests under app/. Each failing test becomes an error. */
function appTests(root) {
  const tests = listFiles(join(root, 'app'), (rel, name) => name === 'node_modules').filter((f) => f.endsWith('.test.ts') || f.endsWith('.test.tsx'))
  if (!tests.length) return { errors: [], summary: { ran: false, files: 0 } }
  const r = spawnSync('bun', ['test', './app'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, DATABASE_PATH: ':memory:', DATABASE_URL: 'pglite:memory', NODE_ENV: 'test', FORCE_COLOR: '0', NO_COLOR: '1' },
  })
  const out = ((r.stdout ?? '') + '\n' + (r.stderr ?? '')).replace(/\x1b\[[0-9;]*m/g, '')
  const errors = []
  let file
  let block = []
  for (const line of out.split('\n')) {
    const header = line.match(/^(\S.*\.test\.tsx?):$/)
    if (header) {
      file = header[1]
      block = []
      continue
    }
    const fail = line.match(/^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/)
    if (fail) {
      const err = block.find((l) => /^\s*(error|\w*Error)\b.*:/.test(l))?.trim() ?? 'failed'
      const detail = block.filter((l) => /^\s*(Expected|Received)\b/.test(l)).map((l) => l.trim()).join(', ')
      const msg = detail ? `${err} (${detail})` : err
      const frame = block.map((l) => l.match(/\(?([^()\s]+\.tsx?):(\d+):\d+\)?\s*$/)).find((m) => m && !m[1].includes('node_modules'))
      const at = frame ? relative(root, frame[1].startsWith('/') ? frame[1] : join(root, frame[1])) : file
      errors.push({ check: 'tests', file: at, line: frame ? Number(frame[2]) : undefined, message: `test "${fail[1]}" failed: ${msg.replace(/^error:\s*/, '')}`.slice(0, 300), fix: 'fix the code (or the test, if the rule it checks changed on purpose); run bun test to see the details' })
      block = []
      continue
    }
    if (/^\(pass\)|^\(skip\)/.test(line)) block = []
    else block.push(line)
  }
  const count = (re) => Number(out.match(re)?.[1] ?? 0)
  const summary = { ran: true, files: tests.length, passed: count(/^\s*(\d+) pass/m), failed: count(/^\s*(\d+) fail/m) }
  if (r.error?.code === 'ETIMEDOUT') errors.push({ check: 'tests', message: 'bun test timed out after 120 s', fix: 'look for a test that waits forever' })
  else if (r.status !== 0 && !errors.length) errors.push({ check: 'tests', message: 'bun test failed: ' + out.trim().split('\n').slice(-4).join(' ').slice(0, 300), fix: 'run bun test to see the details' })
  return { errors, summary }
}

/** Every check on the app at root; returns the result object that `crmrails check` prints. */
export function runCheck(root) {
  const config = loadConfig(root)
  const bun = hasBun()
  const probe = bun ? routeProbe(root) : null
  const tests = bun ? appTests(root) : { errors: [], summary: { ran: false } }
  const errors = [
    ...typecheck(root),
    ...apiMounted(root),
    ...jobsWired(root),
    ...tenantTables(root, config),
    ...dialectCode(root),
    ...apiGuards(root, { probed: !!probe?.stats }),
    ...crossOrigin(root),
    ...(probe?.errors ?? []),
    ...tests.errors,
    ...secrets(root),
    ...correlatedSql(root),
    ...importConfigs(root),
    ...migrations(root),
    ...migrationDrift(root),
    ...dockerRules(root),
  ]
  const warnings = [...(probe?.warnings ?? []), ...translations(root, config), ...themeWarnings(root, config), ...envQuotes(root)]
  if (!bun) warnings.push({ check: 'probe', message: 'bun is not installed: routes were not called, only a text check for requireUser/requireRole ran; tests did not run' })
  const result = {
    ok: errors.length === 0,
    ...(config.packs.length ? { packs: config.packs } : {}),
    errors: errors.slice(0, MAX_ERRORS),
    warnings,
    probe: probe?.stats ? { ran: true, ...probe.stats } : { ran: false },
    tests: tests.summary,
  }
  if (errors.length > MAX_ERRORS) result.more = errors.length - MAX_ERRORS
  return result
}

export async function check({ pretty = false } = {}) {
  const result = runCheck(findRoot())
  const warnings = result.warnings
  if (pretty) {
    if (result.ok) console.log(`✓ all checks passed${warnings.length ? ` (${warnings.length} warning)` : ''}`)
    if (result.probe.ran) {
      const p = result.probe
      const parts = [`${p.routes} routes in ${p.files} files called`]
      parts.push(p.seeded.length ? `managers kept apart on ${p.seeded.join(', ')}` : 'no tables with an owner, so no manager-vs-manager read test')
      if (p.creatorEdit?.length) parts.push(`only the creator edits ${p.creatorEdit.join(', ')}`)
      if (p.roles?.length) parts.push(`roles ${p.roles.join(', ')} held to app/rights.ts on every staff route (rows, hidden fields, files, PDFs, ZIPs, counts, messages)`)
      if (p.bounds?.length) parts.push(`bounds of ${p.bounds.join(', ')} tried with deletes and edits of their rows`)
      if (p.owners?.length) parts.push(`owner changes run: ${p.owners.join(', ')}`)
      if (p.jobs?.length) parts.push(`jobs and reminders run on planted rows, every message read: ${p.jobs.join(', ')}`)
      if (p.accounts?.length) parts.push(`${p.accounts.join(', ')} accounts kept apart from each other and from staff`)
      if (p.classes?.length) parts.push(`${p.classes.join(', ')}: teachers kept to their own classes, visitors shown no people`)
      if (p.shared?.length) parts.push(`visitors kept out of ${p.shared.join(', ')}`)
      if (p.uploads?.length) parts.push(`files planted in ${p.uploads.join(', ')} and not sent to whoever may not see the row`)
      if (p.bulk?.length) parts.push(`bulk edits tried by manager B on manager A's rows: ${p.bulk.join(', ')}`)
      if (p.reports?.length) parts.push(`reports compared for manager B before and after manager A adds rows: ${p.reports.join(', ')}`)
      if (p.signin?.length) parts.push(`sign-in misuse tried on ${p.signin.join(', ')}`)
      if (p.hooks?.length) parts.push(`webhooks ${p.hooks.join(', ')}: secret, rate limit and answer checked`)
      if (p.payments?.length) parts.push(`payments of ${p.payments.join(', ')}: amount from the row, signatures, repeated webhooks and the return page checked`)
      if (p.adminOnly?.length) parts.push(`${p.adminOnly.join(', ')} kept to admins (ADMIN_ONLY): as other roles, accounts and visitors, every route of a router answered 401/403/404, and a row planted in a table was neither shown nor changed (with organizations, nor to another organization's admin)`)
      if (p.notifications?.length) parts.push(`notifications: the outbox kept to admins${p.notifications.includes('telegram') ? ', the Telegram webhook secret and connect codes' : ''}${p.notifications.includes('sms') ? ', the SMS limits' : ''} checked; nobody messages people of rows they may not see`)
      console.log(`  probe: ${parts.join('; ')}`)
    }
    if (result.tests.ran) console.log(`  tests: ${result.tests.passed} passed, ${result.tests.failed} failed`)
    for (const e of [...result.errors, ...warnings]) {
      console.log(`✗ [${e.check}] ${e.file ?? ''}${e.line ? ':' + e.line : ''} ${e.message}${e.fix ? `\n    fix: ${e.fix}` : ''}`)
    }
  } else {
    // One line: an agent reads this after every change, so indentation is tokens spent for nothing.
    console.log(JSON.stringify(result))
  }
  return result.ok ? 0 : 1
}
