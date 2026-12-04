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

export function writeHistory(root, name, releases) {
  const dir = join(root, '.crmrails', 'deploy')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ releases: releases.slice(-20) }, null, 2) + '\n')
}
