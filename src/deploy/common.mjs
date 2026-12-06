// What every ship target shares: the app's name, the release id, .env.production without the settings ship controls,
// the Postgres rule, the local list of releases, and the output (progress on stderr, one JSON object on stdout).
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readJSON } from '../lib/project.mjs'
import { RESERVED_ENV } from './plan.mjs'

export const log = (msg) => process.stderr.write(`ship: ${msg}\n`)
export const print = (obj) => console.log(JSON.stringify(obj, null, 2))

export function appName(root) {
  const name = readJSON(join(root, 'package.json')).name ?? basename(root)
  return String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
}

/** 20261203T101530Z — sorts by time, which is how "previous release" is found. */
export const releaseId = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
export const RELEASE_ID = /^\d{8}T\d{6}Z$/

/**
 * A dotenv file as Bun reads it: [{ key, value, line, lines }] (line: where it starts, lines: its text). Blank lines and
 * # comments skipped; `export ` dropped; '…' literal, "…" with \n \t \" \\ escapes, `…` literal (quoted values may span
 * lines, not across a line that starts another setting); an unquoted value cut at whitespace + # and trimmed; a quote that
 * never closes is part of the value.
 */
export function parseDotenv(text) {
  const out = []
  const rows = text.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s?(.*)$/)
    if (!m) continue
    const [, key] = m
    let rest = m[2].replace(/^\s+/, '')
    const start = i
    let value
    const q = rest[0]
    if (q === '"' || q === "'" || q === '`') {
      // the closing quote, maybe on a later line
      let body = rest.slice(1)
      let j = i
      let end = q === '"' ? body.search(/(?<!\\)"/) : body.indexOf(q)
      // a later line that starts a setting of its own means this quote never closes
      while (end < 0 && j + 1 < rows.length && !/^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=/.test(rows[j + 1])) {
        j++
        body += '\n' + rows[j]
        end = q === '"' ? body.search(/(?<!\\)"/) : body.indexOf(q)
      }
      if (end < 0) value = rest.replace(/\s+#.*$/, '').trim()
      else {
        value = body.slice(0, end)
        if (q === '"') value = value.replace(/\\([nrt"\\])/g, (_, c) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
        i = j
      }
    } else value = rest.replace(/(^|\s+)#.*$/, '').trim()
    out.push({ key, value, line: start + 1, lines: rows.slice(start, i + 1).join('\n') })
  }
  return out
}

/**
 * `KEY=value` as the server reads it back unchanged (systemd's EnvironmentFile and loadenv in plan.mjs): plain when it can
 * be, else in '…' or "…"; null when no one-line form exists (a value over several lines, or with both kinds of quotes).
 */
export function envLine(key, value) {
  if (/[\r\n]/.test(value)) return null
  if (!/^[\s'"`]/.test(value) && !/\s$/.test(value) && !/\s#/.test(value) && !value.includes('\\')) return `${key}=${value}`
  if (!value.includes("'")) return `${key}='${value}'`
  if (!value.includes('"') && !value.includes('\\')) return `${key}="${value}"`
  return null
}

/** Settings of a dotenv file that cannot reach the server as they are (envLine is null): [{ key, line }]. */
export function unshippableEnv(path) {
  if (!existsSync(path)) return []
  return parseDotenv(readFileSync(path, 'utf8'))
    .filter((e) => envLine(e.key, e.value) === null)
    .map(({ key, line }) => ({ key, line }))
}

/**
 * .env.production without the settings ship controls, each value as Bun reads it (quotes, `export` and comments), written
 * in the form the target reads back unchanged: for a server envLine (systemd and loadenv), for Fly (`fly secrets import`,
 * which keeps quotes) the bare value, a value over several lines in """…""". Values never leave this function except to
 * the target.
 */
export function productionEnv(root, { fly = false } = {}) {
  const path = join(root, '.env.production')
  if (!existsSync(path)) return null
  const kept = []
  const dropped = []
  for (const e of parseDotenv(readFileSync(path, 'utf8'))) {
    if (RESERVED_ENV.includes(e.key)) dropped.push(e.key)
    else if (fly) kept.push({ key: e.key, line: /\n/.test(e.value) ? `${e.key}="""${e.value}"""` : `${e.key}=${e.value}` })
    else kept.push({ key: e.key, line: envLine(e.key, e.value) ?? e.lines.replace(/^\s*export\s+/, '') })
  }
  return { text: kept.map((k) => k.line).join('\n') + '\n', count: kept.length, dropped, keys: kept.map((k) => k.key) }
}

/** One value of a dotenv file (as Bun reads it), or undefined. */
export function envValue(path, key) {
  if (!existsSync(path)) return undefined
  return parseDotenv(readFileSync(path, 'utf8')).findLast((e) => e.key === key)?.value
}

/**
 * A Postgres app needs a Postgres server in production: DATABASE_URL=postgres://… in .env.production (a managed one: Neon,
 * Supabase, Railway…), or ship init --with-postgres. PGlite (pglite:…) is for this machine only: pg_dump cannot back it up.
 * Answers the reason it cannot be shipped, or null.
 */
export function postgresProblem(root, t) {
  if (t.db !== 'postgres' || t.withPostgres) return null
  const url = envValue(join(root, '.env.production'), 'DATABASE_URL')
  const where = t.kind === 'fly' ? '' : ', or run crmrails ship init <host> --with-postgres to put Postgres on the server'
  if (!url) return `this app keeps its data in Postgres: put DATABASE_URL=postgres://user:password@host:5432/name in .env.production (a managed Postgres: Neon, Supabase, Fly Managed Postgres)${where} (crmrails help database)`
  if (!/^postgres(ql)?:\/\//.test(url)) return `DATABASE_URL in .env.production is ${url.split(':')[0]}:…; in production it must be postgres://user:password@host:5432/name (PGlite is for this machine only; crmrails help database)`
  return null
}

/** Releases that went live on a target, oldest first, as this computer saw them (.crmrails/deploy/<name>.json). */
export function readHistory(root, name) {
  const path = join(root, '.crmrails', 'deploy', `${name}.json`)
  try {
    return JSON.parse(readFileSync(path, 'utf8')).releases ?? []
  } catch {
    return []
  }
}

/** When the live release went live, if it went back there (a rollback): { release, since: ISO time }, or null. */
export function readLive(root, name) {
  try {
    return JSON.parse(readFileSync(join(root, '.crmrails', 'deploy', `${name}.json`), 'utf8')).live ?? null
  } catch {
    return null
  }
}

/** live: { release, since } when a release went live at another time than its id says (a rollback); kept otherwise. */
export function writeHistory(root, name, releases, live = readLive(root, name)) {
  const dir = join(root, '.crmrails', 'deploy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ releases: releases.slice(-20), ...(live ? { live } : {}) }, null, 2) + '\n')
}

/** The last JSON line deploy/errors.ts printed, or { ok: false, error }. */
export function errorsReport(text, fallback = 'no answer from deploy/errors.ts') {
  for (const line of String(text ?? '').trim().split('\n').reverse()) {
    if (!line.startsWith('{')) continue
    try {
      return JSON.parse(line)
    } catch {}
  }
  return { ok: false, error: fallback }
}

/**
 * What ship status shows of the error log: the problems seen since the live release went out (deploy/errors.ts --since
 * <release>), how many of them are new with it, the newest few. null when the release has no error log.
 */
export function problemSummary(report, target) {
  if (!report) return null
  if (!report.ok) return { error: report.error }
  const seen = report.problems.filter((p) => !p.fixed)
  const fresh = seen.filter((p) => p.new && p.level === 'error')
  return {
    sinceDeploy: seen.length,
    new: fresh.length,
    since: report.since,
    newest: seen.slice(0, 5).map((p) => ({ kind: p.kind, place: p.place, message: p.message, count: p.count, new: p.new })),
    ...(seen.length ? { next: `crmrails logs --target ${target}` } : {}),
  }
}

/** The new release's own new problems (first seen since it went out), for the result of a deploy. */
export function newProblems(report) {
  if (!report?.ok) return []
  return report.problems.filter((p) => p.new && p.level === 'error' && !p.fixed).map((p) => ({ kind: p.kind, place: p.place, errorClass: p.errorClass, message: p.message, count: p.count }))
}

/** The warning of a deploy whose new release recorded new problems in its health window (it stays live: it is healthy). */
export const problemsWarning = (list, target) =>
  `the new release recorded ${list.length} new problem${list.length > 1 ? 's' : ''} while it was checked (${list.map((p) => `${p.kind} ${p.place}: ${p.message}`.slice(0, 120)).join('; ')}); it stays live because it passed the health check. See crmrails logs --target ${target}; roll back with crmrails ship rollback if it matters`

/**
 * The new problems of a release the owner was not told about because a message about problems already went out in the
 * last 24 hours (the app sends at most one a day), in plain words for the deploy's result; null otherwise.
 */
export function ownerNotice(report) {
  if (!report?.ok || !report.lastNotified) return null
  const last = new Date(report.lastNotified).getTime()
  const waiting = report.problems.filter((p) => p.new && p.level === 'error' && !p.fixed && p.notified === false)
  if (!waiting.length || Number.isNaN(last) || Date.now() - last >= 24 * 3600_000) return null
  const at = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
  return `The owner has not been sent a message about ${waiting.length === 1 ? 'this new problem' : `these ${waiting.length} new problems`} yet: the app sends at most one message about problems a day, and the last one went out at ${at(last)} UTC. It will be in the next one, after ${at(last + 24 * 3600_000)} UTC (outside quiet hours); the Problems page shows it already.`
}

/**
 * SETUP_CODE in .env.production, written once (mode 600): while the deployed app has no users, its first admin account
 * needs this code (app/api/auth.ts), so whoever opens a new server first cannot take it. bun run dev needs none. Returns
 * the code; null in a dry run of an app that has none yet.
 */
export function ensureSetupCode(root, { dry = false } = {}) {
  const path = join(root, '.env.production')
  const have = envValue(path, 'SETUP_CODE')
  if (have) return have
  if (dry) return null
  const code = randomBytes(9).toString('base64url')
  const before = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const sep = before && !before.endsWith('\n') ? '\n' : ''
  writeFileSync(path, `${before}${sep}# The first admin account of the deployed app needs this code (crmrails ship); it opens nothing once someone signed up.\nSETUP_CODE=${code}\n`, { mode: 0o600 })
  return code
}

/** What ship says about the first admin: the link with the setup code, which works only while the app has no users. */
export const firstAdmin = (url, code) => (code ? `while the app has no users, only the setup code makes its first admin account: open ${url}/#/?setup=${code} (SETUP_CODE in .env.production)` : null)

/**
 * How the deployed app makes its first account, from app/api/auth.ts: 'code' (the POST /setup route calls setupCodeOk), 'old' (a
 * first-admin form of an earlier version that does not ask: crmrails upgrade adds it), 'open' (crmrails add tenants: anyone
 * signs up with an organization of their own, no setup code), null (no auth.ts).
 */
export function setupKind(root) {
  const path = join(root, 'app', 'api', 'auth.ts')
  if (!existsSync(path)) return null
  const auth = readFileSync(path, 'utf8')
  const at = auth.indexOf(".post('/setup'")
  if (at < 0) return auth.includes(".post('/signup'") ? 'open' : null
  // The setup route itself must ask for the code: from its line to the next route of the router.
  const next = auth.slice(at + 1).search(/\n {2}\.(get|post|patch|put|delete|use|route)\(/)
  return /\bsetupCodeOk\(/.test(next < 0 ? auth.slice(at) : auth.slice(at, at + 1 + next)) ? 'code' : 'old'
}

/** The SETUP_CODE of .env.production (written once), for an app whose first account is made through /setup; else null. */
export const setupCodeFor = (root, kind, opts) => (kind === 'code' || kind === 'old' ? ensureSetupCode(root, opts) : null)

/** What ship says about the first account of the app at `url`: { firstAdmin } or { warning } (none for an app without auth.ts). */
export function firstAccount(kind, url, code) {
  if (kind === 'code') return code ? { firstAdmin: firstAdmin(url, code) } : {}
  if (kind === 'open') return { firstAdmin: `sign-up is open by design (crmrails add tenants): each person who signs up at ${url} makes an organization of their own and is its admin; there is no setup code` }
  if (kind === 'old') return { warning: `this app's first-admin form does not ask for the setup code yet: while the app has no users, whoever opens ${url} first makes its first admin account. Run bunx crmrails upgrade (it adds the setup code), then ship again` }
  return {}
}
