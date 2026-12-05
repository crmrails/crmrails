// crmrails try: run the app for real and use it the way people will, then stop it.
// Starts `bun server.ts` on a free port with a temporary database (data.db is never touched), signs up an admin,
// invites managers A and B (each sets a password from the one-time link), and for every entity made by `crmrails add entity`: A creates, lists (a page of one, a search),
// reads, updates and deletes a row, and an empty PATCH answers 400; the admin reads it, and a row the admin links to
// A's record (--parent or a required link) is A's; B is refused it (404 on owned rows, 403 on edits of shared ones)
// and cannot link to it; a signed-out visitor gets 401. Every public form made by `crmrails add form` is sent once as a visitor; every
// booking made by `crmrails add booking` gets hours, a race of two visitors for one slot, and a cancel; classes made by
// `crmrails add classes` get a race of two people for the last place, the cancel link, attendance, a teacher kept to their own
// classes and accounts kept to their own places. File fields: A uploads
// and downloads a file, B and the visitor are refused it, and the file goes from the disk with its row.
// In an app with organizations (crmrails.json "tenants") the admin signs up a first organization and the admin of
// a second one sees, edits and links to none of its rows; forms are sent to the first organization's slug.
// Staff roles (crmrails add role, as crmrails.json recorded them): a person of each role gets 403 on tables it has no right to and on writes where it
// may only read, and sees only its rows (own, all, or assigned to it). Accounts (crmrails add accounts): staff invite two
// accounts of each kind to two records; each sees and adds only rows of its own record, never opens staff routes, and
// staff never open theirs. File fields follow the row: a role or an account downloads a file exactly when it sees the row.
// The browser bundle is built and the page and its assets must answer 200. With --visual every page is then opened in a
// headless Chrome as each of these people (src/try/visual.mjs): screenshots and layout findings. Prints one line per area,
// then "all passed" or "N failed"; exit code 1 on a failure.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { hasBun } from '../lib/run.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { an, sample, sampleFile, singularOf } from './entity.mjs'
import { runVisual } from '../try/visual.mjs'

/**
 * The app's Dockerfile builds, when Docker runs here. The image changes only with the Dockerfile, .dockerignore,
 * package.json and bun.lock (the code is copied in as it is), so a build that passed for the same four files is not run
 * again (.crmrails/docker-build.json). Answers { did } or { problems } or { skipped }.
 */
export function dockerBuild(root) {
  if (!existsSync(join(root, 'Dockerfile'))) return { skipped: 'no Dockerfile (crmrails ship adds one)' }
  if (process.env.CRMRAILS_DOCKER === 'off') return { skipped: 'CRMRAILS_DOCKER=off' }
  const info = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { encoding: 'utf8', timeout: 20_000 })
  if (info.error?.code === 'ENOENT') return { skipped: 'Docker is not installed here; a host (Fly) builds the image when you ship' }
  if (info.status !== 0) return { skipped: 'Docker is installed but not running; start it to build the image here' }
  const hash = createHash('sha256')
  for (const f of ['Dockerfile', '.dockerignore', 'package.json', 'bun.lock']) hash.update(`${f}\0${existsSync(join(root, f)) ? readFileSync(join(root, f)) : ''}\0`)
  const digest = hash.digest('hex')
  const stampPath = join(root, '.crmrails', 'docker-build.json')
  try {
    const stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
    if (stamp.hash === digest) return { did: `the image built on ${stamp.at.slice(0, 10)} from the same Dockerfile, package.json and bun.lock (${stamp.size})` }
  } catch {}
  const tag = `crmrails-try-${String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name || 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}`
  const b = spawnSync('docker', ['build', '-q', '-t', tag, '.'], { cwd: root, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 })
  if (b.status !== 0) {
    const out = ((b.stderr ?? '') + (b.stdout ?? '')).split('\n').filter((l) => l.trim())
    return { problems: [`docker build failed: ${out.filter((l) => /error|ERROR|failed/.test(l)).slice(-3).join(' | ') || out.slice(-3).join(' | ')}`] }
  }
  const bytes = Number(spawnSync('docker', ['image', 'inspect', '--format', '{{.Size}}', tag], { encoding: 'utf8' }).stdout.trim())
  const size = bytes ? `${Math.round(bytes / 1e6)} MB` : 'size unknown'
  mkdirSync(join(root, '.crmrails'), { recursive: true })
  writeFileSync(stampPath, JSON.stringify({ hash: digest, at: new Date().toISOString(), size, tag }, null, 2) + '\n')
  return { did: `docker build passes (image ${tag}, ${size})` }
}

const PASSWORD = 'try-password-1'

/** A multipart form with a small file this field accepts. */
function fileFormOf(f) {
  const s = sampleFile(f.types?.[0] ?? 'pdf')
  const form = new FormData()
  form.append('file', new Blob([Uint8Array.from(s.bytes)]), s.name)
  return form
}
/** The download route of file field f of a row: /<table>/<id>/<field> (file 0 of a list). */
const fileUrl = (base, id, f) => `${base}/${id}/${f.key}${f.many ? '/0' : ''}`
const SKIP_KEYS = new Set(['id', 'ownerId', 'createdBy', 'orgId', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])

/** A TCP port nobody listens on: one the system picks, or with CRMRAILS_PORTS=lo-hi one from the upper half of that range (parallel self-test workers each own a range). */
function freePort() {
  const range = /^(\d+)-(\d+)$/.exec(process.env.CRMRAILS_PORTS ?? '')
  const lo = range ? Math.ceil((Number(range[1]) + Number(range[2])) / 2) : 0
  const pick = (left) =>
    new Promise((resolve, reject) => {
      const want = range ? lo + Math.floor(Math.random() * (Number(range[2]) - lo + 1)) : 0
      const srv = createServer()
      srv.on('error', (e) => (range && left > 0 ? resolve(pick(left - 1)) : reject(e)))
      srv.listen(want, '127.0.0.1', () => {
        const { port } = srv.address()
        srv.close(() => resolve(port))
      })
    })
  return pick(50)
}

/** The rows of a list answer: { rows, total } from lists made by add entity, a plain array from older ones. */
const rowsOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.rows) ? body.rows : null)

/** Columns of every table in app/db/schema.ts, read by bun (src/try/columns.ts). */
function readColumns(root) {
  const r = spawnSync('bun', [join(FRAMEWORK_ROOT, 'src', 'try', 'columns.ts'), root], { cwd: root, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DATABASE_PATH: ':memory:', NODE_ENV: 'test' } })
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('@@crmrails-columns@@'))
  if (!line) throw new Error(`cannot load app/db/schema.ts: ${((r.stderr ?? '') + (r.stdout ?? '')).trim().split('\n').slice(-3).join(' ')}; run bunx crmrails check`)
  return JSON.parse(line.slice('@@crmrails-columns@@'.length))
}

export async function tryApp({ root = findRoot(), visual = false, pages = null } = {}) {
  if (!hasBun()) throw new Error('bun is not installed; crmrails try runs the app with bun (https://bun.sh)')
  if (!existsSync(join(root, 'node_modules'))) throw new Error('run bun install first')
  const config = loadConfig(root)
  const tenants = !!config.tenants
  const columns = readColumns(root)
  const tmp = mkdtempSync(join(tmpdir(), 'crmrails-try-'))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const log = []
  // NODE_ENV=test: mail stays in the outbox, uploads go to a temp folder (see app/api/_mail.ts, _files.ts).
  const server = spawn('bun', ['server.ts'], {
    cwd: root,
    // A Postgres app gets PGlite in memory: Postgres inside the server process, gone when it stops.
    env: { ...process.env, PORT: String(port), DATABASE_PATH: join(tmp, 'try.db'), DATABASE_URL: 'pglite:memory', UPLOADS_DIR: join(tmp, 'uploads'), NODE_ENV: 'test', MAIL_PROVIDER: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let exited = null
  server.on('exit', (code) => (exited = code ?? 'signal'))
  for (const s of [server.stdout, server.stderr]) s.on('data', (d) => log.push(...String(d).split('\n').filter((l) => l.trim())))
  const stop = () => {
    if (exited === null) server.kill()
  }
  process.once('exit', stop)
  process.once('SIGINT', () => {
    stop()
    process.exit(130)
  })

  const extra = [...Object.keys(config.roles ?? {}).map((r) => `${an(r)}`), ...Object.keys(config.accounts ?? {}).map((k) => `two ${k} accounts`)]
  const lines = [`crmrails try: the app on port ${port} with a temporary database; an admin, managers A and B, a signed-out visitor${tenants ? ", the admin of another organization" : ''}${extra.length ? `, ${extra.join(', ')}` : ''}`]
  let failed = 0
  let errors500 = 0
  const report = (name, problems, did, skipped = null) => {
    if (skipped) lines.push(`- ${name}: not tried, ${skipped}`)
    else if (!problems.length) lines.push(`✓ ${name}: ${did}`)
    else {
      failed++
      lines.push(`✗ ${name}:`)
      for (const p of problems.slice(0, 6)) lines.push(`    ${p}`)
      if (problems.length > 6) lines.push(`    ${problems.length - 6} more`)
    }
  }

  let up = false
  try {
    for (let i = 0; i < 150 && exited === null; i++) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) {
          up = true
          break
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    if (!up) {
      lines.push(`✗ server: bun server.ts did not start${exited !== null ? ` (exit ${exited})` : ' in 15 s'}:`, ...log.slice(-6).map((l) => `    ${l.split(root + '/').join('').slice(0, 200)}`))
      lines.push('    fix the error above; bunx crmrails check shows more')
      failed++
      lines.push(`${failed} failed`)
      console.log(lines.join('\n'))
      return 1
    }

    // ---- people ----
    const session = (who) => {
      let cookie = ''
      const as = async (method, path, json) => {
        let res
        try {
          // A FormData is a file upload (multipart); anything else goes as JSON.
          const form = json instanceof FormData
          res = await fetch(`${base}/api${path}`, {
            method,
            headers: { ...(form ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) },
            body: json === undefined ? undefined : form ? json : JSON.stringify(json),
            signal: AbortSignal.timeout(15_000),
          })
        } catch (e) {
          return { status: 0, body: null, error: `no answer (${e.name === 'TimeoutError' ? 'timed out after 15 s' : e.message})`, who, method, path }
        }
        const set = res.headers.get('set-cookie')
        if (set) cookie = set.split(';')[0]
        const text = await res.text()
        let body = text
        try {
          body = JSON.parse(text)
        } catch {}
        if (res.status >= 500) errors500++
        return { status: res.status, body, error: typeof body === 'object' && body ? body.error : String(text).slice(0, 120), who, method, path }
      }
      // The session cookie, for the browser of try --visual.
      as.cookie = () => cookie
      return as
    }
    const admin = session('the admin')
    const A = session('manager A')
    const B = session('manager B')
    const anon = session('a signed-out visitor')
    // Organizations: X is the admin of a second organization.
    const X = tenants ? session("another organization's admin") : null
    // Who try --visual opens the pages as: viewer → session.
    const viewers = new Map([
      ['admin', admin],
      ['manager', A],
    ])
    const shown = (r) => `${r.method} /api${r.path} as ${r.who}`
    const got = (r) => `${r.status}${r.error ? ` ${JSON.stringify(String(r.error).slice(0, 160))}` : ''}`
    /** Adds a problem unless r.status is one of `want`. */
    const want = (problems, r, ...codes) => {
      if (codes.includes(r.status)) return true
      problems.push(`${shown(r)}: expected ${codes.join(' or ')}, got ${got(r)}${r.status >= 500 ? ' (server log below)' : ''}`)
      return false
    }

    const team = []
    const setup = tenants
      ? await admin('POST', '/auth/signup', { organization: 'Try organization', email: 'admin@example.com', password: PASSWORD, name: 'Try Admin' })
      : await admin('POST', '/auth/setup', { email: 'admin@example.com', password: PASSWORD, name: 'Try Admin' })
    want(team, setup, 200)
    for (const [who, n] of [
      [A, 'a'],
      [B, 'b'],
    ]) {
      // An invite answers its one-time link; the manager sets a password with it and is signed in.
      const invited = await admin('POST', '/users/invites', { email: `manager-${n}@example.com`, name: `Manager ${n.toUpperCase()}`, role: 'manager' })
      const token = want(team, invited, 200) ? String(invited.body?.link ?? '').split('/').pop() : ''
      if (invited.status === 200 && !token) team.push(`${shown(invited)}: the answer has no link (app/api/users.ts)`)
      if (token) {
        want(team, await who('POST', '/auth/accept-invite', { token, password: PASSWORD }), 200)
        const reused = await anon('POST', '/auth/accept-invite', { token, password: PASSWORD })
        if (reused.status >= 200 && reused.status < 300) team.push(`${shown(reused)}: an invite link worked twice`)
      }
      want(team, await who('POST', '/auth/login', { email: `manager-${n}@example.com`, password: PASSWORD }), 200)
    }
    // Manager A changes their password: the current one is required.
    want(team, await A('POST', '/account/password', { current: 'not-the-password', password: PASSWORD + '-2' }), 400)
    want(team, await A('POST', '/account/password', { current: PASSWORD, password: PASSWORD }), 200)
    want(team, await anon('POST', '/auth/forgot', { email: 'manager-a@example.com' }), 200)
    want(team, await A('GET', '/users'), 403)
    const aId = (await A('GET', '/auth/me')).body?.user?.id ?? null
    want(team, await A('GET', '/users/names'), 200)
    want(team, await anon('GET', '/users/names'), 401)
    let org = null // the first organization: { id, slug }
    let otherOrgId = null
    if (X) {
      const me = await admin('GET', '/auth/me')
      org = me.body?.organization ? { id: me.body.user?.orgId, slug: me.body.organization.slug } : null
      if (!org?.slug) team.push(`${shown(me)}: no organization in the answer (app/api/auth.ts)`)
      want(team, await X('POST', '/auth/signup', { organization: 'Try other organization', email: 'other-admin@example.com', password: PASSWORD, name: 'Other Admin' }), 200)
      otherOrgId = (await X('GET', '/auth/me')).body?.user?.orgId ?? null
      if (otherOrgId == null || otherOrgId === org?.id) team.push(`POST /api/auth/signup as ${"another organization's admin"}: did not make a second organization`)
      const meA = (await A('GET', '/auth/me')).body?.user
      for (const path of ['/users', '/users/names']) {
        const r = await X('GET', path)
        if (want(team, r, 200) && Array.isArray(r.body) && r.body.some((u) => u.id === meA?.id)) team.push(`${shown(r)}: lists a person of another organization (app/api/users.ts: inOrg(c.get('user'), users.orgId))`)
      }
      if (meA?.id) {
        const r = await X('DELETE', `/users/${meA.id}`)
        if (r.status >= 200 && r.status < 300) team.push(`${shown(r)}: removed a person of another organization`)
        else want(team, r, 404)
      }
    }
    report('team', team, tenants ? "sign-up makes an organization and its admin; the admin invites managers, who set their passwords from the link once; only the admin manages the team; another organization's admin sees none of them" : 'the first account is admin; the admin invites managers, who set their passwords from the link once; only the admin manages the team')
    if (team.length) return finish()

    // ---- entities ----
    const entities = config.entities ?? {}
    // Totals with --min/--max (crmrails add total): rows try adds move them by 1, upward when there is a floor.
    const bounded = Object.values(config.totals ?? {}).filter((x) => x.min !== undefined || x.max !== undefined)
    const boundMessages = (name) => bounded.filter((x) => x.child === name).flatMap((x) => Object.values(x.messages ?? {}))
    const rowsOfA = new Map() // table export name → a row manager A made (used for links)
    let n = 0
    /** A body for table `name`: config fields by type, plus any required column added by hand; links point at A's rows. */
    const bodyFor = (name, fields) => {
      n++
      const out = {}
      for (const col of columns[name] ?? []) {
        if (col.primary || SKIP_KEYS.has(col.key)) continue
        // A required link to a person on the team: manager A.
        if (col.ref === 'users') {
          if (col.notNull && aId != null) out[col.key] = aId
          continue
        }
        const f = fields.find((x) => x.key === col.key)
        if (col.ref) {
          const parent = rowsOfA.get(col.ref)
          if (parent) out[col.key] = parent.id
          else if (col.notNull) return { missing: col.ref }
          continue
        }
        if (f?.type === 'status' || (col.values.length && col.hasDefault && !f)) continue
        if (!f && (!col.notNull || col.hasDefault)) continue
        const type = f?.type ?? (col.values.length ? 'enum' : { string: 'text', number: 'int', boolean: 'bool', date: 'datetime' }[col.type] ?? 'text')
        // The values the generated tests use (a phone looks like a phone), so a format rule rarely refuses them.
        out[col.key] = sample({ name: f?.name ?? col.key, type, unique: f?.unique, values: f?.values ?? col.values }).value(n)
      }
      for (const x of bounded.filter((x) => x.child === name)) {
        if (x.field) out[x.field] = 1
        if (x.sign) out[x.sign.key] = x.min === undefined ? x.sign.minus[0] : x.sign.plus[0]
      }
      return { body: out }
    }
    for (const [plural, ent] of Object.entries(entities)) {
      const problems = []
      const fields = ent.fields ?? []
      if (!columns[plural]) {
        report(plural, [], '', `there is no table ${plural} in app/db/schema.ts`)
        continue
      }
      const owned = columns[plural].some((c) => c.key === 'ownerId')
      const made = bodyFor(plural, fields)
      if (made.missing) {
        report(plural, [], '', entities[made.missing] ? `it needs ${an(made.missing)} row and ${made.missing} failed above` : `it needs ${an(made.missing)} row, and try makes rows only of tables added by crmrails add entity`)
        continue
      }
      const url = `/${plural}`
      const file = `app/api/${plural}.ts`
      // Rows that use up a pass (crmrails add payments --uses): manager A's holder gets credits first, or each POST is 409.
      for (const pay of Object.values(config.payments ?? {})) {
        const holderKey = (entities[pay.ledger]?.fields ?? []).find((f) => f.ref === pay.holder)?.key
        if (pay.uses === plural && holderKey && rowsOfA.get(pay.holder)) await A('POST', `/${pay.ledger}`, { [holderKey]: rowsOfA.get(pay.holder).id, qty: 1000, kind: 'in' })
      }
      const created = await A('POST', url, made.body)
      if (!want(problems, created, 200) || typeof created.body?.id !== 'number') {
        if (created.status === 200) problems.push(`${shown(created)}: the answer has no id`)
        if (created.status === 400) problems.push(`the body try sent: ${JSON.stringify(made.body)}`)
        report(plural, problems)
        continue
      }
      const id = created.body.id
      rowsOfA.set(plural, created.body)
      const list = await A('GET', url)
      if (want(problems, list, 200) && !rowsOf(list.body)?.some((r) => r.id === id)) problems.push(`${shown(list)}: the new row ${id} is not in the list`)
      // Lists made by add entity page and search (GET ?limit=1, ?q=).
      const paged = typeof list.body?.total === 'number'
      let searchedBy = null
      if (paged) {
        const one = await A('GET', `${url}?limit=1`)
        if (want(problems, one, 200) && !(one.body?.rows?.length === 1 && one.body.total >= 1)) problems.push(`${shown(one)}: expected one row and a total of at least 1, got ${JSON.stringify(one.body).slice(0, 160)}`)
        const searched = fields.find((f) => (f.type === 'text' || f.type === 'email') && typeof made.body[f.key] === 'string')
        if (searched) {
          searchedBy = searched.key
          const found = await A('GET', `${url}?q=${encodeURIComponent(made.body[searched.key])}`)
          if (want(problems, found, 200) && !rowsOf(found.body)?.some((r) => r.id === id)) problems.push(`${shown(found)}: the search by ${searched.key} does not find row ${id}`)
        }
      }
      const read = await A('GET', `${url}/${id}`)
      if (want(problems, read, 200) && read.body?.id !== id) problems.push(`${shown(read)}: answered another row`)
      const textCol = columns[plural].find((c) => c.type === 'string' && !c.values.length && !c.ref && !SKIP_KEYS.has(c.key) && (fields.find((f) => f.key === c.key)?.type ?? 'text') === 'text')
      // A text field gets a new value; without one, the first field is sent again as it is.
      const firstKey = Object.keys(made.body).find((k) => !columns[plural].find((c) => c.key === k)?.ref) ?? Object.keys(made.body)[0]
      const change = textCol ? { [textCol.key]: `Try edited ${id}` } : firstKey ? { [firstKey]: made.body[firstKey] } : {}
      if (!ent.ledger) {
        if (Object.keys(change).length) {
          const patched = await A('PATCH', `${url}/${id}`, change)
          if (want(problems, patched, 200) && textCol && patched.body?.[textCol.key] !== change[textCol.key]) problems.push(`${shown(patched)}: ${textCol.key} did not change`)
        }
        const blank = await A('PATCH', `${url}/${id}`, {})
        if (!want(problems, blank, 400)) problems.push(`  an empty PATCH must answer 400 (${file}: if (!Object.keys(data).length) throw new HTTPException(400, ...))`)
      } else {
        want(problems, await A('PATCH', `${url}/${id}`, {}), 403, 404, 405)
        want(problems, await A('DELETE', `${url}/${id}`), 403, 404, 405)
      }
      want(problems, await admin('GET', `${url}/${id}`), 200)
      // A row the admin links to A's record belongs to A (crmrails.json ownerFrom: the link that decides the owner).
      if (owned && ent.ownerFrom && made.body[ent.ownerFrom] !== undefined) {
        const byAdmin = await admin('POST', url, bodyFor(plural, fields).body)
        if (want(problems, byAdmin, 200) && byAdmin.body?.id) {
          const seen = await A('GET', `${url}/${byAdmin.body.id}`)
          const parent = columns[plural].find((c) => c.key === ent.ownerFrom)?.ref ?? ent.ownerFrom
          if (seen.status === 404) problems.push(`${shown(seen)}: a row the admin linked to manager A's ${parent} row is not visible to A; expected 200 (${file}: take ownerId from the ${parent} row, not from the admin)`)
          else want(problems, seen, 200)
        }
      }

      // Manager B and a visitor.
      const leakFix = owned ? ` (${file}: every query keeps visibleTo(user, ${plural}.ownerId))` : ''
      const bRead = await B('GET', `${url}/${id}`)
      if (owned && bRead.status === 200) problems.push(`${shown(bRead)}: answered manager A's row; expected 404${leakFix}`)
      else want(problems, bRead, owned ? 404 : 200)
      const bList = await B('GET', url)
      if (want(problems, bList, 200) && rowsOf(bList.body)) {
        const sees = rowsOf(bList.body).some((r) => r.id === id)
        if (owned && sees) problems.push(`${shown(bList)}: lists manager A's row${leakFix}`)
        if (!owned && !sees) problems.push(`${shown(bList)}: a shared row of manager A is missing`)
      }
      if (!ent.ledger) {
        for (const [method, json] of [
          ['PATCH', textCol ? { [textCol.key]: 'Taken by B' } : change],
          ['DELETE', undefined],
        ]) {
          const r = await B(method, `${url}/${id}`, json)
          if (r.status >= 200 && r.status < 300) problems.push(`${shown(r)}: changed manager A's row (answered ${r.status})${leakFix}`)
          else want(problems, r, owned ? 404 : 403)
        }
      }
      const linksToOwned = columns[plural].filter((c) => c.ref && made.body[c.key] !== undefined && columns[c.ref]?.some((x) => x.key === 'ownerId'))
      if (linksToOwned.length) {
        const r = await B('POST', url, bodyFor(plural, fields).body)
        if (r.status === 200) problems.push(`${shown(r)}: linked to manager A's ${linksToOwned.map((c) => c.ref).join(', ')} row; expected 404 (${file}: assertVisible before saving)`)
        else want(problems, r, 404)
      }
      if (X) {
        const orgFix = ` (${file}: ${owned ? `visibleTo(user, ${plural}.ownerId)` : `inOrg(user, ${plural}.orgId)`} in every query)`
        const xRead = await X('GET', `${url}/${id}`)
        if (xRead.status === 200) problems.push(`${shown(xRead)}: answered a row of another organization; expected 404${orgFix}`)
        else want(problems, xRead, 404)
        const xList = await X('GET', url)
        if (want(problems, xList, 200) && rowsOf(xList.body)?.some((r) => r.id === id)) problems.push(`${shown(xList)}: lists a row of another organization${orgFix}`)
        if (!ent.ledger) {
          for (const [method, json] of [
            ['PATCH', textCol ? { [textCol.key]: 'Taken by another organization' } : change],
            ['DELETE', undefined],
          ]) {
            const r = await X(method, `${url}/${id}`, json)
            if (r.status >= 200 && r.status < 300) problems.push(`${shown(r)}: changed a row of another organization (answered ${r.status})${orgFix}`)
            else want(problems, r, 404)
          }
        }
        const links = columns[plural].filter((c) => c.ref && made.body[c.key] !== undefined)
        if (links.length) {
          const r = await X('POST', url, bodyFor(plural, fields).body)
          if (r.status === 200) problems.push(`${shown(r)}: linked to another organization's ${links.map((c) => c.ref).join(', ')} row; expected 404 (${file}: assertVisible before saving)`)
          else want(problems, r, 404)
        }
        const forged = await A('POST', url, { ...bodyFor(plural, fields).body, orgId: otherOrgId })
        if (want(problems, forged, 200) && forged.body?.orgId !== org?.id) problems.push(`${shown(forged)} with orgId of another organization in the body: the row went to organization ${forged.body?.orgId}; orgId comes from c.get('user').orgId (${file})`)
      }
      want(problems, await anon('GET', url), 401)
      want(problems, await anon('GET', `${url}/${id}`), 401)
      want(problems, await anon('POST', url, made.body), 401)

      // File fields: A uploads one and gets it back; B (on owned rows), the visitor and another organization do not.
      const fileFields = ent.ledger ? [] : fields.filter((f) => f.type === 'file')
      const fileForm = fileFormOf
      const fileFix = owned ? ` (${file}: read the row with visibleTo(user, ${plural}.ownerId) before sendStored)` : ''
      for (const f of fileFields) {
        const one = `${url}/${id}/${f.key}${f.many ? '/0' : ''}`
        if (!want(problems, await A('POST', `${url}/${id}/${f.key}`, fileForm(f)), 200)) continue
        const got = await A('GET', one)
        if (want(problems, got, 200) && !String(got.body).includes('crmrails test file')) problems.push(`${shown(got)}: did not send back the file A uploaded`)
        for (const [who, code] of [
          [B, owned ? 404 : 200],
          [anon, 401],
          ...(X ? [[X, 404]] : []),
        ]) {
          const r = await who('GET', one)
          if (r.status === 200 && code !== 200) problems.push(`${shown(r)}: sent manager A's file; expected ${code}${fileFix}`)
          else want(problems, r, code)
        }
      }

      // Delete a fresh row (the first one may now be linked from other entities' rows).
      if (!ent.ledger) {
        const spare = await A('POST', url, bodyFor(plural, fields).body)
        // A second row may be one more than a --max of crmrails add total allows: that 409 is the rule working.
        const refused = spare.status === 409 && boundMessages(plural).includes(spare.error)
        if (!refused && want(problems, spare, 200) && spare.body?.id) {
          // A file of the row must leave the disk with it.
          const stored = []
          for (const f of fileFields) {
            const up = await A('POST', `${url}/${spare.body.id}/${f.key}`, fileForm(f))
            if (want(problems, up, 200) && up.body?.path) stored.push(up.body.path)
          }
          want(problems, await A('DELETE', `${url}/${spare.body.id}`), 200)
          want(problems, await A('GET', `${url}/${spare.body.id}`), 404)
          const left = stored.filter((p) => existsSync(join(tmp, 'uploads', p)))
          if (left.length) problems.push(`DELETE /api${url}/${spare.body.id}: its file stayed in UPLOADS_DIR (${left.join(', ')}); ${file}: removeStored(...) after the row is deleted`)
        }
      }
      const bDid = owned ? 'B gets 404' : ent.ledger ? 'B reads' : 'B reads, B edits get 403'
      const bLink = linksToOwned.length ? `, B cannot link to A's ${linksToOwned.map((c) => c.ref).join(', ')}` : ''
      const lists = paged ? `lists (a page${searchedBy ? `, a search by ${searchedBy}` : ''})` : 'lists'
      const inherits = owned && ent.ownerFrom ? `; a row the admin links to A's ${columns[plural].find((c) => c.key === ent.ownerFrom)?.ref ?? ent.ownerFrom} is A's` : ''
      const xDid = X ? "; another organization's admin gets 404 and orgId in the body is ignored" : ''
      const filesDid = fileFields.length ? `; files (${fileFields.map((f) => f.key).join(', ')}): A uploads and downloads, ${owned ? 'B gets 404, ' : ''}signed-out 401, removed with the row` : ''
      const did = `${ent.ledger ? `A adds, ${lists}, reads (PATCH and DELETE refused)` : `A creates, ${lists}, reads, updates (empty PATCH 400), deletes`}; the admin reads${inherits}; ${bDid}${bLink}${xDid}; signed-out 401${filesDid}`
      report(plural, problems, did)
    }
    if (Object.keys(entities).length && existsSync(join(root, 'app', 'api', 'activity.ts'))) {
      const problems = []
      const r = await A('GET', '/activity')
      if (want(problems, r, 200) && rowsOf(r.body) && !rowsOf(r.body).length) problems.push(`${shown(r)}: empty after A's changes`)
      if (X) {
        const x = await X('GET', '/activity')
        if (want(problems, x, 200) && rowsOf(x.body)?.length) problems.push(`${shown(x)}: shows ${rowsOf(x.body).length} changes of another organization`)
      }
      report('activity', problems, `A's changes are in the log${X ? "; not in another organization's" : ''}`)
    }

    // ---- staff roles (crmrails add role) ----
    for (const [role, given] of Object.entries(config.roles ?? {})) {
      const problems = []
      const R = session(`the ${role}`)
      viewers.set(role, R)
      const email = `${role.toLowerCase()}@example.com`
      // Invited like everyone on the team: the role sets a password from the one-time link.
      const invited = await admin('POST', '/users/invites', { email, name: `Try ${role}`, role })
      const token = want(problems, invited, 200) ? String(invited.body?.link ?? '').split('/').pop() : ''
      if (token) want(problems, await R('POST', '/auth/accept-invite', { token, password: PASSWORD }), 200)
      want(problems, await R('POST', '/auth/login', { email, password: PASSWORD }), 200)
      const me = (await R('GET', '/auth/me')).body?.user
      if (!me?.id) {
        report(`role ${role}`, problems.length ? problems : [`the ${role} could not sign in`])
        continue
      }
      const closed = []
      const assigned = []
      const filed = []
      for (const [plural, ent] of Object.entries(entities)) {
        const g = given[plural]
        const url = `/${plural}`
        const row = rowsOfA.get(plural)
        const fix = ` (crmrails.json, as add role wrote it, gives the ${role} ${g ? `${g.can} on ${plural}, rows: ${g.rows}` : `nothing on ${plural}`}; app/api/${plural}.ts: .use('*', requireUser, allow('${plural}')))`
        if (!g) {
          const r = await R('GET', url)
          if (r.status === 200) problems.push(`${shown(r)}: answered 200; expected 403${fix}`)
          else want(problems, r, 403)
          closed.push(plural)
          continue
        }
        want(problems, await R('GET', url), 200)
        if (g.can === 'read' && !ent.ledger && row) {
          const made = bodyFor(plural, ent.fields ?? [])
          if (!made.missing) {
            const r = await R('POST', url, made.body)
            if (r.status === 200) problems.push(`${shown(r)}: added a row; expected 403${fix}`)
            else want(problems, r, 403)
          }
          const d = await R('DELETE', `${url}/${row.id}`)
          if (d.status === 200) problems.push(`${shown(d)}: deleted manager A's row; expected 403${fix}`)
          else want(problems, d, 403)
        }
        if (!columns[plural]?.some((c) => c.key === 'ownerId') || !row) continue
        // A file of a row goes to the role exactly when the row does.
        const roleFiles = ent.ledger ? [] : (ent.fields ?? []).filter((f) => f.type === 'file')
        const filesOf = async (id, code) => {
          for (const f of roleFiles) {
            if (!want(problems, await A('POST', `${url}/${id}/${f.key}`, fileFormOf(f)), 200)) continue
            const r = await R('GET', fileUrl(url, id, f))
            if (r.status === 200 && code !== 200) problems.push(`${shown(r)}: sent the file of a row the ${role} may not see; expected ${code}${fix}`)
            else want(problems, r, code)
          }
        }
        if (roleFiles.length) filed.push(plural)
        if (g.rows === 'all') {
          want(problems, await R('GET', `${url}/${row.id}`), 200)
          await filesOf(row.id, 200)
        } else if (g.rows === 'own') {
          const r = await R('GET', `${url}/${row.id}`)
          if (r.status === 200) problems.push(`${shown(r)}: answered manager A's row; the ${role} sees only its own${fix}`)
          else want(problems, r, 404)
          await filesOf(row.id, 404)
        } else {
          const mine = await A('POST', url, { ...bodyFor(plural, ent.fields ?? []).body, [g.rows]: me.id })
          const other = await A('POST', url, bodyFor(plural, ent.fields ?? []).body)
          if (!want(problems, mine, 200) || !want(problems, other, 200)) continue
          const list = await R('GET', `${url}?limit=500`)
          if (want(problems, list, 200)) {
            const ids = rowsOf(list.body)?.map((x) => x.id) ?? []
            if (!ids.includes(mine.body.id)) problems.push(`${shown(list)}: the row assigned to the ${role} is missing${fix}`)
            if (ids.includes(other.body.id)) problems.push(`${shown(list)}: lists a row not assigned to the ${role}${fix}`)
          }
          const seen = await R('GET', `${url}/${other.body.id}`)
          if (seen.status === 200) problems.push(`${shown(seen)}: answered a row not assigned to the ${role}${fix}`)
          else want(problems, seen, 404)
          await filesOf(mine.body.id, 200)
          await filesOf(other.body.id, 404)
          assigned.push(`${plural} by ${g.rows}`)
        }
      }
      const readOnly = Object.entries(given).filter(([, g]) => g.can === 'read').map(([t]) => t)
      const did = [`signs in`, ...(closed.length ? [`403 on ${closed.join(', ')}`] : []), ...(assigned.length ? [`sees only the rows assigned to it (${assigned.join(', ')})`] : []), ...(readOnly.length ? [`reads ${readOnly.join(', ')} but its writes there get 403`] : []), ...(filed.length ? [`downloads files of ${filed.join(', ')} only where it sees the row`] : [])]
      report(`role ${role}`, problems, did.join('; '))
    }

    // ---- accounts (crmrails add accounts) ----
    const accountSessions = []
    for (const [kind, acc] of Object.entries(config.accounts ?? {})) {
      const problems = []
      const name = `${kind} accounts`
      const recEnt = entities[acc.record]
      const rec1 = rowsOfA.get(acc.record)
      if (!rec1) {
        report(name, [], '', `it needs ${an(acc.record)} row, and ${acc.record} failed above`)
        continue
      }
      const second = await A('POST', `/${acc.record}`, bodyFor(acc.record, recEnt?.fields ?? []).body)
      if (!want(problems, second, 200)) {
        report(name, problems)
        continue
      }
      const rec2 = second.body
      const one = session(`${kind} 1`)
      const two = session(`${kind} 2`)
      for (const [who, rec, n] of [
        [one, rec1, 1],
        [two, rec2, 2],
      ]) {
        const sent = await A('POST', `/${kind}-access`, { [acc.recordKey]: rec.id, email: `${kind.toLowerCase()}-${n}@example.com`, name: `Try ${kind} ${n}` })
        if (!want(problems, sent, 200)) continue
        want(problems, await who('POST', `/${kind}-auth/join`, { token: String(sent.body?.link ?? '').split('/').pop(), password: PASSWORD }), 200)
      }
      if (problems.length) {
        report(name, problems)
        continue
      }
      const me = await one('GET', `/${kind}-auth/me`)
      if (want(problems, me, 200) && !me.body?.account) problems.push(`${shown(me)}: no account after joining by the invite link`)
      const recName = recEnt?.singular ?? singularOf(acc.record)
      const leakFix = (s) => ` (app/api/${kind}.ts: mine(c.get('account'), ${s.table}.${s.by}))`
      const filesSeen = []
      for (const s of acc.sees) {
        const url = `/${kind}/${s.table}`
        const fields = entities[s.table]?.fields ?? []
        let id = null
        if (s.create) {
          const made = bodyFor(s.table, fields)
          const r = await one('POST', url, { ...made.body, [s.by]: rec2.id })
          if (want(problems, r, 200)) id = r.body?.id ?? null
          else if (r.status === 400) problems.push(`the body try sent: ${JSON.stringify(made.body)}`)
          if (id) {
            const staff = await A('GET', `/${s.table}/${id}`)
            if (want(problems, staff, 200) && staff.body?.[s.by] !== rec1.id) problems.push(`${shown(r)} with ${s.by} of another ${recName} in the body: the row went to ${recName} ${staff.body?.[s.by]}; set ${s.by} from c.get('account') (app/api/${kind}.ts)`)
          }
        } else {
          const r = await A('POST', `/${s.table}`, { ...bodyFor(s.table, fields).body, [s.by]: rec1.id })
          if (want(problems, r, 200)) id = r.body?.id ?? null
        }
        if (id == null) continue
        const l1 = await one('GET', url)
        if (want(problems, l1, 200) && !rowsOf(l1.body)?.some((x) => x.id === id)) problems.push(`${shown(l1)}: the ${singularOf(s.table)} of their own ${recName} is missing`)
        const l2 = await two('GET', url)
        if (want(problems, l2, 200) && rowsOf(l2.body)?.some((x) => x.id === id)) problems.push(`${shown(l2)}: lists a row of another ${kind}${leakFix(s)}`)
        const g2 = await two('GET', `${url}/${id}`)
        if (g2.status === 200) problems.push(`${shown(g2)}: answered a row of another ${kind}; expected 404${leakFix(s)}`)
        else want(problems, g2, 404)
        // Files of the row: staff upload one; the account of the record downloads it, the other account gets 404.
        for (const f of entities[s.table]?.ledger ? [] : fields.filter((x) => x.type === 'file')) {
          if (!want(problems, await A('POST', `/${s.table}/${id}/${f.key}`, fileFormOf(f)), 200)) continue
          const mineFile = await one('GET', fileUrl(url, id, f))
          if (want(problems, mineFile, 200) && !String(mineFile.body).includes('crmrails test file')) problems.push(`${shown(mineFile)}: did not send the file of their own ${singularOf(s.table)}`)
          const theirs = await two('GET', fileUrl(url, id, f))
          if (theirs.status === 200) problems.push(`${shown(theirs)}: sent the file of another ${kind}'s row; expected 404${leakFix(s)}`)
          else want(problems, theirs, 404)
          filesSeen.push(`${s.table}.${f.key}`)
        }
        want(problems, await one('GET', `/${s.table}`), 401)
        want(problems, await A('GET', url), 401)
        want(problems, await anon('GET', url), 401)
      }
      for (const r of acc.reads ?? []) {
        const l = await one('GET', `/${kind}/${r}`)
        if (want(problems, l, 200) && rowsOfA.get(r) && !rowsOf(l.body)?.some((x) => x.id === rowsOfA.get(r).id)) problems.push(`${shown(l)}: the shared ${r} row of manager A is missing`)
      }
      want(problems, await one('GET', '/users/names'), 401)
      if (columns[acc.record]?.some((c) => c.key === 'ownerId')) {
        const r = await B('POST', `/${kind}-access`, { [acc.recordKey]: rec1.id, email: `${kind.toLowerCase()}-stolen@example.com`, name: 'Stolen' })
        if (r.status === 200) problems.push(`${shown(r)}: manager B invited someone to manager A's ${recName}; expected 404 (app/api/${kind}-access.ts: assertVisible)`)
        else want(problems, r, 404)
      }
      if (acc.signup) {
        const three = session(`${kind} 3`)
        want(problems, await three('POST', `/${kind}-auth/signup`, { name: `Try ${kind} 3`, email: `${kind.toLowerCase()}-3@example.com`, password: PASSWORD }), 200)
        const me3 = await three('GET', `/${kind}-auth/me`)
        if (want(problems, me3, 200) && !me3.body?.account) problems.push(`${shown(me3)}: no account after sign-up`)
      }
      accountSessions.push({ kind, who: two, url: `/${kind}/${acc.sees[0]?.table ?? acc.reads[0]}` })
      viewers.set(`account:${kind}`, two)
      want(problems, await one('POST', `/${kind}-auth/logout`), 200)
      const after = await one('GET', `/${kind}-auth/me`)
      if (after.body?.account) problems.push(`${shown(after)}: still signed in after logout`)
      const sees = acc.sees.map((s) => `${s.table}${s.create ? ' (adds them)' : ''}`).concat((acc.reads ?? []).map((r) => `${r} (shared, read)`))
      report(name, problems, `staff invite two to two ${acc.record}; each joins by its link and sees only its own ${sees.join(', ')}; neither opens staff routes nor staff theirs${acc.signup ? '; sign-up works' : ''}${filesSeen.length ? `; downloads files of its own rows only (${filesSeen.join(', ')})` : ''}; logout ends it`)
    }

    if (accountSessions.length > 1) {
      const problems = []
      for (const a of accountSessions) for (const b of accountSessions) if (a !== b) want(problems, await a.who('GET', b.url), 401)
      report('accounts apart', problems, `an account of one kind gets 401 on the routes of another (${accountSessions.map((a) => a.kind).join(', ')})`)
    }

    // ---- public forms ----
    for (const [path, form] of Object.entries(config.forms ?? {})) {
      const problems = []
      const ent = entities[form.entity]
      /** How many rows the admin sees: the total of a paged list, else the length. */
      const all = async (plural) => {
        const r = await admin('GET', `/${plural}`)
        return typeof r.body?.total === 'number' ? r.body.total : (rowsOf(r.body)?.length ?? 0)
      }
      const before = ent ? await all(form.entity) : 0
      const alsoBefore = form.also ? await all(form.also) : 0
      const { body = {} } = bodyFor(form.entity, (ent?.fields ?? []).filter((f) => form.fields.includes(f.key)))
      const visitorBody = Object.fromEntries(Object.entries(body).filter(([k]) => form.fields.includes(k)))
      // In an app with organizations the form's path ends with the organization's slug.
      const sent = await anon('POST', `/forms/${path}${org ? `/${org.slug}` : ''}`, visitorBody)
      if (want(problems, sent, 200) && sent.body?.ok !== true) problems.push(`${shown(sent)}: answered ${JSON.stringify(sent.body)}, expected { ok: true }`)
      if (sent.status === 400) problems.push(`the body try sent: ${JSON.stringify(visitorBody)}`)
      if (sent.status === 200 && ent) {
        const now = await all(form.entity)
        if (now !== before + 1) problems.push(`after the send the admin sees ${now - before} new ${form.entity}, expected 1`)
        if (form.also && (await all(form.also)) !== alsoBefore + 1) problems.push(`after the send the admin sees no new ${form.also}`)
      }
      if (X) {
        const r = await X('GET', `/${form.entity}`)
        if (rowsOf(r.body)?.length) problems.push(`${shown(r)}: the visitor's ${singularOf(form.entity)} went to another organization too`)
        want(problems, await anon('POST', `/forms/${path}/no-such-organization`, visitorBody), 404)
      }
      report(`form /#/${path}${org ? '/<slug>' : ''}`, problems, `a visitor sends it; a new ${singularOf(form.entity)}${form.also ? ` and ${singularOf(form.also)}` : ''} appear for the team${X ? ' of that organization only; an unknown slug gets 404' : ''}`)
    }

    // ---- bookings (crmrails add booking) ----
    for (const [plural, bk] of Object.entries(config.bookings ?? {})) {
      const problems = []
      const name = `booking /#/${bk.path}`
      const res = rowsOfA.get(bk.resource)
      const svc = bk.service ? rowsOfA.get(bk.service) : null
      if (!res || (bk.service && !svc)) {
        report(name, [], '', `it needs ${an(bk.resource)}${bk.service ? ` and ${an(bk.service)}` : ''} row, and that entity failed above`)
        continue
      }
      const rKey = `${entities[bk.resource]?.singular ?? singularOf(bk.resource)}Id`
      const sKey = bk.service ? `${entities[bk.service]?.singular ?? singularOf(bk.service)}Id` : null
      const ids = { [rKey]: res.id, ...(sKey ? { [sKey]: svc.id } : {}) }
      // Apps made before 0.3 mount the public routes under /api/book/<path>.
      const pub = bk.api ?? `/book/${bk.path}`
      const day = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10)
      const options = await anon('GET', `${pub}/options`)
      if (want(problems, options, 200) && !options.body?.[bk.resource]?.some?.((r) => r.id === res.id)) problems.push(`${shown(options)}: ${bk.resource} row ${res.id} is not offered`)
      want(problems, await A('PUT', `/${plural}/days-off/${res.id}`, { dates: [] }), 403)

      if (bk.multiDay) {
        // Whole days: two visitors race for the same three days; the free route carries ids only; staff cancel and the days are free again.
        const [from, to] = [day(2), day(4)]
        const freeUrl = `${pub}/free?from=${from}&to=${to}`
        const before = await anon('GET', freeUrl)
        if (!want(problems, before, 200) || !before.body?.free?.includes?.(res.id)) {
          if (before.status === 200) problems.push(`${shown(before)}: ${bk.resource} row ${res.id} is not free from ${from} to ${to}`)
          report(name, problems)
          continue
        }
        const visit = (who, phone) => ({ [rKey]: res.id, from, to, name: who, phone })
        const race = await Promise.all([anon('POST', pub, visit('Try Racer One', '+1 555 0101')), anon('POST', pub, visit('Try Racer Two', '+1 555 0102'))])
        const codes = race.map((r) => r.status).sort()
        if (codes.join() !== '200,409') problems.push(`two visitors POST ${pub} for ${from}…${to} at once: answered ${codes.join(' and ')}, expected 200 and 409 (app/api/_${plural}.ts: the check and the insert in one transaction)`)
        const after = await anon('GET', freeUrl)
        if (want(problems, after, 200)) {
          if (/Try Racer|555 010/.test(JSON.stringify(after.body))) problems.push(`${shown(after)}: shows a client's name or phone to visitors`)
          if (after.body?.free?.includes?.(res.id)) problems.push(`${shown(after)}: still offers the booked ${bk.resource} row ${res.id}`)
        }
        want(problems, await anon('GET', `/${plural}?from=${from}&to=${to}`), 401)
        const list = await A('GET', `/${plural}?from=${from}&to=${to}`)
        const booking = want(problems, list, 200) && list.body?.[plural]?.find?.((x) => x.from === from && x.status !== 'cancelled' && x.clientName?.startsWith('Try Racer'))
        if (list.status === 200 && !booking) problems.push(`${shown(list)}: the visitor's booking from ${from} is not in the list`)
        if (booking) {
          want(problems, await A('PATCH', `/${plural}/${booking.id}`, { status: 'cancelled' }), 200)
          const freed = await anon('GET', freeUrl)
          if (want(problems, freed, 200) && !freed.body?.free?.includes?.(res.id)) problems.push(`${shown(freed)}: the cancelled days are not free again`)
        }
        report(name, problems, 'two visitors race for the same days: 200 and 409; the free route carries no names or phones; staff see the booking and cancel it, the days are free again; a manager gets 403 on days off; signed-out 401')
        continue
      }

      const week = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }))
      want(problems, await admin('PUT', `/${plural}/hours/${res.id}`, { hours: week }), 200)
      want(problems, await A('PUT', `/${plural}/hours/${res.id}`, { hours: [] }), 403)
      const date = day(2)
      const slotsUrl = `${pub}/slots?${new URLSearchParams({ date, ...Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, String(v)])) })}`
      const before = await anon('GET', slotsUrl)
      const first = before.body?.slots?.[0]
      if (!want(problems, before, 200) || !first) {
        if (before.status === 200) problems.push(`${shown(before)}: no free time on ${date} although the ${singularOf(bk.resource)} works 09:00-18:00 every day${bk.capacity ? ` (seats: ${bk.capacity}; a row with 0 seats offers nothing)` : ''}`)
        report(name, problems)
        continue
      }
      // With seats, both visitors ask for every seat left: one gets them, the other 409.
      const seats = bk.capacity ? { seats: first.left } : {}
      const visit = (who, phone) => ({ ...ids, ...seats, startsAt: first.startsAt, name: who, phone })
      const race = await Promise.all([anon('POST', pub, visit('Try Racer One', '+1 555 0101')), anon('POST', pub, visit('Try Racer Two', '+1 555 0102'))])
      const codes = race.map((r) => r.status).sort()
      if (codes.join() !== '200,409') problems.push(`two visitors POST ${pub} for ${first.startsAt}${bk.capacity ? ` (${first.left} seats each)` : ''} at once: answered ${codes.join(' and ')}, expected 200 and 409 (app/api/_${plural}.ts: the overlap check and the insert in one transaction)`)
      const after = await anon('GET', slotsUrl)
      if (want(problems, after, 200)) {
        const text = JSON.stringify(after.body)
        if (/Try Racer|555 010/.test(text)) problems.push(`${shown(after)}: shows a client's name or phone to visitors`)
        if (after.body?.slots?.some((x) => x.startsAt === first.startsAt)) problems.push(`${shown(after)}: still offers the booked ${first.time}`)
      }
      // The winner's private link opens their booking; a made-up one gets 404.
      const link = race.find((r) => r.status === 200)?.body?.link
      const token = typeof link === 'string' ? link.split('/').pop() : null
      if (!token) problems.push(`POST ${pub} answered no private link for the client: ${JSON.stringify(race.map((r) => r.body))}`)
      else {
        const mine = await anon('GET', `${pub}/visit/${token}`)
        if (want(problems, mine, 200) && mine.body?.startsAt !== first.startsAt) problems.push(`${shown(mine)}: the link opens ${JSON.stringify(mine.body)}, not the booking at ${first.startsAt}`)
        want(problems, await anon('GET', `${pub}/visit/made-up-token`), 404)
      }
      want(problems, await anon('GET', `/${plural}?date=${date}`), 401)
      const dayRes = await A('GET', `/${plural}?date=${date}`)
      const booking = want(problems, dayRes, 200) && dayRes.body?.[plural]?.find?.((x) => x.startsAt === first.startsAt && x.status !== 'cancelled')
      if (dayRes.status === 200 && !booking) problems.push(`${shown(dayRes)}: the visitor's booking at ${first.time} is not in the day`)
      if (booking) {
        want(problems, await A('PATCH', `/${plural}/${booking.id}`, { status: 'cancelled' }), 200)
        const freed = await anon('GET', slotsUrl)
        if (want(problems, freed, 200) && !freed.body?.slots?.some((x) => x.startsAt === first.startsAt)) problems.push(`${shown(freed)}: the cancelled ${first.time} is not free again`)
      }
      report(name, problems, `the admin sets hours (a manager gets 403 on hours and days off); two visitors race for ${bk.capacity ? 'the last seats' : 'one slot'}: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401`)
    }

    // ---- classes (crmrails add classes) ----
    for (const [plural, cl] of Object.entries(config.classes ?? {})) {
      const problems = []
      const name = `classes ${plural}`
      const key = cl.key ?? `${singularOf(plural)}Id`
      const cap = cl.capacityKey ?? 'capacity'
      const tk = cl.teacherKey ?? null
      const pub = cl.api ?? (cl.path ? `/${cl.path}` : null)
      const did = []
      const at = (ms) => new Date(Date.now() + ms).toISOString()
      const day = (ms) => at(ms).slice(0, 10)
      // Teachers: manager A teaches the classes below and manager B one other (staff users, or rows of the teacher table linked to them).
      let teachA = null
      let teachB = null
      if (tk) {
        const bId = (await B('GET', '/auth/me')).body?.user?.id ?? null
        if (cl.teacher === 'users') [teachA, teachB] = [aId, bId]
        else if (cl.teacherUser) {
          for (const [who, id] of [
            ['A', aId],
            ['B', bId],
          ]) {
            const r = await admin('POST', `/${cl.teacher}`, { ...bodyFor(cl.teacher, entities[cl.teacher]?.fields ?? []).body, [cl.teacherUser]: id })
            if (want(problems, r, 200)) {
              if (who === 'A') teachA = r.body?.id ?? null
              else teachB = r.body?.id ?? null
            }
          }
        }
      }
      const newClass = async (title, startsAt, places, teacher) => {
        const r = await admin('POST', `/${plural}`, { title, startsAt, minutes: 60, [cap]: places, ...(tk ? { [tk]: teacher } : {}) })
        return want(problems, r, 200) ? r.body : null
      }
      const one = await newClass('Try class', at(2 * 86400_000), 2, teachA)
      if (!one) {
        report(name, problems)
        continue
      }
      const people = async () => (await admin('GET', `/${plural}/${one.id}`)).body?.people ?? []
      // Two people race for the last place: it goes to one of them; the other waits (with a waitlist) or gets 409.
      const take = (who, n) =>
        pub
          ? anon('POST', pub, { [key]: one.id, name: `Try Racer ${who}`, email: `try-racer-${n}@example.com`, phone: '+1 555 0101' })
          : A('POST', `/${plural}/${one.id}/enrollments`, { name: `Try Racer ${who}`, email: `try-racer-${n}@example.com` })
      want(problems, await take('Zero', 0), 200)
      const race = await Promise.all([take('One', 1), take('Two', 2)])
      const placed = race.map((r) => r.body?.status ?? (r.status === 200 ? 'enrolled' : null))
      const fair = cl.waitlist ? race.every((r) => r.status === 200) && placed.sort().join() === 'enrolled,waitlist' : race.map((r) => r.status).sort().join() === '200,409'
      if (!fair) problems.push(`two people take the last place of ${plural} ${one.id} at once: answered ${race.map((r) => `${r.status} ${JSON.stringify(r.body?.status ?? r.error ?? '')}`).join(' and ')}, expected ${cl.waitlist ? 'one enrolled and one on the waitlist' : '200 and 409'} (app/api/_${plural}.ts: enroll, one IMMEDIATE transaction)`)
      const enrolled = (await people()).filter((p) => p.status === 'enrolled')
      if (enrolled.length !== 2) problems.push(`GET /api/${plural}/${one.id} as the admin: ${enrolled.length} people enrolled in a class of 2 places`)
      did.push(`two people race for the last place: ${cl.waitlist ? 'one gets it, the other waits' : '200 and 409'}`)
      // The same person again: 409.
      const again = pub ? await anon('POST', pub, { [key]: one.id, name: 'Try Racer Zero', email: 'TRY-RACER-0@example.com' }) : await A('POST', `/${plural}/${one.id}/enrollments`, { name: 'Try Racer Zero', email: 'TRY-RACER-0@example.com' })
      want(problems, again, 409)
      if (pub) {
        const list = await anon('GET', `${pub}?from=${day(2 * 86400_000 - 86400_000)}`)
        if (want(problems, list, 200)) {
          const text = JSON.stringify(list.body)
          if (/Try Racer|try-racer|555 0101/.test(text)) problems.push(`${shown(list)}: shows a person's name, e-mail or phone to visitors`)
          const row = list.body?.[plural]?.find?.((r) => r.id === one.id)
          if (!row) problems.push(`${shown(list)}: class ${one.id} is not on the public schedule`)
          else if (row.left !== 0) problems.push(`${shown(list)}: ${row.left} places left in a full class`)
        }
        // The winner cancels by the private link: the one on the waitlist moves up, or the place is free again.
        const winner = race.find((r) => r.status === 200 && r.body?.status !== 'waitlist')
        const token = String(winner?.body?.link ?? '').split('/').pop()
        if (!token) problems.push(`POST /api${pub} answered no private link: ${JSON.stringify(race.map((r) => r.body))}`)
        else {
          want(problems, await anon('GET', `${pub}/spot/made-up-token`), 404)
          want(problems, await anon('POST', `${pub}/spot/${token}/cancel`), 200)
          const now = await people()
          if (cl.waitlist && now.some((p) => p.status === 'waitlist')) problems.push(`after a cancel the one on the waitlist did not move up (app/api/_${plural}.ts: cancelSpot)`)
          if (now.filter((p) => p.status === 'enrolled').length !== (cl.waitlist ? 2 : 1)) problems.push(`after a cancel by the link ${now.filter((p) => p.status === 'enrolled').length} people are enrolled`)
        }
        did.push(`the public schedule shows places left and no people; the cancel link works${cl.waitlist ? ' and the waitlist moves up' : ''}`)
      }
      // Attendance of the whole class, by its teacher, from an hour before the start.
      const soon = await newClass('Try class soon', at(10 * 60_000), 5, teachA)
      if (soon) {
        for (const n of [1, 2]) want(problems, await admin('POST', `/${plural}/${soon.id}/enrollments`, { name: `Try Pupil ${n}`, email: `try-pupil-${n}@example.com` }), 200)
        const roster = (await admin('GET', `/${plural}/${soon.id}`)).body?.people ?? []
        const marker = tk ? A : admin
        const marked = await marker('PUT', `/${plural}/${soon.id}/attendance`, { marks: roster.map((p, i) => ({ id: p.id, attendance: i ? 'absent' : 'present' })) })
        if (want(problems, marked, 200) && marked.body?.people?.filter?.((p) => p.attendance).length !== 2) problems.push(`${shown(marked)}: attendance of 2 people not saved`)
        did.push(`${tk ? 'the teacher marks' : 'staff mark'} attendance for the whole class`)
      }
      // A teacher sees only their own classes.
      if (tk && teachA !== null && teachB !== null) {
        const other = await newClass('Try class of teacher B', at(3 * 86400_000), 5, teachB)
        if (other) {
          const list = await A('GET', `/${plural}?from=${day(0)}&to=${day(5 * 86400_000)}`)
          if (want(problems, list, 200) && list.body?.[plural]?.some?.((r) => r.id === other.id)) problems.push(`${shown(list)}: teacher A sees the class of teacher B (app/api/_${plural}.ts: seenBy)`)
          want(problems, await A('GET', `/${plural}/${other.id}`), 404)
          want(problems, await A('PATCH', `/${plural}/${other.id}`, { title: 'Taken over' }), 404)
          did.push('a teacher sees only their own classes')
        }
      }
      // Accounts take places for their own record: account 1 takes one, account 2 neither sees nor cancels it.
      if (cl.accounts && config.accounts?.[cl.accounts]) {
        const kind = cl.accounts
        const base = `/${kind}-${plural}`
        const E = cl.enrollments
        const accs = []
        for (const n of [1, 2]) {
          const who = session(`${kind} ${n}`)
          const r = await who('POST', `/${kind}-auth/login`, { email: `${kind.toLowerCase()}-${n}@example.com`, password: PASSWORD })
          if (r.status === 200) accs.push(who)
        }
        if (accs.length === 2) {
          const roomy = await newClass('Try class for accounts', at(4 * 86400_000), 5, teachA)
          if (roomy) {
            const mine = await accs[0]('POST', `${base}/${E}`, { [key]: roomy.id, [cl.recordKey]: 999999 })
            if (want(problems, mine, 200)) {
              const theirs = await accs[1]('GET', `${base}/${E}`)
              if (want(problems, theirs, 200) && rowsOf(theirs.body)?.some((p) => p.id === mine.body?.id)) problems.push(`${shown(theirs)}: lists a place of another ${kind}`)
              want(problems, await accs[1]('POST', `${base}/${E}/${mine.body?.id}/cancel`), 404)
              want(problems, await accs[0]('POST', `${base}/${E}/${mine.body?.id}/cancel`), 200)
              want(problems, await A('GET', `${base}/${E}`), 401)
            }
            did.push(`${kind} accounts take places for their own record; another ${kind} neither sees nor cancels them`)
          }
        } else did.push(`${kind} accounts not tried (they did not sign in; see "${kind} accounts" above)`)
      }
      if (cl.series) {
        const s = await admin('POST', `/${plural}/series`, { title: 'Try weekly', weekday: 3, time: '18:00', minutes: 60, [cap]: 5, ...(tk ? { [tk]: teachA } : {}), from: day(0) })
        if (want(problems, s, 200) && !(s.body?.made > 0)) problems.push(`${shown(s)}: the series made no classes`)
        if (s.status === 200) want(problems, await admin('DELETE', `/${plural}/series/${s.body?.id}`), 200)
        did.push('a weekly series makes its classes and ends')
      }
      want(problems, await anon('GET', `/${plural}`), 401)
      report(name, problems, `${did.join('; ')}; signed-out 401`)
    }

    // ---- exports, reports and print forms (crmrails add report / add print) ----
    {
      const problems = []
      let files = 0
      for (const [plural] of Object.entries(entities).filter(([p]) => rowsOfA.has(p))) {
        for (const format of ['csv', 'xlsx']) {
          const res = await A('GET', `/${plural}/export?format=${format}`)
          files++
          if (!want(problems, res, 200)) continue
          if (format === 'csv' && !String(res.body).includes(String(rowsOfA.get(plural).id))) problems.push(`${shown(res)}: A's row ${rowsOfA.get(plural).id} is not in the file`)
          if (format === 'xlsx' && !String(res.body).startsWith('PK')) problems.push(`${shown(res)}: not an .xlsx file`)
        }
        want(problems, await anon('GET', `/${plural}/export`), 401)
      }
      if (files) report('exports', problems, `${files / 2} lists as CSV and Excel hold A's rows; signed-out 401`)
    }
    for (const [name, rep] of Object.entries(config.reports ?? {})) {
      const problems = []
      const url = `/reports/${name}`
      const totals = {}
      for (const [who, as] of [
        ['admin', admin],
        ['A', A],
        ['B', B],
      ]) {
        const res = await as('GET', url)
        if (want(problems, res, 200) && (!Array.isArray(res.body?.rows) || typeof res.body?.total !== 'number')) problems.push(`${shown(res)}: expected { rows, total }`)
        totals[who] = res.body?.total
      }
      // Counting owned rows: a manager never gets more than the admin, who sees every row.
      const countsOwned = rep.count && columns[rep.from]?.some((c) => c.key === 'ownerId')
      if (countsOwned && (totals.A > totals.admin || totals.B > totals.admin)) problems.push(`GET /api${url}: a manager counts more rows (${totals.A}, ${totals.B}) than the admin (${totals.admin})`)
      want(problems, await A('GET', `${url}?from=2000-01-01&to=2000-12-31`), 200)
      want(problems, await A('GET', `${url}?from=not-a-day`), 400)
      want(problems, await anon('GET', url), 401)
      report(`report ${name}`, problems, `the admin, A and B get { rows, total }${countsOwned ? ' (a manager never counts more than the admin)' : ''}; a period answers, a bad day 400; signed-out 401`)
    }
    for (const [key, pr] of Object.entries(config.prints ?? {})) {
      const problems = []
      const row = rowsOfA.get(pr.table)
      if (!row) {
        report(`print ${key}`, [], '', `there is no row of ${pr.table} from above`)
        continue
      }
      const url = `/print/${pr.table}/${pr.template}/${row.id}`
      const page = await A('GET', url)
      if (want(problems, page, 200) && !/<html[\s\S]*@media print/.test(String(page.body))) problems.push(`${shown(page)}: not an HTML page with print styles`)
      const owned = columns[pr.table]?.some((c) => c.key === 'ownerId')
      want(problems, await B('GET', url), owned ? 404 : 200)
      if (X) want(problems, await X('GET', url), 404)
      want(problems, await anon('GET', url), 401)
      report(`print ${key}`, problems, `A's row prints as HTML for paper${owned ? '; B gets 404' : ''}${X ? "; another organization's admin 404" : ''}; signed-out 401`)
    }

    // ---- saved views and public catalogs (crmrails add view / add catalog) ----
    for (const [plural, ent] of Object.entries(entities)) {
      for (const name of Object.keys(ent.views ?? {})) {
        const problems = []
        const url = `/${plural}/views/${name}`
        const got = {}
        for (const [who, as] of [
          ['admin', admin],
          ['A', A],
          ['B', B],
        ]) {
          const res = await as('GET', url)
          if (want(problems, res, 200) && (!Array.isArray(res.body?.rows) || typeof res.body?.total !== 'number')) problems.push(`${shown(res)}: expected { rows, total }`)
          got[who] = res.body
        }
        const owned = columns[plural]?.some((c) => c.key === 'ownerId')
        const mine = rowsOfA.get(plural)
        if (owned && mine && got.B?.rows?.some((r) => r.id === mine.id)) problems.push(`GET /api${url}: manager B got A's row ${mine.id}`)
        want(problems, await anon('GET', url), 401)
        report(`view ${plural}/${name}`, problems, `the admin, A and B get { rows, total }${owned ? "; B never gets A's rows" : ''}; signed-out 401`)
      }
    }
    for (const [plural, cat] of Object.entries(config.catalogs ?? {})) {
      const problems = []
      const res = await anon('GET', `/catalog/${plural}?limit=100`)
      if (want(problems, res, 200)) {
        const extra = [...new Set((res.body?.rows ?? []).flatMap((r) => Object.keys(r)).filter((k) => k !== 'id' && !cat.fields.includes(k)))]
        if (extra.length) problems.push(`${shown(res)}: a visitor gets ${extra.join(', ')}, which add catalog did not list`)
        const first = res.body?.rows?.[0]
        if (first) want(problems, await anon('GET', `/catalog/${plural}/${first.id}`), 200)
      }
      report(`catalog /#/${cat.path}`, problems, `a visitor reads the list and a record: id and ${cat.fields.join(', ')} only`)
    }

    // ---- pages ----
    {
      const problems = []
      const pagesText = existsSync(join(root, 'app', 'ui', 'pages.ts')) ? readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8') : ''
      const count = [...pagesText.matchAll(/\bpath:\s*['"`]/g)].length
      const build = spawnSync('bun', ['build', 'app/ui/index.html', '--outdir', join(tmp, 'ui')], { cwd: root, encoding: 'utf8', timeout: 60_000 })
      if (build.status !== 0) {
        const out = ((build.stderr ?? '') + (build.stdout ?? '')).split('\n').filter((l) => l.trim())
        problems.push(`the browser bundle does not build: ${out.filter((l) => /error|at /.test(l)).slice(0, 3).join(' | ') || out.slice(-3).join(' | ')}`)
      }
      let assets = 0
      try {
        const res = await fetch(`${base}/`, { signal: AbortSignal.timeout(30_000) })
        const html = await res.text()
        if (res.status !== 200 || !html.includes('id="root"')) problems.push(`GET / answered ${res.status}, expected the app page`)
        for (const m of html.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
          const a = await fetch(base + m[1], { signal: AbortSignal.timeout(30_000) })
          await a.arrayBuffer()
          assets++
          if (a.status !== 200) problems.push(`GET ${m[1]} answered ${a.status}`)
        }
      } catch (e) {
        problems.push(`GET / got no answer (${e.message})`)
      }
      report('pages', problems, `the bundle of ${count} pages builds; / and its ${assets} assets answer 200`)
    }

    // ---- try --visual: every page in a headless browser, as each person who can open it ----
    if (visual) {
      const i18n = existsSync(join(root, 'app', 'i18n.ts')) ? readFileSync(join(root, 'app', 'i18n.ts'), 'utf8') : ''
      const lang = i18n.match(/^export const LANG = '(\w+)'/m)?.[1] ?? config.lang ?? 'en'
      const locale = i18n.match(/^export const LOCALE = '([\w-]+)'/m)?.[1] ?? lang
      // Accounts: the first account of each kind signs in again (try signed it out) and opens its own rows.
      const ids = { staff: Object.fromEntries([...rowsOfA].map(([table, row]) => [table, row.id])) }
      for (const [kind, acc] of Object.entries(config.accounts ?? {})) {
        const who = session(`${kind} 1`)
        if ((await who('POST', `/${kind}-auth/login`, { email: `${kind.toLowerCase()}-1@example.com`, password: PASSWORD })).status !== 200) continue
        viewers.set(`account:${kind}`, who)
        ids[`account:${kind}`] = {}
        for (const s of acc.sees ?? []) {
          const first = rowsOf((await who('GET', `/${kind}/${s.table}`)).body)?.[0]
          if (first) ids[`account:${kind}`][s.table] = first.id
        }
      }
      const cookies = new Map([...viewers].filter(([, who]) => who.cookie()).map(([viewer, who]) => [viewer, who.cookie()]))
      cookies.set('visitor', '')
      let v
      try {
        v = await runVisual({ root, base, people: cookies, roles: config.roles ?? {}, ids, pages, lang, locale })
      } catch (e) {
        v = { problems: [`the browser run stopped: ${e.message}`], findings: [] }
      }
      if (v.skipped && !v.findings) report('visual', [], '', `${v.skipped}; try passes without it`)
      else {
        report('visual', v.problems, v.did)
        for (const s of v.skipped ?? []) lines.push(`    not shot: ${s}`)
        const shown = v.findings.slice(0, 40)
        lines.push(...shown.map((f) => JSON.stringify(f)))
        if (v.findings.length > shown.length) lines.push(`    ${v.findings.length - shown.length} more findings in ${v.dir}/index.json`)
        if (v.dir) lines.push(`    look at the screenshots in ${v.dir}/ (each finding names its file); errors fail try, warnings do not`)
      }
    }

    // ---- the Dockerfile builds (crmrails ship fly and other Docker hosts) ----
    const docker = dockerBuild(root)
    report('docker', docker.problems ?? [], docker.did, docker.skipped)
    return finish()
  } finally {
    stop()
    rmSync(tmp, { recursive: true, force: true })
  }

  function finish() {
    if (errors500 || failed) {
      // The app's own lines of each stack, paths relative to the app.
      const errs = [...new Set(log.filter((l) => /error|Error|^\s*at /.test(l) && !l.includes('node_modules') && !l.includes('(bun:')).map((l) => l.split(root + '/').join('').trim()))]
      if (errs.length) lines.push('server log:', ...errs.slice(0, 8).map((l) => `    ${l.slice(0, 200)}`))
      if (up && log.some((l) => /no such table|no such column|has no column named|column "[^"]*" (of relation "[^"]*" )?does not exist|relation "[^"]*" does not exist/.test(l))) lines.push('a table or column is missing from the database: run bunx crmrails db, then try again')
    }
    lines.push(failed ? `${failed} failed` : 'all passed')
    console.log(lines.join('\n'))
    return failed ? 1 : 0
  }
}
