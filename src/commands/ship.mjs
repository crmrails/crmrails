// crmrails ship — put the app online and keep it working. Two kinds of target:
//   a server  (user@host or local:/folder): POSIX sh scripts from src/deploy/plan.mjs, run over ssh or in that folder
//   Fly.io    (ship fly): the app's Dockerfile on one Fly machine with a volume, through flyctl (src/deploy/fly.mjs)
//   ship init <host> | fly | --provider p   set the target up once (a provider makes the server from an API token)
//   ship [fly]         check → snapshot → backup → release → health; any failure rolls code and data back
//   ship rollback      back to the previous release (--data: also the database from before the current deploy)
//   ship backup        run the backup on the target now (--pull: copy the newest one to this machine)
//   ship restore <b>   put a backup back (from the target's disk or the S3 bucket)
//   ship status        what runs there
import { basename, join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { runCheck } from './check.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { makeTransport, parseHost } from '../deploy/transport.mjs'
import * as plan from '../deploy/plan.mjs'
import { dialectOf } from '../lib/dialect.mjs'
import { ensureDeployFiles } from '../lib/upgrade.mjs'
import { appName, errorsReport, log, newProblems, ownerNotice, postgresProblem, print, problemSummary, problemsWarning, productionEnv, releaseId, firstAccount, setupCodeFor, setupKind } from '../deploy/common.mjs'
import { FLY_MEMORY, backupFly, deployFly, errorsFly, flyMemory, flyTarget, initFly, isFly, restoreFly, rollbackFly, statusFly } from '../deploy/fly.mjs'
import { PROVIDER_NAMES, provisionServer } from '../deploy/providers.mjs'

const USAGE = `usage:
  crmrails ship init <user@host | local:/abs/path> [--domain d] [--port n] [--name prod] [--with-postgres]
  crmrails ship init --provider hetzner|digitalocean [--region r] [--size s] [--domain d] [--name prod]
  crmrails ship fly [--app name] [--region ams] [--org o] [--domain d] [--memory 256mb|512mb|1gb|2gb] [--name prod]
                                     (set up on first use, then deploy; --memory: the machine's memory, default 512mb)
  crmrails ship [--name prod] [--dry-run]
  crmrails ship rollback [--data] [--name prod]
  crmrails ship backup [--pull] [--name prod]
  crmrails ship restore <backup name> [--force] [--name prod]
                                     (--force: also a backup made by another version of the app)
  crmrails ship status [--name prod]`

function parseArgs(argv) {
  const out = { sub: null, args: [], name: 'prod', dry: false, data: false, pull: false, force: false, domain: null, port: null, withPostgres: false, provider: null, region: null, size: null, app: null, org: null, memory: null }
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
    else if (a === '--force') out.force = true
    else if (a === '--with-postgres') out.withPostgres = true
    else if (a === '--provider') out.provider = value()
    else if (a === '--region') out.region = value()
    else if (a === '--size') out.size = value()
    else if (a === '--app') out.app = value()
    else if (a === '--org') out.org = value()
    else if (a === '--memory') out.memory = value().toLowerCase()
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}\n${USAGE}`)
    else if (!out.sub && ['init', 'rollback', 'backup', 'status', 'restore', 'fly'].includes(a)) out.sub = a
    else out.args.push(a)
  }
  if (!/^[a-z][a-z0-9-]*$/.test(out.name)) throw new Error('--name: lowercase letters, digits and -, e.g. --name staging')
  if (out.memory !== null && !FLY_MEMORY.includes(out.memory)) throw new Error(`--memory: one of ${FLY_MEMORY.join(', ')} (the Fly machine's memory; default 512mb)`)
  if (out.memory !== null && out.sub !== 'fly') throw new Error(`--memory is for crmrails ship fly\n${USAGE}`)
  if (out.force && out.sub !== 'restore') throw new Error(`--force is for crmrails ship restore\n${USAGE}`)
  if (out.port !== null && !(Number.isInteger(out.port) && out.port > 0 && out.port < 65536)) throw new Error('--port must be a port number, e.g. --port 3000')
  return out
}

/** The deploy settings of `name` from crmrails.json, as the scripts need them. */
function targetOf(root, name) {
  const config = loadConfig(root)
  const d = config.deploy?.[name]
  if (!d) throw new Error(`no deploy target "${name}" in crmrails.json; first run: crmrails ship fly (no server needed), or crmrails ship init root@<server ip> --domain <domain>${name === 'prod' ? '' : ` --name ${name}`} (crmrails help deploy)`)
  const where = parseHost(d.host)
  return { name, app: appName(root), host: d.host, domain: d.domain ?? null, dir: d.dir, port: d.port ?? 3000, keep: d.keep ?? 14, local: where.local, db: dialectOf(root), withPostgres: !!d.withPostgres }
}


function exec(tr, script, label) {
  const r = tr.run(script, label)
  const out = plan.parseOutput(r.stdout)
  out.ok = r.status === 0 && 'ok' in out
  if (!out.ok && !out.error) out.error = (r.stderr || out.lines.join(' ') || `${label} failed (exit ${r.status})`).trim().split('\n').slice(-3).join(' ')
  return out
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

async function init(root, o) {
  if (o.args[0] === 'fly') {
    const r = initFly(root, o)
    print({ ...r, ...(r.ok ? { next: o.dry ? 'dry run: nothing was changed' : 'crmrails ship' } : {}) })
    return r.ok ? 0 : 1
  }
  if (o.provider) {
    if (o.args.length) throw new Error(`--provider makes the server; give no host (got ${o.args.join(' ')})`)
    if (!PROVIDER_NAMES.includes(o.provider)) throw new Error(`--provider ${o.provider}: one of ${PROVIDER_NAMES.join(', ')}`)
    if (o.dry) throw new Error('--dry-run cannot show a server that does not exist yet; run without it')
    const made = await provisionServer(root, { provider: o.provider, name: `${appName(root)}-${o.name}`, region: o.region, size: o.size })
    o.args = [made.host]
    o.providerInfo = made.provider
  }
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
    ...(o.providerInfo || prev.provider ? { provider: o.providerInfo ?? prev.provider } : {}),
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
  // The first admin account of the new app needs a code only the person shipping it has (SETUP_CODE).
  const setup = setupKind(root)
  const setupCode = setupCodeFor(root, setup, { dry: o.dry })
  const secret = uploadSecrets(root, t, tr)
  if (secret) steps.push(secret)
  else steps.push('no .env.production here: shared/.env is empty; put server secrets (API keys) in .env.production and run ship')
  const first = firstAccount(setup, t.domain ? `https://${t.domain}` : t.local ? `http://127.0.0.1:${t.port}` : `http://<server>:${t.port}`, setupCode)
  if (first.firstAdmin) steps.push(first.firstAdmin)
  if (first.warning) steps.push(`warning: ${first.warning}`)
  print({ ok: true, target: o.name, host: tr.describe, dir: t.dir, steps, next: o.dry ? 'dry run: nothing was changed' : 'crmrails ship' })
  return 0
}

async function deploy(root, o) {
  if (isFly(root, o.name)) return deployFly(root, o, flyTarget(root, o.name))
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
  // The first admin account needs a code only the person shipping it has (SETUP_CODE in .env.production).
  let setupCode = null
  const setup = setupKind(root)
  try {
    // 3. RELEASE
    out.step = 'release'
    log(`upload to ${tr.describe}:${t.dir}/releases/${id}`)
    const up = tr.upload(root, `${t.dir}/releases/${id}`)
    if (up.status !== 0) throw Object.assign(new Error(`upload failed: ${(up.stderr ?? '').trim()}`), { step: 'release' })
    setupCode = setupCodeFor(root, setup, { dry: o.dry })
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
    if (bak.offsite) out.offsite = bak.offsite
    if (bak.offsitefail) (out.warnings ??= []).push(`the backup before this deploy was not copied to the bucket: ${bak.offsitefail}`)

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
      if (h.warnings.length) out.warnings = [...(out.warnings ?? []), ...h.warnings]
      out.migrations = h.health.migrations
      // The health window: new problems the release recorded at its start (a failing job, a broken reminder) flag it.
      const e = exec(tr, plan.errorsScript(t, ['--since', id, '--settle', '2'], { release: id }), 'errors')
      const report = e.ok ? errorsReport(e.errors) : null
      const fresh = newProblems(report)
      if (fresh.length) {
        out.newProblems = fresh
        out.warnings = [...(out.warnings ?? []), problemsWarning(fresh, o.name)]
      }
      // A new problem the owner was not told about because of the once-a-day rule: said in plain words.
      const notice = ownerNotice(report)
      if (notice) out.ownerNotice = notice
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
  const first = firstAccount(setup, out.url.replace(/ \(.*$/, ''), setupCode)
  if (first.firstAdmin) out.firstAdmin = first.firstAdmin
  if (first.warning) (out.warnings ??= []).push(first.warning)
  if (o.dry) out.note = 'dry run: nothing was uploaded, nothing changed'
  print(out)
  return 0
}

async function rollback(root, o) {
  if (isFly(root, o.name)) return rollbackFly(root, o, flyTarget(root, o.name))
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
  if (isFly(root, o.name)) return backupFly(root, o, flyTarget(root, o.name))
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const r = exec(tr, plan.backupNowScript(t), 'backup')
  if (!r.ok) {
    print({ ok: false, error: r.error })
    return 1
  }
  const out = { ok: true, db: r.db || null, uploads: r.uploads || null, offsite: r.offsite || null }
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
  } else if (!r.offsite) out.note = 'these backups are on the same disk as the app: set up a bucket (BACKUP_S3_*, crmrails help deploy) or add --pull to keep a copy on this machine'
  print(out)
  return 0
}

/** Put a backup back; the service is stopped meanwhile, then checked like after a deploy. */
async function restore(root, o) {
  const name = o.args[0]
  if (!name || o.args.length > 1 || !/^[\w.-]+$/.test(name)) throw new Error(`give one backup name, e.g. crmrails ship restore db-2026-01-31T1430Z.db (ship status lists the newest)\n${USAGE}`)
  if (isFly(root, o.name)) return restoreFly(root, o, flyTarget(root, o.name), name)
  const t = targetOf(root, o.name)
  const tr = makeTransport(t, { dry: o.dry })
  const r = exec(tr, plan.restoreScript(t, name, { force: o.force }), 'restore')
  if (!r.ok) {
    // The app was stopped for the restore and started again: say whether it answers.
    const up = r.release && !o.dry ? verifyHealth(exec(tr, plan.healthScript(t, r.release), 'health'), r.release) : null
    print({ ok: false, error: `${r.error}. Nothing was restored.`, ...(up ? { running: up.ok } : {}) })
    return 1
  }
  if (o.dry) {
    print({ ok: true, note: 'dry run: nothing changed' })
    return 0
  }
  const h = verifyHealth(exec(tr, plan.healthScript(t, r.release), 'health'), r.release)
  print({ ok: h.ok, release: r.release, restored: r.restored, ...(h.ok ? {} : { error: `restored, but the app does not answer: ${h.error}` }) })
  return h.ok ? 0 : 1
}

/** The bucket's backups for ship status (BACKUP_S3_*): how many, and the newest ten with size and time, newest first. */
function bucketSummary(r) {
  if (r.bucketfail !== undefined) return { error: `the bucket could not be listed: ${r.bucketfail}` }
  if (r.bucket === undefined) return null
  let list = null
  try {
    list = JSON.parse(r.bucket)
  } catch {}
  // A release made before 0.10 lists names only.
  const files = list?.bucketFiles ?? list?.bucket?.map((name) => ({ name, size: null, modified: null }))
  if (!files) return null
  const newest = [...files].sort((a, b) => (a.modified && b.modified ? (a.modified < b.modified ? 1 : -1) : a.name < b.name ? 1 : -1)).slice(0, 10)
  return { files: files.length, newest }
}

async function status(root, o) {
  if (isFly(root, o.name)) return statusFly(root, o, flyTarget(root, o.name))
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
  const problems = r.problems === undefined ? null : problemSummary(errorsReport(r.problems), o.name)
  const bucket = bucketSummary(r)
  print({ ok: true, target: o.name, host: tr.describe, current: r.current || null, previous: r.previous || null, running: r.running === 'yes', health, backups: r.backup ?? [], ...(bucket ? { bucket } : {}), ...(problems ? { problems } : {}) })
  return 0
}

/**
 * crmrails logs --target <name>: the error log of the deployed app, as deploy/errors.ts prints it (args: its options).
 * Returns the report ({ ok, release, since, problems } or { ok: false, error }).
 */
export function remoteErrors(root, name, args) {
  if (isFly(root, name)) return errorsFly(root, flyTarget(root, name), args)
  const t = targetOf(root, name)
  const r = exec(makeTransport(t), plan.errorsScript(t, args), 'errors')
  return r.ok ? errorsReport(r.errors) : { ok: false, error: r.error }
}

export async function ship(argv) {
  const o = parseArgs(argv)
  const root = findRoot()
  // Apps made before the Dockerfile and the bucket get them now, so the release has them.
  const added = o.dry ? [] : ensureDeployFiles(root)
  if (added.length) log(`added to this app: ${added.join(', ')}`)
  if (o.sub === 'init') return init(root, o)
  if (o.sub === 'restore') return restore(root, o)
  if (o.sub === 'fly') {
    if (o.args.length) throw new Error(`unexpected ${o.args.join(' ')}\n${USAGE}`)
    if (!isFly(root, o.name)) {
      log('setting up Fly.io (once)')
      const r = initFly(root, o)
      if (!r.ok) {
        print(r)
        return 1
      }
      for (const s of r.steps) log(s)
      if (o.dry) return 0
    } else if (o.memory) log(flyMemory(root, o.memory, { dry: o.dry }))
    return deploy(root, o)
  }
  if (o.args.length) throw new Error(`unexpected ${o.args.join(' ')}\n${USAGE}`)
  if (o.sub === 'rollback') return rollback(root, o)
  if (o.sub === 'backup') return backup(root, o)
  if (o.sub === 'status') return status(root, o)
  return deploy(root, o)
}
