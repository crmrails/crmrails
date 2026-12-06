// crmrails ship on Fly.io: the app's Dockerfile built by Fly, one machine with a volume at /data, HTTPS on <app>.fly.dev.
// Every call to Fly goes through flyctl: the person signs in once with `fly auth login` in a browser, and crmrails never
// sees a password or a token. The guarantees are the server's: the full check before anything is uploaded, a copy of the
// data before the release (pre-<id> on the volume, a volume snapshot, the bucket when set up), a health check of the new
// release from inside the machine, and on failure the previous image again with the data from before the deploy.
//
// Inside the machine (over `fly ssh console`) ship runs the app's own deploy/backup.ts, deploy/health.ts and, at start,
// deploy/start.ts with CRMRAILS_RESTORE; the image of each release is registry.fly.io/<app>:<release id> (--image-label).
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { loadConfig, saveConfig } from '../lib/project.mjs'
import { dialectOf } from '../lib/dialect.mjs'
import { runCheck } from '../commands/check.mjs'
import { takeSnapshot } from '../commands/snapshot.mjs'
import { RELEASE_ID, appName, errorsReport, log, newProblems, ownerNotice, readLive, postgresProblem, print, problemSummary, problemsWarning, productionEnv, readHistory, releaseId, writeHistory, firstAccount, setupCodeFor, setupKind } from './common.mjs'

const INSTALL = 'flyctl is not installed. The person installs it once: on a Mac `brew install flyctl`, on Linux or WSL `curl -L https://fly.io/install.sh | sh` (https://fly.io/docs/flyctl/install/), then runs this again'
const SIGN_IN = 'not signed in to Fly.io. The person runs `fly auth login` in a terminal: a browser opens, they sign in or sign up there (Fly may ask for a payment card). Then run this again. Never ask for their password or a token in chat'
const IN_MACHINE = (cmd) => `sh /app/deploy/entrypoint.sh bun /app/deploy/${cmd}`

/** flyctl as an adapter: run(args, { input }) → { status, stdout, stderr }. The dry one prints the commands instead. */
export function flyctl({ dry = false } = {}) {
  if (dry) {
    return {
      bin: 'fly',
      dry: true,
      run(args, { input } = {}) {
        console.log(`$ fly ${args.join(' ')}${input !== undefined ? '   (values on stdin, not printed)' : ''}`)
        return { status: 0, stdout: '', stderr: '' }
      },
    }
  }
  const bin = ['fly', 'flyctl'].find((b) => spawnSync(b, ['version'], { encoding: 'utf8' }).status === 0) ?? null
  return {
    bin,
    dry: false,
    run(args, { input, timeout = 30 * 60_000 } = {}) {
      const r = spawnSync(bin, args, { encoding: 'utf8', input, timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, FLY_NO_UPDATE_CHECK: '1' } })
      return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
  }
}

const tail = (r) => (r.stderr || r.stdout || '').trim().split('\n').filter(Boolean).slice(-3).join(' ')
const lastJson = (text) => {
  for (const line of text.trim().split('\n').reverse()) {
    try {
      return JSON.parse(line)
    } catch {}
  }
  return null
}
const parseJson = (text, fallback) => {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** The machine's own report (deploy/health.ts): { health, root, journal, backups, restored }, or null. */
function machineHealth(fly, app) {
  const r = fly.run(['ssh', 'console', '--app', app, '--command', IN_MACHINE('health.ts')], { timeout: 120_000 })
  return r.status === 0 ? lastJson(r.stdout) : null
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const stateOf = (m) => m.state ?? m.State

/**
 * After a deploy of an earlier image (a rollback, a restore) Fly can leave the machine stopped: the failed deploy still
 * held it when the new one went out. Every machine that is not started is started, then this waits (up to timeoutMs)
 * until all run. Returns { started: how many it started, running, state: the states it saw last }.
 */
function startMachines(fly, app, timeoutMs = 60_000) {
  const list = () => parseJson(fly.run(['machine', 'list', '--app', app, '--json'], { timeout: 60_000 }).stdout, null)
  let machines = list() ?? []
  const stopped = machines.filter((m) => stateOf(m) !== 'started')
  for (const m of stopped) fly.run(['machine', 'start', m.id ?? m.ID, '--app', app], { timeout: 120_000 })
  const until = Date.now() + timeoutMs
  while (stopped.length && machines.some((m) => stateOf(m) !== 'started') && Date.now() < until) {
    pause(2000)
    machines = list() ?? machines
  }
  return { started: stopped.length, running: machines.length > 0 && machines.every((m) => stateOf(m) === 'started'), state: [...new Set(machines.map(stateOf))].join(', ') || 'none' }
}

/** The machine's report once `release` passes verify, asked again for up to `seconds` (a machine that has just started). */
function healthyWithin(fly, app, release, seconds = 60) {
  const until = Date.now() + seconds * 1000
  for (;;) {
    const m = machineHealth(fly, app)
    const h = verify(m, release)
    if (h.ok || Date.now() >= until) return { m, h }
    pause(3000)
  }
}

/**
 * The deploy of an earlier image has returned 0: start the machine if Fly left it stopped, then wait for `release` to
 * pass the checks. Returns { m, h, note } where h says what is really the case.
 */
function settleOn(fly, app, release) {
  const up = startMachines(fly, app)
  const { m, h } = healthyWithin(fly, app, release)
  if (!h.ok && !up.running) return { m, h: { ok: false, error: `the machine is ${up.state}, not started, after the deploy of ${release}${up.started ? `; fly machine start did not start it within a minute` : ''} (fly status --app ${app})` } }
  return { m, h, note: up.started ? `Fly left the machine stopped after the deploy of ${release}; crmrails started it (fly machine start)` : null }
}

/** The machine's error log (deploy/errors.ts with args), or { ok: false, error }. */
function machineErrors(fly, app, args) {
  const r = fly.run(['ssh', 'console', '--app', app, '--command', IN_MACHINE(['errors.ts', ...args].join(' '))], { timeout: 120_000 })
  return errorsReport(r.stdout, r.status === 0 ? 'no answer from deploy/errors.ts' : `could not read the error log: ${tail(r)}`)
}

/** crmrails logs --target <a Fly target>. */
export function errorsFly(root, t, args) {
  const fly = flyctl()
  const problem = signedIn(fly)
  if (problem) return { ok: false, error: problem }
  return machineErrors(fly, t.app, args)
}

/** The same rules as on a server: this release answers, every migration of the build applied, GET / serves the page. */
function verify(m, id) {
  if (!m) return { ok: false, error: 'could not reach the machine with fly ssh console to check it' }
  const h = m.health
  if (!h) return { ok: false, error: 'the new release did not answer /api/health: it stopped on start or gave no answer within 30 s (fly logs shows why)' }
  if (h.release !== id) return { ok: false, error: `/api/health answers release ${h.release}, expected ${id}: the new release is not the one running` }
  if (h.ok !== true) return { ok: false, error: '/api/health did not answer ok: true' }
  if (h.migrations !== m.journal) return { ok: false, error: `the database has ${h.migrations} migrations applied, the release has ${m.journal}` }
  const [code, type = ''] = (m.root ?? '').split(' ')
  if (code !== '200' || !type.startsWith('text/html')) return { ok: false, error: `GET / answered ${m.root || 'nothing'}, expected 200 text/html` }
  return { ok: true }
}

function status(fly, app) {
  const r = fly.run(['status', '--app', app, '--json'], { timeout: 60_000 })
  return r.status === 0 ? parseJson(r.stdout, null) : null
}

/** The address people open: the custom domain, else what Fly answers as the app's host (<app>.fly.dev). */
function publicUrl(t, st) {
  if (t.domain) return `https://${t.domain}`
  const host = st?.Hostname ?? st?.hostname ?? `${t.app}.fly.dev`
  return `${/^(127\.0\.0\.1|localhost)(:|$)/.test(host) ? 'http' : 'https'}://${host}`
}

/** The memory a Fly machine of shared-cpu-1x may have (ship fly --memory); fly.toml says 512mb unless told. */
export const FLY_MEMORY = ['256mb', '512mb', '1gb', '2gb']

/** ship fly --memory on an app that has fly.toml: its [[vm]] memory line set; returns what was done, in words. */
export function flyMemory(root, memory, { dry = false } = {}) {
  const path = join(root, 'fly.toml')
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const line = /^(\s*memory\s*=\s*)["'][^"'\n]*["']/m
  if (!line.test(text)) return `fly.toml has no memory line: put memory = "${memory}" under [[vm]] by hand, then ship`
  if (!dry) writeFileSync(path, text.replace(line, `$1"${memory}"`))
  return `machine memory ${memory} (fly.toml, [[vm]]); it applies with this deploy`
}

function flyToml(t, memory = '512mb') {
  return `# Fly.io settings of this app, written by crmrails ship fly (crmrails help deploy). One machine: the reminders and jobs
# run inside the app's process, and the SQLite file, the uploads and the backups live on the volume at /data.
app = "${t.app}"
primary_region = "${t.region}"

[build]
  dockerfile = "Dockerfile"

[env]
  APP_URL = "${t.domain ? `https://${t.domain}` : `https://${t.app}.fly.dev`}"

[[vm]]
  size = "shared-cpu-1x"
  memory = "${memory}"

[[mounts]]
  source = "data"
  destination = "/data"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    grace_period = "30s"
    interval = "15s"
    method = "GET"
    path = "/api/health"
    timeout = "5s"
`
}

function signedIn(fly) {
  if (!fly.bin) return INSTALL
  if (fly.dry) return null
  return fly.run(['auth', 'whoami'], { timeout: 60_000 }).status === 0 ? null : SIGN_IN
}

/** Staged secrets from .env.production: they reach the machine with the next deploy; values go on stdin only. */
function stageSecrets(root, fly, app) {
  const env = productionEnv(root, { fly: true })
  if (!env || !env.count) return 'no .env.production here: no secrets on Fly; put API keys in .env.production and ship again'
  const r = fly.run(['secrets', 'import', '--app', app, '--stage'], { input: env.text, timeout: 120_000 })
  if (r.status !== 0) throw new Error(`fly secrets import failed: ${tail(r)}`)
  return `secrets from .env.production (${env.count} values, not printed)${env.dropped.length ? `; left out ${env.dropped.join(', ')} because ship and the Dockerfile control those` : ''}`
}

/** crmrails ship init fly: the app on Fly, its volume, fly.toml, the secrets, the certificate of a custom domain. */
export function initFly(root, o) {
  const fly = flyctl({ dry: o.dry })
  const config = loadConfig(root)
  const prev = config.deploy?.[o.name] ?? {}
  if (prev.host) throw new Error(`deploy target "${o.name}" is the server ${prev.host}; give Fly another name: crmrails ship fly --name fly`)
  const t = {
    kind: 'fly',
    app: o.app ?? prev.app ?? `${appName(root)}-${randomBytes(2).toString('hex')}`,
    region: o.region ?? prev.region ?? 'ams',
    domain: o.domain ?? prev.domain ?? null,
    keep: prev.keep ?? 14,
  }
  if (!/^[a-z][a-z0-9-]{1,62}$/.test(t.app)) throw new Error('--app: lowercase letters, digits and -, e.g. --app acme-crm')
  const steps = []
  const problem = signedIn(fly)
  if (problem) return { ok: false, step: 'sign-in', error: problem }

  if (fly.dry || !status(fly, t.app)) {
    const r = fly.run(['apps', 'create', t.app, ...(o.org ? ['--org', o.org] : [])], { timeout: 120_000 })
    if (r.status !== 0) return { ok: false, step: 'app', error: `fly apps create ${t.app} failed: ${tail(r)}. If the name is taken, choose another: crmrails ship fly --app <name>` }
    steps.push(`app ${t.app} on Fly`)
  } else steps.push(`app ${t.app} exists on Fly`)

  const tomlPath = join(root, 'fly.toml')
  if (!existsSync(tomlPath)) {
    if (!fly.dry) writeFileSync(tomlPath, flyToml(t, o.memory ?? undefined))
    steps.push(`fly.toml (region ${t.region}, ${o.memory ?? '512mb'} of memory, volume data at /data, health check /api/health, one machine always on)`)
  } else {
    const named = readFileSync(tomlPath, 'utf8').match(/^app\s*=\s*["']([^"']+)["']/m)?.[1]
    if (named && named !== t.app) return { ok: false, step: 'app', error: `fly.toml is for the app ${named}, not ${t.app}: run crmrails ship fly --app ${named}, or remove fly.toml` }
    steps.push(o.memory ? flyMemory(root, o.memory, { dry: fly.dry }) : 'fly.toml kept as it is')
  }

  const vols = fly.dry ? [] : parseJson(fly.run(['volumes', 'list', '--app', t.app, '--json']).stdout, [])
  if (!vols.some((v) => v.name === 'data')) {
    const r = fly.run(['volumes', 'create', 'data', '--app', t.app, '--region', t.region, '--size', '1', '--yes'], { timeout: 120_000 })
    if (r.status !== 0) return { ok: false, step: 'volume', error: `fly volumes create failed: ${tail(r)}` }
    steps.push(`volume data (1 GB, ${t.region}); grow it later with fly volumes extend`)
  } else steps.push('volume data exists')

  // The first admin account of the new app needs a code only the person shipping it has (SETUP_CODE).
  const setup = setupKind(root)
  const setupCode = setupCodeFor(root, setup, { dry: fly.dry })
  steps.push(stageSecrets(root, fly, t.app))
  const first = firstAccount(setup, publicUrl(t, null), setupCode)
  if (first.firstAdmin) steps.push(first.firstAdmin)
  if (first.warning) steps.push(`warning: ${first.warning}`)
  if (t.domain) {
    const r = fly.run(['certs', 'add', t.domain, '--app', t.app], { timeout: 120_000 })
    steps.push(r.status === 0 ? `certificate for ${t.domain}: point its DNS at ${t.app}.fly.dev (a CNAME record; fly certs show ${t.domain} --app ${t.app} gives the exact records)` : `could not add the certificate for ${t.domain}: ${tail(r)}`)
  }
  if (!fly.dry) {
    config.deploy = { ...(config.deploy ?? {}), [o.name]: t }
    saveConfig(root, config)
  }
  return { ok: true, target: o.name, host: `fly:${t.app}`, steps }
}

/** crmrails ship to a Fly target. */
export function deployFly(root, o, t) {
  const fly = flyctl({ dry: o.dry })
  const out = { ok: false, release: null, step: null, rolledBack: false, error: null }
  const pg = postgresProblem(root, t)
  if (pg) {
    print({ ...out, step: 'database', error: `${pg}. Nothing was uploaded.` })
    return 1
  }
  const problem = signedIn(fly)
  if (problem) {
    print({ ...out, step: 'sign-in', error: problem })
    return 1
  }

  // 1. CHECK — nothing leaves this machine unless the full check passes.
  if (!o.dry) {
    log('check')
    const result = runCheck(root)
    if (!result.ok) {
      print({ ...out, step: 'check', error: 'crmrails check failed; nothing was uploaded. Fix these, then ship again.', errors: result.errors })
      return 1
    }
  }
  // 2. SNAPSHOT of code and local data (crmrails undo).
  const id = releaseId()
  out.release = id
  const snap = o.dry ? null : takeSnapshot(root, `ship ${id}`)
  if (snap) log(`snapshot ${snap}`)

  const app = t.app
  const backupExt = t.db === 'postgres' ? 'dump' : 'db'
  let prev = null
  let backup = null
  // The first admin account needs a code only the person shipping it has (SETUP_CODE in .env.production).
  let setupCode = null
  const setup = setupKind(root)
  try {
    out.step = 'secrets'
    setupCode = setupCodeFor(root, setup, { dry: fly.dry })
    log(stageSecrets(root, fly, app))

    // 3. BACKUP of the live data, from inside the running machine (none before the first deploy).
    out.step = 'backup'
    const st = fly.dry ? null : status(fly, app)
    const running = (st?.Machines ?? st?.machines ?? []).length > 0
    if (running) {
      const before = machineHealth(fly, app)
      if (RELEASE_ID.test(before?.health?.release ?? '')) prev = before.health.release
      const vol = parseJson(fly.run(['volumes', 'list', '--app', app, '--json']).stdout, []).find((v) => v.name === 'data')
      if (vol && fly.run(['volumes', 'snapshots', 'create', vol.id], { timeout: 300_000 }).status === 0) out.volumeSnapshot = `snapshot of volume ${vol.id}`
      if (!before?.health) {
        // The app does not answer (a failed first deploy, a crash): nothing in the machine can copy the data, and blocking
        // the fix would keep it down. Go on only with the volume snapshot; with no earlier release there is no rollback.
        if (!out.volumeSnapshot) throw Object.assign(new Error('the app on Fly does not answer and no volume snapshot could be taken, so the data cannot be saved first; fly status and fly logs show why'), { step: 'backup' })
        ;(out.warnings ??= []).push(`the app was not answering before this deploy, so only a volume snapshot was taken (fly volumes snapshots list ${vol.id})`)
      } else {
        const b = fly.run(['ssh', 'console', '--app', app, '--command', IN_MACHINE(`backup.ts --pre ${id}`)], { timeout: 600_000 })
        if (b.status !== 0) throw Object.assign(new Error(`could not back up the data before the deploy: ${tail(b)}`), { step: 'backup' })
        if (new RegExp(`pre-${id}\\.${backupExt}`).test(b.stdout)) backup = `pre-${id}.${backupExt}`
        // A copy that was not made is a stop, not a warning: a rollback without it could not put the data back.
        else throw Object.assign(new Error(`the copy of the data before the deploy was not made (${b.stdout.trim().split('\n')[0] || tail(b)})`), { step: 'backup' })
        const offsite = b.stdout.match(/^offsite: (.*)$/m)?.[1]
        if (offsite) out.offsite = offsite
        out.backup = backup
      }
    } else log('first deploy: no machine yet, nothing to back up')

    // 4. RELEASE — Fly builds the Dockerfile, replaces the machine and waits for /api/health (fly.toml).
    out.step = 'deploy'
    log(`fly deploy (release ${id}; the build runs on Fly and takes a few minutes)`)
    const d = fly.run(['deploy', '--app', app, '--config', 'fly.toml', '--remote-only', '--ha=false', '--image-label', id, '--env', `CRMRAILS_RELEASE=${id}`, '--wait-timeout', '5m'])
    if (d.status !== 0) throw Object.assign(new Error(`fly deploy failed: ${tail(d)}`), { step: 'deploy', deployFailed: true })

    // 5. HEALTH, from inside the machine: this release, every migration, the page.
    out.step = 'health'
    if (!fly.dry) {
      log('health check')
      const h = verify(machineHealth(fly, app), id)
      if (!h.ok) throw Object.assign(new Error(h.error), { step: 'health' })
      // The health window: new problems the release recorded at its start flag it (it stays live: it is healthy).
      const report = machineErrors(fly, app, ['--since', id, '--settle', '2'])
      const fresh = newProblems(report)
      if (fresh.length) {
        out.newProblems = fresh
        ;(out.warnings ??= []).push(problemsWarning(fresh, o.name))
      }
      const notice = ownerNotice(report)
      if (notice) out.ownerNotice = notice
    }
  } catch (e) {
    out.step = e.step ?? out.step
    out.error = e.message
    if (['secrets', 'backup'].includes(out.step)) {
      out.rolledBack = true
      out.error += '. The live app was not changed.'
      print(out)
      return 1
    }
    // 6. ROLLBACK — unless the old release still runs untouched (the build failed before the machine was replaced).
    const now = machineHealth(fly, app)
    if (e.deployFailed && prev && now?.health?.release === prev) {
      out.rolledBack = true
      out.error += `. The live app was not changed: ${prev} still runs.`
    } else if (!prev) {
      out.error += '. This was the first deploy, so there is no earlier release to go back to. Fix the error (fly logs --app ' + app + ' shows why), check, and ship again.'
    } else {
      log(`rolling back to ${prev}${backup ? ` with the data from ${backup}` : ''}`)
      const wentBack = new Date().toISOString()
      const env = ['--env', `CRMRAILS_RELEASE=${prev}`, ...(backup ? ['--env', `CRMRAILS_RESTORE=${backup}@${id}`] : [])]
      const r = fly.run(['deploy', '--app', app, '--config', 'fly.toml', '--image', `registry.fly.io/${app}:${prev}`, '--ha=false', ...env, '--wait-timeout', '5m'])
      const { m, h, note } = r.status === 0 ? settleOn(fly, app, prev) : { m: null, h: { ok: false, error: `fly deploy of ${prev} failed: ${tail(r)}` } }
      if (note) (out.warnings ??= []).push(note)
      const restored = m?.restored?.[1] ?? null
      if (h.ok && (!backup || restored?.startsWith('restore:'))) {
        out.rolledBack = true
        out.restored = { release: prev, database: backup }
        writeHistory(root, o.name, readHistory(root, o.name), { release: prev, since: wentBack })
      } else {
        out.rolledBack = 'failed'
        out.message =
          `The live app on Fly may be down or on the wrong data: the new release failed and going back to ${prev} did not fully work (${h.ok ? `restore: ${restored ?? 'not run'}` : h.error}). ` +
          `Tell the user in plain words, and look at fly logs --app ${app}. Do not retry blindly.`
      }
    }
    print(out)
    return 1
  }

  if (!o.dry) writeHistory(root, o.name, [...readHistory(root, o.name).filter((r) => r !== id), id])
  out.ok = true
  out.step = 'done'
  if (prev) out.previous = prev
  if (snap) out.snapshot = snap
  out.url = publicUrl(t, fly.dry ? null : status(fly, app))
  const first = firstAccount(setup, out.url, setupCode)
  if (first.firstAdmin) out.firstAdmin = first.firstAdmin
  if (first.warning) (out.warnings ??= []).push(first.warning)
  if (!fly.dry) {
    const pub = spawnSync(process.execPath, ['-e', `fetch(${JSON.stringify(`${out.url}/api/health`)}, { signal: AbortSignal.timeout(15000) }).then((r) => r.text()).then((t) => console.log(t), (e) => console.log(String(e)))`], { encoding: 'utf8' }).stdout.trim()
    if (!pub.includes(`"release":"${id}"`)) (out.warnings ??= []).push(`${out.url}/api/health did not answer this release yet (${pub.slice(0, 120) || 'no answer'}); the app answers inside the machine. A new certificate can take a few minutes.`)
  } else out.note = 'dry run: nothing was uploaded, nothing changed'
  print(out)
  return 0
}

/** Deploy the image of `release` again, with env; then the machine's report. */
function redeploy(fly, t, release, env) {
  const r = fly.run(['deploy', '--app', t.app, '--config', 'fly.toml', '--image', `registry.fly.io/${t.app}:${release}`, '--ha=false', '--env', `CRMRAILS_RELEASE=${release}`, ...env.flatMap((e) => ['--env', e]), '--wait-timeout', '5m'])
  if (r.status !== 0) return { error: `fly deploy of ${release} failed: ${tail(r)}` }
  if (fly.dry) return { machine: null }
  const { m, h, note } = settleOn(fly, t.app, release)
  return { machine: m, ...(h.ok ? {} : { error: h.error }), note }
}

export function rollbackFly(root, o, t) {
  const fly = flyctl({ dry: o.dry })
  const problem = signedIn(fly)
  if (problem) return print({ ok: false, step: 'sign-in', error: problem }) ?? 1
  const cur = fly.dry ? 'current' : machineHealth(fly, t.app)?.health?.release
  if (!cur) return print({ ok: false, error: 'the app on Fly does not answer, so the live release is unknown; fly status and fly logs show why' }) ?? 1
  const history = readHistory(root, o.name)
  const prev = history.filter((r) => r < cur).pop()
  if (!prev && !fly.dry) return print({ ok: false, error: `there is no release before ${cur} that this computer deployed (.crmrails/deploy/${o.name}.json); fly releases --app ${t.app} --image lists the images` }) ?? 1
  const backup = `pre-${cur}.${t.db === 'postgres' ? 'dump' : 'db'}`
  const stamp = releaseId()
  const wentBack = new Date().toISOString()
  const r = redeploy(fly, t, prev ?? 'previous', o.data ? [`CRMRAILS_RESTORE=${backup}@${stamp}`] : [])
  if (fly.dry) return print({ ok: true, note: 'dry run: nothing changed' }) ?? 0
  const h = r.error ? { ok: false, error: r.error } : verify(r.machine, prev)
  const restored = r.machine?.restored?.[1] ?? ''
  const out = { ok: h.ok && (!o.data || restored.startsWith('restore:')), release: prev, from: cur }
  if (!h.ok) out.error = `went back to ${prev}, but it does not answer: ${h.error}`
  else if (o.data && !restored.startsWith('restore:')) out.error = `went back to ${prev}, but the data was not restored: ${restored || 'no result'}`
  out.data = o.data ? `${restored}: everything entered after ${cur} was deployed is gone from the live app` : 'kept: only the code went back'
  if (r.note) out.warnings = [r.note]
  if (out.ok) writeHistory(root, o.name, history.filter((x) => x !== cur), { release: prev, since: wentBack })
  print(out)
  return out.ok ? 0 : 1
}

export function restoreFly(root, o, t, name) {
  const fly = flyctl({ dry: o.dry })
  const problem = signedIn(fly)
  if (problem) return print({ ok: false, step: 'sign-in', error: problem }) ?? 1
  const cur = fly.dry ? 'current' : machineHealth(fly, t.app)?.health?.release
  if (!cur) return print({ ok: false, error: 'the app on Fly does not answer; fly status and fly logs show why' }) ?? 1
  const r = redeploy(fly, t, cur, [`CRMRAILS_RESTORE=${name}@${releaseId()}${o.force ? '@force' : ''}`])
  if (fly.dry) return print({ ok: true, note: 'dry run: nothing changed' }) ?? 0
  const h = r.error ? { ok: false, error: r.error } : verify(r.machine, cur)
  const restored = r.machine?.restored?.[1] ?? ''
  const ok = h.ok && restored.startsWith('restore:')
  print({ ok, release: cur, restored: restored || null, ...(ok ? {} : { error: h.ok ? restored || 'the restore did not run' : h.error }), ...(r.note ? { warnings: [r.note] } : {}) })
  return ok ? 0 : 1
}

export function backupFly(root, o, t) {
  const fly = flyctl({ dry: o.dry })
  const problem = signedIn(fly)
  if (problem) return print({ ok: false, step: 'sign-in', error: problem }) ?? 1
  const b = fly.run(['ssh', 'console', '--app', t.app, '--command', IN_MACHINE('backup.ts')], { timeout: 600_000 })
  if (b.status !== 0) return print({ ok: false, error: `the backup did not run: ${tail(b)}` }) ?? 1
  const files = (b.stdout.match(/^backup: (.*)$/m)?.[1] ?? '').split(', ').filter((f) => f.startsWith('/'))
  const out = { ok: true, db: files.find((f) => /\/db-/.test(f)) ?? null, uploads: files.find((f) => /\/uploads-/.test(f)) ?? null, offsite: b.stdout.match(/^offsite: (.*)$/m)?.[1] ?? null }
  if (o.pull) {
    out.pulled = []
    for (const remote of files) {
      const local = join(root, '.crmrails', 'backups', basename(remote))
      mkdirSync(dirname(local), { recursive: true })
      const d = fly.run(['ssh', 'sftp', 'get', '--app', t.app, remote, local], { timeout: 600_000 })
      if (d.status !== 0 || (!fly.dry && !existsSync(local))) return print({ ...out, ok: false, error: `could not copy ${remote}: ${tail(d)}` }) ?? 1
      out.pulled.push(`.crmrails/backups/${basename(remote)}`)
    }
  }
  print(out)
  return 0
}

export function statusFly(root, o, t) {
  const fly = flyctl({ dry: o.dry })
  const problem = signedIn(fly)
  if (problem) return print({ ok: false, step: 'sign-in', error: problem }) ?? 1
  const st = status(fly, t.app)
  if (!st) return print({ ok: false, error: `fly status --app ${t.app} failed: is the app there? (fly apps list)` }) ?? 1
  const m = machineHealth(fly, t.app)
  const current = m?.health?.release ?? null
  const live = readLive(root, o.name)
  const machines = st.Machines ?? st.machines ?? []
  print({
    ok: true,
    target: o.name,
    host: `fly:${t.app}`,
    url: publicUrl(t, st),
    current,
    previous: readHistory(root, o.name).filter((r) => current && r < current).pop() ?? null,
    running: machines.some((x) => (x.state ?? x.State) === 'started'),
    machines: machines.length,
    health: m?.health ?? null,
    backups: m?.backups ?? [],
    // since it went live: a rollback's own time when it went back to it, else its id (the time it was deployed)
    ...(current ? { problems: problemSummary(machineErrors(fly, t.app, ['--since', live?.release === current ? live.since : current]), o.name) } : {}),
  })
  return 0
}

export const isFly = (root, name) => loadConfig(root).deploy?.[name]?.kind === 'fly'
export const flyTarget = (root, name) => ({ ...loadConfig(root).deploy[name], name, db: dialectOf(root) })
