// crmrails ship — put the app on a server and keep it working:
//   ship init <host>   provision the target once (bun, folders, service, backup timer, Caddy for a domain)
//   ship               check → snapshot → upload → backup → switch → health; any failure rolls code and data back
//   ship rollback      back to the previous release (--data: also the database from before the current deploy)
//   ship backup        run the backup on the target now (--pull: copy the newest one to this machine)
//   ship status        what runs there
// Every target step is a POSIX sh script from src/deploy/plan.mjs, run over ssh or in a local: folder.
import { existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { findRoot, loadConfig, readJSON, saveConfig } from '../lib/project.mjs'
import { runCheck } from './check.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { makeTransport, parseHost } from '../deploy/transport.mjs'
import * as plan from '../deploy/plan.mjs'
import { dialectOf } from '../lib/dialect.mjs'

const USAGE = `usage:
  crmrails ship init <user@host | local:/abs/path> [--domain d] [--port n] [--name prod] [--with-postgres]
  crmrails ship [--name prod] [--dry-run]
  crmrails ship rollback [--data] [--name prod]
  crmrails ship backup [--pull] [--name prod]
  crmrails ship status [--name prod]`

function parseArgs(argv) {
  const out = { sub: null, args: [], name: 'prod', dry: false, data: false, pull: false, domain: null, port: null, withPostgres: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`)
      return v
    }
    if (a === '--name') out.name = value()
    else if (a === '--domain') out.domain = value()
    else if (a === '--port') out.port = Number(value())
    else if (a === '--dry-run') out.dry = true
    else if (a === '--data') out.data = true
    else if (a === '--pull') out.pull = true
    else if (a === '--with-postgres') out.withPostgres = true
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}\n${USAGE}`)
    else if (!out.sub && ['init', 'rollback', 'backup', 'status'].includes(a)) out.sub = a
    else out.args.push(a)
  }
  if (!/^[a-z][a-z0-9-]*$/.test(out.name)) throw new Error('--name: lowercase letters, digits and -, e.g. --name staging')
  if (out.port !== null && !(Number.isInteger(out.port) && out.port > 0 && out.port < 65536)) throw new Error('--port must be a port number, e.g. --port 3000')
  return out
}

function appName(root) {
  const name = readJSON(join(root, 'package.json')).name ?? basename(root)
  return String(name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'app'
}

/** The deploy settings of `name` from crmrails.json, as the scripts need them. */
function targetOf(root, name) {
  const config = loadConfig(root)
  const d = config.deploy?.[name]
  if (!d) throw new Error(`no deploy target "${name}" in crmrails.json; first run: crmrails ship init root@<server ip> --domain <domain>${name === 'prod' ? '' : ` --name ${name}`}`)
  const where = parseHost(d.host)
  return { name, app: appName(root), host: d.host, domain: d.domain ?? null, dir: d.dir, port: d.port ?? 3000, keep: d.keep ?? 14, local: where.local, db: dialectOf(root), withPostgres: !!d.withPostgres }
}

/** 20261203T101530Z — sorts by time, which is how "previous release" is found. */
const releaseId = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

const log = (msg) => process.stderr.write(`ship: ${msg}\n`)
const print = (obj) => console.log(JSON.stringify(obj, null, 2))

function exec(tr, script, label) {
  const r = tr.run(script, label)
  const out = plan.parseOutput(r.stdout)
  out.ok = r.status === 0 && 'ok' in out
  if (!out.ok && !out.error) out.error = (r.stderr || out.lines.join(' ') || `${label} failed (exit ${r.status})`).trim().split('\n').slice(-3).join(' ')
  return out
}

/** .env.production without the settings ship controls; values never leave this function except to the target. */
function productionEnv(root) {
  const path = join(root, '.env.production')
  if (!existsSync(path)) return null
  const kept = []
  const dropped = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const key = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1]
    if (key && plan.RESERVED_ENV.includes(key)) dropped.push(key)
    else if (key) kept.push(line.replace(/^\s*export\s+/, ''))
  }
  return { text: kept.join('\n') + '\n', count: kept.length, dropped }
}

function uploadSecrets(root, t, tr) {
  const env = productionEnv(root)
  if (!env) return null
  const r = tr.writeSecret(`${t.dir}/shared/.env`, env.text)
  if (r.status !== 0) throw new Error(`could not write ${t.dir}/shared/.env: ${r.stderr ?? ''}`)
  return `shared/.env from .env.production (${env.count} values, not printed)${env.dropped.length ? `; left out ${env.dropped.join(', ')} because ship sets them` : ''}`
}

/** Read the health script's output: the new process answers, with every migration of the release applied. */
function verifyHealth(h, id) {
  if (!h.ok) return { ok: false, error: `health check could not run: ${h.error}` }
  let health = null
  try {
    health = JSON.parse(h.health || 'null')
  } catch {}
  if (!health) return { ok: false, error: `the new release did not answer /api/health: it stopped on start or gave no answer within 30 s (logTail shows why)` }
  if (health.release !== id) return { ok: false, error: `/api/health answers release ${health.release}, expected ${id}: the new release is not the one running` }
  if (health.ok !== true) return { ok: false, error: '/api/health did not answer ok: true' }
  const expected = Number(h.journal)
  if (health.migrations !== expected) return { ok: false, error: `the database has ${health.migrations} migrations applied, the release has ${expected}` }
  const [code, type = ''] = (h.root ?? '').split(' ')
  if (code !== '200' || !type.startsWith('text/html')) return { ok: false, error: `GET / answered ${h.root || 'nothing'}, expected 200 text/html` }
  const warnings = []
  if (h.public !== undefined && !h.public.includes(`"release":"${id}"`)) {
    warnings.push(`https health check did not pass yet (${h.public.slice(0, 120) || 'no answer'}); the app works on the server. Certificates can take a few minutes after DNS points at the server.`)
  }
  return { ok: true, health, warnings }
}

/**
 * A Postgres app needs a Postgres server in production: DATABASE_URL=postgres://… in .env.production (a managed one: Neon,
 * Supabase, Railway…), or ship init --with-postgres. PGlite (pglite:…) is for this machine only: pg_dump cannot back it up.
 * Answers the reason it cannot be shipped, or null.
 */
function postgresProblem(root, t) {
  if (t.db !== 'postgres' || t.withPostgres) return null
  const path = join(root, '.env.production')
  const url = existsSync(path) ? readFileSync(path, 'utf8').match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*["']?([^"'\s]*)/m)?.[1] : undefined
  if (!url) return 'this app keeps its data in Postgres: put DATABASE_URL=postgres://user:password@host:5432/name in .env.production (a managed Postgres: Neon, Supabase, Railway), or run crmrails ship init <host> --with-postgres to put Postgres on the server (crmrails help database)'
  if (!/^postgres(ql)?:\/\//.test(url)) return `DATABASE_URL in .env.production is ${url.split(':')[0]}:…; on a server it must be postgres://user:password@host:5432/name (PGlite is for this machine only; crmrails help database)`
  return null
}

async function init(root, o) {
  const host = o.args[0]
  const where = parseHost(host)
  if (o.withPostgres && dialectOf(root) !== 'postgres') throw new Error('--with-postgres is for apps made with --db postgres; this app keeps its data in SQLite (data.db)')
  if (o.withPostgres && where.local) throw new Error('--with-postgres installs Postgres on a Debian/Ubuntu server; a local: target uses the DATABASE_URL in .env.production')
  const app = appName(root)
  const config = loadConfig(root)
  const prev = config.deploy?.[o.name] ?? {}
  const entry = {
    host,
    domain: o.domain ?? prev.domain ?? null,
    dir: where.local ? where.dir : (prev.dir ?? `/srv/${app}`),
    port: o.port ?? prev.port ?? 3000,
    keep: prev.keep ?? 14,
    ...(o.withPostgres || prev.withPostgres ? { withPostgres: true } : {}),
  }
  config.deploy = { ...(config.deploy ?? {}), [o.name]: entry }
  saveConfig(root, config)
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  log(`provisioning ${tr.describe} (${t.dir})`)
  const r = exec(tr, plan.setupScript(t), 'setup')
  const steps = r.step ?? []
  if (!r.ok) {
    print({ ok: false, target: o.name, steps, error: r.error })
    return 1
  }
  const secret = uploadSecrets(root, t, tr)
  if (secret) steps.push(secret)
  else steps.push('no .env.production here: shared/.env is empty; put server secrets (API keys) in .env.production and run ship')
  print({ ok: true, target: o.name, host: tr.describe, dir: t.dir, steps, next: o.dry ? 'dry run: nothing was changed' : 'crmrails ship' })
  return 0
}

async function deploy(root, o) {
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const out = { ok: false, release: null, step: null, rolledBack: false, error: null, logTail: [] }

  // 0. Postgres apps: a database the server can reach and back up.
  const pgProblem = postgresProblem(root, t)
  if (pgProblem) {
    print({ ...out, step: 'database', error: `${pgProblem}. Nothing was uploaded.` })
    return 1
  }

  // 1. CHECK — nothing leaves this machine unless the full check passes.
  if (o.dry) log('dry run: check and snapshot are skipped; printing what would run')
  else {
    log('check')
    const result = runCheck(root)
    if (!result.ok) {
      print({ ...out, step: 'check', error: 'crmrails check failed; nothing was uploaded. Fix these, then ship again.', errors: result.errors })
      return 1
    }
  }

  // 2. SNAPSHOT — crmrails undo returns code and the local database to this point.
  const id = releaseId()
  out.release = id
  const snap = o.dry ? null : takeSnapshot(root, `ship ${id}`)
  if (snap) log(`snapshot ${snap}`)

  const fail = (step, error) => Object.assign(out, { ok: false, step, error })
  let prev = ''
  let switched = false
  try {
    // 3. RELEASE
    out.step = 'release'
    log(`upload to ${tr.describe}:${t.dir}/releases/${id}`)
    const up = tr.upload(root, `${t.dir}/releases/${id}`)
    if (up.status !== 0) throw Object.assign(new Error(`upload failed: ${(up.stderr ?? '').trim()}`), { step: 'release' })
    const secret = uploadSecrets(root, t, tr)
    if (secret) log(secret)
    const rel = exec(tr, plan.releaseScript(t, id), 'release')
    if (!rel.ok) throw Object.assign(new Error(rel.error), { step: 'release' })
    prev = rel.prev ?? ''

    // 4. BACKUP of the live database
    out.step = 'backup'
    const bak = exec(tr, plan.backupBeforeScript(t, id), 'backup')
    if (!bak.ok) throw Object.assign(new Error(bak.error), { step: 'backup' })
    if (bak.predb) out.backup = bak.predb

    // 5. SWITCH
    out.step = 'switch'
    switched = true
    log(`switch to ${id}${prev ? ` (was ${prev})` : ' (first deploy)'}`)
    const sw = exec(tr, plan.switchScript(t, id), 'switch')
    if (!sw.ok) throw Object.assign(new Error(sw.error), { step: 'switch' })

    // 6. HEALTH
    out.step = 'health'
    if (!o.dry) {
      log('health check')
      const h = verifyHealth(exec(tr, plan.healthScript(t, id), 'health'), id)
      if (!h.ok) throw Object.assign(new Error(h.error), { step: 'health' })
      if (h.warnings.length) out.warnings = h.warnings
      out.migrations = h.health.migrations
    } else exec(tr, plan.healthScript(t, id), 'health')
  } catch (e) {
    fail(e.step ?? out.step, e.message)
    // 7. ROLLBACK
    if (!switched) {
      exec(tr, `rm -rf ${plan.q(`${t.dir}/releases/${id}`)}\necho "@@ok@@"\n`, 'discard')
      out.rolledBack = true
      out.error += '. The live app was not changed.'
    } else {
      log(`rolling back to ${prev || '(nothing: first deploy)'}`)
      const rb = exec(tr, plan.rollbackScript(t, id, prev), 'rollback')
      out.logTail = (rb.log ?? []).slice(-30)
      if (!prev) {
        out.rolledBack = false
        out.error += '. This was the first deploy, so there is no earlier release to go back to; the service is stopped. Fix the error (logTail shows why), check, and ship again.'
      } else {
        const h = rb.ok ? verifyHealth(exec(tr, plan.healthScript(t, prev), 'health'), prev) : { ok: false, error: rb.error }
        if (h.ok) {
          out.rolledBack = true
          out.restored = { release: prev, database: rb.restored ?? null }
        } else {
          out.rolledBack = 'failed'
          out.message =
            `The app on the server is down: the new release failed and going back to ${prev} did not work either (${h.error}). ` +
            'Tell the user in plain words that the live app is not answering, and look at logTail. Do not retry blindly.'
        }
      }
    }
    print(out)
    return 1
  }

  // 8. Keep the newest releases.
  const pr = exec(tr, plan.pruneScript(t), 'prune')
  if (pr.pruned?.length) out.pruned = pr.pruned
  out.ok = true
  out.step = 'done'
  if (prev) out.previous = prev
  if (snap) out.snapshot = snap
  out.url = t.domain ? `https://${t.domain}` : t.local ? `http://127.0.0.1:${t.port}` : `http://<server>:${t.port} (no domain: Caddy is not set up)`
  if (o.dry) out.note = 'dry run: nothing was uploaded, nothing changed'
  print(out)
  return 0
}

async function rollback(root, o) {
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const stamp = releaseId()
  const r = exec(tr, plan.manualRollbackScript(t, { data: o.data, stamp }), 'rollback')
  if (!r.ok) {
    print({ ok: false, error: r.error })
    return 1
  }
  if (o.dry) {
    print({ ok: true, note: 'dry run: nothing changed' })
    return 0
  }
  const h = verifyHealth(exec(tr, plan.healthScript(t, r.to), 'health'), r.to)
  const out = { ok: h.ok, release: r.to, from: r.from }
  if (!h.ok) out.error = `went back to ${r.to}, but it does not answer: ${h.error}`
  out.data = o.data
    ? `restored ${r.restored}: everything entered after ${r.from} was deployed is gone from the live app (the replaced database is kept in ${r.saved})`
    : 'kept: only the code went back'
  print(out)
  return h.ok ? 0 : 1
}

async function backup(root, o) {
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const r = exec(tr, plan.backupNowScript(t), 'backup')
  if (!r.ok) {
    print({ ok: false, error: r.error })
    return 1
  }
  const out = { ok: true, db: r.db || null, uploads: r.uploads || null }
  if (o.pull) {
    out.pulled = []
    for (const remote of [r.db, r.uploads].filter(Boolean)) {
      const local = join(root, '.crmrails', 'backups', basename(remote))
      const d = tr.download(remote, local)
      if (d.status !== 0) {
        print({ ...out, ok: false, error: `could not copy ${remote}: ${d.stderr ?? ''}` })
        return 1
      }
      out.pulled.push(`.crmrails/backups/${basename(remote)}`)
    }
  } else out.note = 'these backups are on the same disk as the app; add --pull to keep a copy on this machine'
  print(out)
  return 0
}

async function status(root, o) {
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const r = exec(tr, plan.statusScript(t), 'status')
  if (!r.ok) {
    print({ ok: false, error: r.error })
    return 1
  }
  let health = null
  try {
    health = JSON.parse(r.health || 'null')
  } catch {}
  print({ ok: true, target: o.name, host: tr.describe, current: r.current || null, previous: r.previous || null, running: r.running === 'yes', health, backups: r.backup ?? [] })
  return 0
}

export async function ship(argv) {
  const o = parseArgs(argv)
  const root = findRoot()
  if (o.sub === 'init') return init(root, o)
  if (o.args.length) throw new Error(`unexpected ${o.args.join(' ')}\n${USAGE}`)
  if (o.sub === 'rollback') return rollback(root, o)
  if (o.sub === 'backup') return backup(root, o)
  if (o.sub === 'status') return status(root, o)
  return deploy(root, o)
}
