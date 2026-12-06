// What every ship target shares: the app's name, the release id, .env.production without the settings ship controls,
// the Postgres rule, the local list of releases, and the output (progress on stderr, one JSON object on stdout).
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

/** .env.production without the settings ship controls; values never leave this function except to the target. */
export function productionEnv(root) {
  const path = join(root, '.env.production')
  if (!existsSync(path)) return null
  const kept = []
  const dropped = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1]
    if (key && RESERVED_ENV.includes(key)) dropped.push(key)
    else if (key) kept.push(line.replace(/^\s*export\s+/, ''))
  }
  return { text: kept.join('\n') + '\n', count: kept.length, dropped, keys: kept.map((l) => l.split('=')[0].trim()) }
}

/** One value of a dotenv file (quotes taken off), or undefined. */
export function envValue(path, key) {
  if (!existsSync(path)) return undefined
  const m = readFileSync(path, 'utf8').match(new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`, 'm'))
  return m ? m[1].trim().replace(/^(["'])(.*)\1$/, '$2') : undefined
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
