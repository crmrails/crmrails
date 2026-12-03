import { readFileSync, existsSync, cpSync, readdirSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, listFiles, loadConfig } from '../lib/project.mjs'
import { localBin, run } from '../lib/run.mjs'
import { unapprovedDataLoss, ALLOW_MARKER } from './db.mjs'

const MAX_ERRORS = 25

const SECRET_PATTERNS = [
  [/sk_live_[0-9a-zA-Z]{10,}/, 'Stripe live secret key'],
  [/sk-ant-[0-9a-zA-Z_-]{10,}/, 'Anthropic API key'],
  [/sk-(proj-)?[0-9a-zA-Z]{20,}/, 'OpenAI API key'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/xox[baprs]-[0-9a-zA-Z-]{10,}/, 'Slack token'],
  [/\b\d{8,10}:[0-9A-Za-z_-]{35}\b/, 'Telegram bot token'],
]

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length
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

/** Every API file is protected unless it says it is public. */
function apiGuards(root) {
  const errors = []
  for (const f of listFiles(join(root, 'app', 'api'))) {
    if (!f.endsWith('.ts') || f === 'index.ts' || f.split(/[\\/]/).pop().startsWith('_')) continue
    const text = readFileSync(join(root, 'app', 'api', f), 'utf8')
    if (text.includes('// crmrails:public')) {
      // Open to anyone: every endpoint that changes data must be rate-limited, or bots can flood it.
      // Route definitions only: the method's first argument is a path string, unlike db.delete(table).
      const writes = [...text.matchAll(/\.(post|patch|put|delete)\(\s*['"`]/g)]
      const unlimited = writes.filter((m) => !text.slice(m.index, m.index + 200).includes('rateLimit('))
      for (const m of unlimited) {
        errors.push({ check: 'auth', file: `app/api/${f}`, line: lineOf(text, m.index), message: `public ${m[1].toUpperCase()} endpoint has no rate limit`, fix: "add rateLimit({ max: 5, windowSec: 600 }) from ./_guard as the first handler of this endpoint" })
      }
      continue
    }
    if (/requireUser|requireRole/.test(text)) continue
    errors.push({ check: 'auth', file: `app/api/${f}`, line: 1, message: 'endpoints have no access check', fix: "add .use('*', requireUser) (or requireRole('admin')) from ./_guard; if the endpoints must be open to anyone, put the comment // crmrails:public at the top and tell the user" })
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
    if (!f.endsWith('.ts') || f === 'index.ts' || base.split(/[\\/]/).pop().startsWith('_')) continue
    if (!text.includes(`'./${base}'`)) errors.push({ check: 'structure', file: `app/api/${f}`, line: 1, message: 'router is not mounted', fix: `import it in app/api/index.ts and add .route('/<path>', <name>Routes) above "// crmrails:routes"` })
  }
  for (const marker of ['imports', 'routes']) {
    if (!text.includes(`// crmrails:${marker}`)) errors.push({ check: 'structure', file: 'app/api/index.ts', message: `marker // crmrails:${marker} was removed`, fix: 'put it back; crmrails add uses it' })
  }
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
    const r = run(localBin(root, 'drizzle-kit'), ['generate', '--dialect', 'sqlite', '--schema', './app/db/schema.ts', '--out', `./${rel}`], { cwd: root })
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

export async function check({ pretty = false } = {}) {
  const root = findRoot()
  const config = loadConfig(root)
  const errors = [...typecheck(root), ...apiMounted(root), ...apiGuards(root), ...secrets(root), ...migrations(root), ...migrationDrift(root)]
  const warnings = []
  const result = { ok: errors.length === 0, packs: config.packs, errors: errors.slice(0, MAX_ERRORS), warnings }
  if (errors.length > MAX_ERRORS) result.more = errors.length - MAX_ERRORS

  if (pretty) {
    if (result.ok) console.log(`✓ all checks passed${warnings.length ? ` (${warnings.length} warning)` : ''}`)
    for (const e of [...result.errors, ...warnings]) {
      console.log(`✗ [${e.check}] ${e.file ?? ''}${e.line ? ':' + e.line : ''} ${e.message}${e.fix ? `\n    fix: ${e.fix}` : ''}`)
    }
  } else {
    console.log(JSON.stringify(result, null, 2))
  }
  return result.ok ? 0 : 1
}
