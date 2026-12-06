#!/usr/bin/env node
// A fake flyctl for the smoke test of `crmrails ship fly` (not copied into apps). The smoke test puts a `fly` script that
// runs this file first on PATH. State lives in FAKE_FLY_DIR: apps, volumes (folders), secrets, "images" (copies of the
// build context, named registry.fly.io/<app>:<label>) and one "machine" per app: the image's ENTRYPOINT + CMD from its
// Dockerfile, run here as a process with the Dockerfile's ENV, fly.toml's [env], the secrets and --env, where /app is the
// image folder and /data the volume folder. What it answers, as flyctl does (the subset ship uses):
//   version | auth whoami | apps create | status --json | volumes list --json | volumes create | volumes snapshots create
//   secrets import --stage | certs add | deploy (build or --image; waits for fly.toml's health check path, else fails)
//   ssh console --command | ssh sftp get | machine list --json | machine start <id>
// FAKE_FLY_AUTH=0 answers whoami as signed out. FAKE_FLY_IMAGE_STOPPED=1: a deploy of an existing image (--image, as a
// rollback does) answers 0 but leaves the machine stopped, as Fly does when the failed deploy before it still holds the
// machine; `machine start` starts it. `node fake-flyctl.mjs _stop` stops every machine. Every call is logged to
// FAKE_FLY_DIR/calls.log (arguments only; stdin is never logged).
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'

const DIR = process.env.FAKE_FLY_DIR ?? join(process.cwd(), '.fake-fly')
mkdirSync(DIR, { recursive: true })
const STATE = join(DIR, 'state.json')
const load = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : { apps: {} })
const save = (s) => writeFileSync(STATE, JSON.stringify(s, null, 2))
const argv = process.argv.slice(2)
appendFileSync(join(DIR, 'calls.log'), JSON.stringify(argv) + '\n')

const die = (msg, code = 1) => {
  process.stderr.write(`Error: ${msg}\n`)
  process.exit(code)
}
const flag = (name) => {
  const at = argv.indexOf(name)
  return at >= 0 ? argv[at + 1] : undefined
}
const flags = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []))
const appOf = () => {
  const name = flag('--app') ?? flag('-a')
  const s = load()
  if (!name || !s.apps[name]) die(`Could not find App "${name}"`)
  return { s, name, app: s.apps[name] }
}
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
// CRMRAILS_PORTS=lo-hi (a parallel smoke worker's range): a port from the upper half of it, as crmrails try picks.
const portRange = /^(\d+)-(\d+)$/.exec(process.env.CRMRAILS_PORTS ?? '')
const freePort = (left = 50) =>
  new Promise((r, reject) => {
    const lo = portRange ? Math.ceil((Number(portRange[1]) + Number(portRange[2])) / 2) : 0
    const want = portRange ? lo + Math.floor(Math.random() * (Number(portRange[2]) - lo + 1)) : 0
    const srv = createServer()
    srv.on('error', (e) => (portRange && left > 0 ? r(freePort(left - 1)) : reject(e)))
    srv.listen(want, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => r(port))
    })
  })

/** The sections of a small TOML file: { env: {…}, mounts: [{…}], 'http_service.checks': [{…}] }. */
function toml(text) {
  const out = {}
  let cur = out
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    let m
    if ((m = line.match(/^\[\[([\w.]+)\]\]$/))) (out[m[1]] ??= []).push((cur = {}))
    else if ((m = line.match(/^\[([\w.]+)\]$/))) cur = out[m[1]] ??= {}
    else if ((m = line.match(/^(\w+)\s*=\s*(.*)$/))) cur[m[1]] = m[2].replace(/^"(.*)"$/, '$1')
  }
  return out
}

/** The Dockerfile's ENV pairs and its ENTRYPOINT + CMD. */
function dockerfile(text) {
  const env = {}
  for (const m of text.matchAll(/^ENV\s+(.+)$/gm)) for (const pair of m[1].trim().split(/\s+/)) env[pair.split('=')[0]] = pair.slice(pair.indexOf('=') + 1)
  const json = (k) => JSON.parse(text.match(new RegExp(`^${k}\\s+(\\[.*\\])\\s*$`, 'm'))?.[1] ?? '[]')
  return { env, command: [...json('ENTRYPOINT'), ...json('CMD')] }
}

const mapPath = (p, image, volume) => p.replace(/^\/app(?=\/|$)/, image).replace(/^\/data(?=\/|$)/, volume)

function machineEnv(app, image) {
  const vol = app.volumes[0]?.path
  const d = dockerfile(readFileSync(join(image, 'Dockerfile'), 'utf8'))
  const env = { ...process.env }
  for (const [k, v] of Object.entries(d.env)) env[k] = mapPath(v, image, vol)
  return { env, command: d.command.map((c) => mapPath(c, image, vol)) }
}

function stopMachine(app) {
  const pid = app.machine?.pid
  if (!pid || !alive(pid)) return
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    process.kill(pid, 'SIGTERM')
  }
  for (let i = 0; i < 50 && alive(pid); i++) spawnSync('sleep', ['0.1'])
  if (alive(pid)) process.kill(-pid, 'SIGKILL')
}

/** Start the machine's process again with what its last deploy gave it (machine start). */
function launch(name, app) {
  const { command, env, dir } = app.machine.launch
  const log = openSync(join(DIR, `${name}.log`), 'a')
  const child = spawn(command[0], command.slice(1), { cwd: dir, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', log, log] })
  child.unref()
  app.machine.pid = child.pid
  return child
}

const [cmd, sub] = argv
if (cmd === '_stop') {
  const s = load()
  for (const app of Object.values(s.apps)) stopMachine(app)
  process.exit(0)
}
if (cmd === 'version') {
  console.log('fly v0.0.0-fake')
  process.exit(0)
}
if (cmd === 'auth' && sub === 'whoami') {
  if (process.env.FAKE_FLY_AUTH === '0') die("no access token available. Please login with 'flyctl auth login'")
  console.log('person@example.com')
  process.exit(0)
}
if (cmd === 'apps' && sub === 'create') {
  const name = argv[2]
  const s = load()
  if (s.apps[name] || (process.env.FAKE_FLY_TAKEN ?? '').split(',').includes(name)) die('Validation failed: Name has already been taken')
  s.apps[name] = { volumes: [], secrets: {}, port: await freePort(), machine: null, certs: [], snapshots: 0 }
  save(s)
  console.log(`New app created: ${name}`)
  process.exit(0)
}
if (cmd === 'status') {
  const { name, app } = appOf()
  const m = app.machine
  console.log(JSON.stringify({ ID: name, Name: name, Hostname: `127.0.0.1:${app.port}`, Machines: m ? [{ id: 'm1', state: alive(m.pid) ? 'started' : 'stopped', config: { image: m.image } }] : [] }))
  process.exit(0)
}
if ((cmd === 'machine' || cmd === 'machines') && (sub === 'list' || sub === 'ls')) {
  const { app } = appOf()
  const m = app.machine
  console.log(JSON.stringify(m ? [{ id: 'm1', state: alive(m.pid) ? 'started' : 'stopped', config: { image: m.image } }] : []))
  process.exit(0)
}
if ((cmd === 'machine' || cmd === 'machines') && sub === 'start') {
  const { s, name, app } = appOf()
  if (!app.machine || argv[2] !== 'm1') die(`machine ${argv[2]} not found`)
  if (!alive(app.machine.pid)) launch(name, app)
  save(s)
  console.log(`m1 has been started`)
  process.exit(0)
}
if (cmd === 'volumes' && sub === 'list') {
  const { app } = appOf()
  console.log(JSON.stringify(app.volumes.map(({ path, ...v }) => v)))
  process.exit(0)
}
if (cmd === 'volumes' && sub === 'create') {
  const { s, name, app } = appOf()
  const id = `vol_${app.volumes.length + 1}`
  const path = join(DIR, 'volumes', name, id)
  mkdirSync(path, { recursive: true })
  app.volumes.push({ id, name: argv[2], region: flag('--region'), size_gb: Number(flag('--size')), path })
  save(s)
  console.log(`ID: ${id}`)
  process.exit(0)
}
if (cmd === 'volumes' && sub === 'snapshots' && argv[2] === 'create') {
  const s = load()
  const entry = Object.entries(s.apps).flatMap(([n, a]) => a.volumes.map((v) => [n, a, v])).find(([, , v]) => v.id === argv[3])
  if (!entry) die(`volume ${argv[3]} not found`)
  const [n, a, v] = entry
  a.snapshots++
  cpSync(v.path, join(DIR, 'snapshots', n, `${v.id}-${a.snapshots}`), { recursive: true })
  save(s)
  console.log(`Scheduled to snapshot volume ${v.id}`)
  process.exit(0)
}
if (cmd === 'secrets' && sub === 'import') {
  const { s, app } = appOf()
  const input = readFileSync(0, 'utf8')
  for (const line of input.split('\n')) {
    const m = line.match(/^([A-Za-z_]\w*)=(.*)$/)
    if (m) app.secrets[m[1]] = m[2].replace(/^"(.*)"$/, '$1')
  }
  save(s)
  console.log(`Secrets have been staged${argv.includes('--stage') ? '' : ' and deployed'}`)
  process.exit(0)
}
if (cmd === 'certs' && sub === 'add') {
  const { s, app } = appOf()
  app.certs.push(argv[2])
  save(s)
  console.log(`You are creating a certificate for ${argv[2]}`)
  process.exit(0)
}

if (cmd === 'deploy') {
  const { s, name, app } = appOf()
  const ctx = process.cwd()
  const conf = toml(readFileSync(resolve(ctx, flag('--config') ?? 'fly.toml'), 'utf8'))
  let image
  let ref
  if (flag('--image')) {
    ref = flag('--image')
    const label = ref.split(':').pop()
    image = join(DIR, 'images', name, label)
    if (!ref.startsWith(`registry.fly.io/${name}:`) || !existsSync(image)) die(`failed to fetch an image or build from source: ${ref} not found`)
  } else {
    const label = flag('--image-label') ?? `deployment-${Date.now()}`
    ref = `registry.fly.io/${name}:${label}`
    image = join(DIR, 'images', name, label)
    if (!existsSync(join(ctx, 'Dockerfile'))) die('failed to fetch an image or build from source: Dockerfile not found')
    const ignore = existsSync(join(ctx, '.dockerignore')) ? readFileSync(join(ctx, '.dockerignore'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : []
    const ignored = (rel) => ignore.some((p) => (p.endsWith('*') ? rel.startsWith(p.slice(0, -1)) : rel === p || rel.startsWith(p + '/')))
    cpSync(ctx, image, { recursive: true, filter: (src) => src === ctx || !ignored(src.slice(ctx.length + 1)) })
    // the image's `bun install --production`: the build context's dependencies, linked
    if (existsSync(join(ctx, 'node_modules'))) symlinkSync(join(ctx, 'node_modules'), join(image, 'node_modules'))
    console.log(`==> Building image ${ref}\n--> Pushing image done`)
  }
  const mount = conf.mounts?.[0]
  if (mount && !app.volumes.some((v) => v.name === mount.source)) die(`machine needs volume '${mount.source}', which does not exist`)
  const { env, command } = machineEnv(app, image)
  for (const [k, v] of Object.entries(conf.env ?? {})) env[k] = v
  Object.assign(env, app.secrets)
  for (const e of flags('--env')) env[e.split('=')[0]] = e.slice(e.indexOf('=') + 1)
  env.PORT = String(app.port)
  stopMachine(app)
  const own = Object.fromEntries(Object.entries(env).filter(([k, v]) => process.env[k] !== v))
  app.machine = { pid: null, image: ref, env: Object.fromEntries(Object.entries(env).filter(([k]) => !(k in process.env) || k === 'PORT')), dir: image, launch: { command, env: own, dir: image } }
  if (flag('--image') && process.env.FAKE_FLY_IMAGE_STOPPED === '1') {
    save(s)
    console.log(`Visit your newly deployed app at https://${name}.fly.dev/`)
    process.exit(0)
  }
  const child = launch(name, app)
  save(s)
  const path = conf['http_service.checks']?.[0]?.path ?? '/'
  const seconds = Number(process.env.FAKE_FLY_HEALTH_S ?? 30)
  for (let i = 0; i < seconds * 5; i++) {
    if (!alive(child.pid)) break
    try {
      if ((await fetch(`http://127.0.0.1:${app.port}${path}`)).ok) {
        console.log(`Visit your newly deployed app at https://${name}.fly.dev/`)
        process.exit(0)
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  die(`failed to update machine m1: health checks for machine m1 are failing (${ref})`)
}

if (cmd === 'ssh' && sub === 'console') {
  const { app } = appOf()
  const m = app.machine
  if (!m || !alive(m.pid)) die('no started VMs')
  const vol = app.volumes[0]?.path
  const words = (flag('--command') ?? flag('-C') ?? '').split(/\s+/).filter(Boolean).map((w) => mapPath(w, m.dir, vol))
  const { env } = machineEnv(app, m.dir)
  const r = spawnSync(words[0], words.slice(1), { cwd: m.dir, env: { ...env, ...m.env }, encoding: 'utf8' })
  process.stdout.write(r.stdout ?? '')
  process.stderr.write(`Connecting to fdaa::3... complete\n${r.stderr ?? ''}`)
  process.exit(r.status ?? 1)
}
if (cmd === 'ssh' && sub === 'sftp' && argv[2] === 'get') {
  const { app } = appOf()
  const m = app.machine
  if (!m || !alive(m.pid)) die('no started VMs')
  const rest = argv.slice(3).filter((a, i, all) => a !== '--app' && all[i - 1] !== '--app')
  const [remote, local] = rest
  const from = mapPath(remote, m.dir, app.volumes[0]?.path)
  if (!existsSync(from)) die(`${remote}: no such file`)
  mkdirSync(dirname(local), { recursive: true })
  copyFileSync(from, local)
  console.log(`${readFileSync(from).length} bytes written to ${local}`)
  process.exit(0)
}
die(`fake flyctl does not know: ${argv.join(' ')}`)
