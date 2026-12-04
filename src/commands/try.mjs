// crmrails try: run the app for real and use it the way people will, then stop it.
// Starts `bun server.ts` on a free port with a temporary database (data.db is never touched), signs up an admin,
// adds managers A and B, and for every entity made by `crmrails add entity`: A creates, lists (a page of one, a search),
// reads, updates and deletes a row, and an empty PATCH answers 400; the admin reads it, and a row the admin links to
// A's record (--parent or a required link) is A's; B is refused it (404 on owned rows, 403 on edits of shared ones)
// and cannot link to it; a signed-out visitor gets 401. Every public form made by `crmrails add form` is sent once as a visitor; every
// booking made by `crmrails add booking` gets hours, a race of two visitors for one slot, and a cancel.
// In an app with organizations (crmrails.json "tenants") the admin signs up a first organization and the admin of
// a second one sees, edits and links to none of its rows; forms are sent to the first organization's slug.
// The browser bundle is built and the page and its assets must answer 200. Prints one line per area, then
// "all passed" or "N failed"; exit code 1 on a failure.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { hasBun } from '../lib/run.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { sample, singularOf } from './entity.mjs'

const PASSWORD = 'try-password-1'
const SKIP_KEYS = new Set(['id', 'ownerId', 'createdBy', 'orgId', 'createdAt', 'updatedAt', 'externalSource', 'externalId'])

/** A TCP port nobody listens on. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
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

export async function tryApp({ root = findRoot() } = {}) {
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
    env: { ...process.env, PORT: String(port), DATABASE_PATH: join(tmp, 'try.db'), UPLOADS_DIR: join(tmp, 'uploads'), NODE_ENV: 'test', MAIL_PROVIDER: '' },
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

  const lines = [`crmrails try: the app on port ${port} with a temporary database; an admin, managers A and B, a signed-out visitor${tenants ? ", the admin of another organization" : ''}`]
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
      return async (method, path, json) => {
        let res
        try {
          res = await fetch(`${base}/api${path}`, {
            method,
            headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
            body: json === undefined ? undefined : JSON.stringify(json),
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
    }
    const admin = session('the admin')
    const A = session('manager A')
    const B = session('manager B')
    const anon = session('a signed-out visitor')
    // Organizations: X is the admin of a second organization.
    const X = tenants ? session("another organization's admin") : null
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
      want(team, await admin('POST', '/users', { email: `manager-${n}@example.com`, password: PASSWORD, name: `Manager ${n.toUpperCase()}`, role: 'manager' }), 200)
      want(team, await who('POST', '/auth/login', { email: `manager-${n}@example.com`, password: PASSWORD }), 200)
    }
    want(team, await A('GET', '/users'), 403)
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
    report('team', team, tenants ? "sign-up makes an organization and its admin; the admin adds managers; only the admin manages the team; another organization's admin sees none of them" : 'the first account is admin; the admin adds managers; only the admin manages the team')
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
        if (col.primary || SKIP_KEYS.has(col.key) || col.ref === 'users') continue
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
        report(plural, [], '', entities[made.missing] ? `it needs a ${made.missing} row and ${made.missing} failed above` : `it needs a ${made.missing} row, and try makes rows only of tables added by crmrails add entity`)
        continue
      }
      const url = `/${plural}`
      const file = `app/api/${plural}.ts`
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
        want(problems, await A('PATCH', `${url}/${id}`, {}), 404, 405)
        want(problems, await A('DELETE', `${url}/${id}`), 404, 405)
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

      // Delete a fresh row (the first one may now be linked from other entities' rows).
      if (!ent.ledger) {
        const spare = await A('POST', url, bodyFor(plural, fields).body)
        // A second row may be one more than a --max of crmrails add total allows: that 409 is the rule working.
        const refused = spare.status === 409 && boundMessages(plural).includes(spare.error)
        if (!refused && want(problems, spare, 200) && spare.body?.id) {
          want(problems, await A('DELETE', `${url}/${spare.body.id}`), 200)
          want(problems, await A('GET', `${url}/${spare.body.id}`), 404)
        }
      }
      const bDid = owned ? 'B gets 404' : ent.ledger ? 'B reads' : 'B reads, B edits get 403'
      const bLink = linksToOwned.length ? `, B cannot link to A's ${linksToOwned.map((c) => c.ref).join(', ')}` : ''
      const lists = paged ? `lists (a page${searchedBy ? `, a search by ${searchedBy}` : ''})` : 'lists'
      const inherits = owned && ent.ownerFrom ? `; a row the admin links to A's ${columns[plural].find((c) => c.key === ent.ownerFrom)?.ref ?? ent.ownerFrom} is A's` : ''
      const xDid = X ? "; another organization's admin gets 404 and orgId in the body is ignored" : ''
      const did = `${ent.ledger ? `A adds, ${lists}, reads (PATCH and DELETE refused)` : `A creates, ${lists}, reads, updates (empty PATCH 400), deletes`}; the admin reads${inherits}; ${bDid}${bLink}${xDid}; signed-out 401`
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
        report(name, [], '', `it needs a ${bk.resource}${bk.service ? ` and a ${bk.service}` : ''} row, and that entity failed above`)
        continue
      }
      const rKey = `${entities[bk.resource]?.singular ?? singularOf(bk.resource)}Id`
      const sKey = bk.service ? `${entities[bk.service]?.singular ?? singularOf(bk.service)}Id` : null
      const ids = { [rKey]: res.id, ...(sKey ? { [sKey]: svc.id } : {}) }
      const pub = `/book/${bk.path}`
      const week = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens: '09:00', closes: '18:00' }))
      want(problems, await admin('PUT', `/${plural}/hours/${res.id}`, { hours: week }), 200)
      want(problems, await A('PUT', `/${plural}/hours/${res.id}`, { hours: [] }), 403)
      const date = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10)
      const options = await anon('GET', `${pub}/options`)
      if (want(problems, options, 200) && !options.body?.[bk.resource]?.some?.((r) => r.id === res.id)) problems.push(`${shown(options)}: ${bk.resource} row ${res.id} is not offered`)
      const slotsUrl = `${pub}/slots?${new URLSearchParams({ date, ...Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, String(v)])) })}`
      const before = await anon('GET', slotsUrl)
      const first = before.body?.slots?.[0]
      if (!want(problems, before, 200) || !first) {
        if (before.status === 200) problems.push(`${shown(before)}: no free time on ${date} although the ${singularOf(bk.resource)} works 09:00-18:00 every day`)
        report(name, problems)
        continue
      }
      const visit = (who, phone) => ({ ...ids, startsAt: first.startsAt, name: who, phone })
      const race = await Promise.all([anon('POST', pub, visit('Try Racer One', '+1 555 0101')), anon('POST', pub, visit('Try Racer Two', '+1 555 0102'))])
      const codes = race.map((r) => r.status).sort()
      if (codes.join() !== '200,409') problems.push(`two visitors POST ${pub} for ${first.startsAt} at once: answered ${codes.join(' and ')}, expected 200 and 409 (app/api/_${plural}.ts: the overlap check and the insert in one transaction)`)
      const after = await anon('GET', slotsUrl)
      if (want(problems, after, 200)) {
        const text = JSON.stringify(after.body)
        if (/Try Racer|555 010/.test(text)) problems.push(`${shown(after)}: shows a client's name or phone to visitors`)
        if (after.body?.slots?.some((x) => x.startsAt === first.startsAt)) problems.push(`${shown(after)}: still offers the booked ${first.time}`)
      }
      want(problems, await anon('GET', `/${plural}?date=${date}`), 401)
      const day = await A('GET', `/${plural}?date=${date}`)
      const booking = want(problems, day, 200) && day.body?.[plural]?.find?.((x) => x.startsAt === first.startsAt && x.status !== 'cancelled')
      if (day.status === 200 && !booking) problems.push(`${shown(day)}: the visitor's booking at ${first.time} is not in the day`)
      if (booking) {
        want(problems, await A('PATCH', `/${plural}/${booking.id}`, { status: 'cancelled' }), 200)
        const freed = await anon('GET', slotsUrl)
        if (want(problems, freed, 200) && !freed.body?.slots?.some((x) => x.startsAt === first.startsAt)) problems.push(`${shown(freed)}: the cancelled ${first.time} is not free again`)
      }
      report(name, problems, 'the admin sets hours (a manager gets 403); two visitors race for one slot: 200 and 409; free times carry no names or phones; staff see the booking and cancel it, the time is free again; signed-out 401')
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
      if (up && log.some((l) => /no such table|no such column|has no column named/.test(l))) lines.push('a table or column is missing from the database: run bunx crmrails db, then try again')
    }
    lines.push(failed ? `${failed} failed` : 'all passed')
    console.log(lines.join('\n'))
    return failed ? 1 : 0
  }
}
