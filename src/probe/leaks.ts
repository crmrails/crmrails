// Probes of check 2.1 (crmrails 0.8.1): what the rights matrix of probe.ts does not see, because the leak is not a column
// in an answer but an effect. Run by probe.ts at the end, with its planted rows, sessions and rights kit.
//   own rows   — each role (and manager B) owns rows of every table it may read; its own lists and records must show them;
//   reassign   — a write that gives a row another owner (ownerId, or the column the role's rows are, assigneeId) needs reassign,
//                also a move under another person's parent row (the owner follows the link); a parent it may not see is refused;
//   side writes — a write on a row of one's own changes no row of someone else (a price that recomputes other people's deals);
//   existence  — a unique value or a delete answers the same whether another person's invisible row has it or nobody does;
//   search     — a search or filter given the text of rows one may not see finds nothing more than for random text;
//   hidden     — an answer does not move when a column app/rights.ts hides from the reader changes (sums, counts, print
//                pages), and a change log never names such a column;
//   tokens     — a token a role reads (a quote's public link) does not let it do through a public route what it may not do;
//   imports    — an import route changes no row its caller may not change, nor an owner without reassign;
//   invites    — an invite to the e-mail of an existing outside account changes nothing on that account.
import { markersIn, type Actor, type Rights } from './rights'

type Issue = { check: string; file?: string; line?: number; message: string; fix?: string }
type Router = { routes: { method: string; path: string }[]; request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> | Response }
type File = { file: string; text: string; kind: string; account?: string; routers: Router[] }
type RouteOf = { router: Router; method: string; path: string; shown: string }
type Row = Record<string, unknown>
type Person = { id: number; cookie: string }

export type LeakCtx = {
  db: any
  orm: any
  schema: any
  core: any
  tables: [string, any][]
  files: File[]
  routesOf: (f: File) => RouteOf[]
  call: (router: Router, method: string, path: string, cookie?: string, json?: unknown) => Promise<{ status: number; text: string }>
  lineOfRoute: (text: string, method: string, path: string) => number
  fill: (path: string, value: string) => string
  errors: Issue[]
  kit: { denied: (a: Actor, exp: string, id: unknown, field: string) => Promise<string | null>; forbidden: (text: string, a: Actor) => Promise<{ exp: string; field: string; why: string } | null>; given: (a: Actor, exp: string) => string; may: (a: Actor, exp: string, action: string) => boolean; rightOf: (a: Actor, exp: string) => { rows: string; can: readonly string[]; hide?: readonly string[]; shows?: readonly string[] } | undefined }
  RIGHTS: Record<string, Rights>
  ROW_RULES: Record<string, unknown>
  GLOBAL_UNIQUE: string[]
  config: { entities?: Record<string, { fields?: { key: string; unique?: boolean; global?: boolean }[]; singular?: string }>; accounts?: Record<string, { record: string; recordKey: string }>; payments?: Record<string, unknown> }
  A: Person
  B: Person
  manager: (n: string, opts?: { role?: string }) => Promise<Person>
  actors: { actor: Actor; cookie: string }[]
  seed: (table: any, overrides?: Row, opts?: { canary?: boolean }) => Promise<Row>
  seeded: Map<any, Row>
  canaryRows: Row[]
  tagOfRow: Map<Row, number>
  governed: Set<string>
  expOf: (t: any) => string | undefined
  linksOf: (t: any) => { key: string; parent: any; required: boolean }[]
  tableOfFile: (f: File) => string | undefined
  skipTable: (t: any) => boolean
  users: any
  sessions: any
  accounts: { kind: string; cookieA: string; accountA: Row; recordTable: any; record: string; recordKey: string; recordA: Row; rows: [any, Row][] }[]
  queryNamesOf: (text: string) => string[]
  outbox: () => Promise<Row[]>
  stats: Record<string, unknown>
}

export async function leakProbes(x: LeakCtx) {
  const { db, orm, schema, core, files, routesOf, call, lineOfRoute, fill, errors, kit, A, users } = x
  const staff = files.filter((f) => f.kind === 'staff')
  const cols = (t: any) => orm.getTableColumns(t) as Record<string, any>
  const flagged = (f: File, method: string, shown: string) => errors.some((e) => e.file === f.file && e.message.includes(`${method} ${shown} `))
  const routeIn = (f: File, method: string, path: string) => routesOf(f).find((r) => r.method === method && r.path === path)
  /** The code of one route: from its line to the next route of the file. */
  const handlerOf = (f: File, method: string, path: string) => {
    const lines = f.text.split('\n')
    const start = lineOfRoute(f.text, method, path) - 1
    let end = start + 1
    while (end < lines.length && !/^\s*\.(get|post|patch|put|delete|use|route)\(/.test(lines[end])) end++
    return lines.slice(start, end).join('\n')
  }
  /** The router file of a table: allow('<table>') on it, with GET /:id. */
  const routerOf = (exp: string) => staff.find((f) => x.tableOfFile(f) === exp && !!routeIn(f, 'GET', '/:id'))
  const owned = x.tables.filter(([exp, t]) => !x.skipTable(t) && x.governed.has(exp) && 'ownerId' in cols(t) && 'id' in cols(t))
  const other = await x.manager('probe-other')
  const label = (a: Actor) => a.label
  const roleOf = (a: Actor) => a.role ?? 'account'
  const fresh = () => `probe-${crypto.randomUUID().slice(0, 12)}`
  /** How many calls each probe made (stats.leaks): a probe that ran on nothing shows as 0. */
  const ran: Record<string, number> = { own: 0, reassign: 0, side: 0, existence: 0, search: 0, hidden: 0, tokens: 0, imports: 0, invites: 0 }
  x.stats.leaks = ran

  /** A body to create a row like `row`: its own values, text that names no planted row, no id, owner or timestamps. */
  const bodyFrom = (t: any, row: Row) => {
    const out: Row = {}
    for (const [k, c] of Object.entries(cols(t))) {
      if (['id', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId'].includes(k) || c.primary) continue
      const v = row[k]
      if (v === null || v === undefined || (typeof v === 'object' && !(v instanceof Date))) continue
      out[k] = v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? Number(v) : c.dataType === 'string' && !c.enumValues?.length ? fresh() : v
    }
    return out
  }
  /** Every row of the owned tables, as text by table and id: what a write may not change behind the caller's back. */
  const everything = async () => {
    const out = new Map<string, Map<unknown, string>>()
    for (const [exp, t] of owned) out.set(exp, new Map((await db.select().from(t)).map((r: Row) => [r.id, JSON.stringify(r)])))
    return out
  }
  /** Rows of `before` a call changed or removed (and rows it added): put back as they were; returns what changed. */
  const putBack = async (before: Map<string, Map<unknown, string>>) => {
    const changed: { exp: string; id: unknown; did: 'update' | 'delete' | 'create'; was: Row; now: Row | null }[] = []
    const now = await everything()
    for (const [exp, rows] of before) {
      const t = schema[exp]
      const after = now.get(exp)!
      for (const [id, text] of rows) {
        const cur = after.get(id)
        if (cur === text) continue
        const was = JSON.parse(text, (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v) ? new Date(v) : v))
        changed.push({ exp, id, did: cur ? 'update' : 'delete', was, now: cur ? JSON.parse(cur) : null })
        try {
          if (cur) await db.update(t).set(was).where(orm.eq(t.id, id))
          else await db.insert(t).values(was)
        } catch {}
      }
      for (const [id, text] of after) {
        if (rows.has(id)) continue
        changed.push({ exp, id, did: 'create', was: {}, now: JSON.parse(text) })
        await db.delete(t).where(orm.eq(t.id, id)).catch(() => {})
      }
    }
    return changed
  }
  const idsIn = (text: string) => {
    const ids = new Set<unknown>()
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') {
        if ('id' in v) ids.add((v as Row).id)
        Object.values(v).forEach(walk)
      }
    }
    try {
      walk(JSON.parse(text))
    } catch {}
    return ids
  }

  // ---- own rows: each actor owns (or is assigned) a row of every table it may read, linked to rows of its own ----
  const ownRows = new Map<string, Map<string, Row>>()
  for (const { actor } of x.actors) {
    const mine = new Map<string, Row>()
    const plant = async (exp: string, depth = 0): Promise<Row | null> => {
      if (mine.has(exp)) return mine.get(exp)!
      const t = schema[exp]
      const r = kit.rightOf(actor, exp)
      if (depth > 4 || !t || !r || r.rows === 'none' || !r.can.includes('read') || !('ownerId' in cols(t))) return null
      const c = cols(t)
      const over: Row = { id: undefined, ownerId: actor.id }
      if ('createdBy' in c) over.createdBy = actor.id
      if (!['own', 'all'].includes(r.rows) && r.rows in c) {
        over[r.rows] = actor.id
        over.ownerId = other.id
      }
      // A charge (crmrails add payments) is reached through the row it is for: it is the actor's with a payable row of its own.
      if ('paidTable' in c && 'paidId' in c) {
        for (const p of Object.keys(x.config.payments ?? {})) {
          const paid = await plant(p, depth + 1)
          if (!paid) continue
          over.paidTable = p
          over.paidId = paid.id
          break
        }
        if (over.paidTable === undefined) return null
      }
      for (const l of x.linksOf(t)) {
        if (l.key in over) continue
        if (l.parent === users) over[l.key] = actor.id
        else if (l.parent === t) over[l.key] = null
        else if ('ownerId' in cols(l.parent) && x.governed.has(x.expOf(l.parent) ?? '')) {
          if (!l.required) over[l.key] = null
          else {
            const p = await plant(x.expOf(l.parent)!, depth + 1)
            if (!p) return null
            over[l.key] = p.id
          }
        }
      }
      try {
        const row = await x.seed(t, over, { canary: false })
        if (await kit.denied(actor, exp, row.id, 'id')) return null
        mine.set(exp, row)
        return row
      } catch {
        return null
      }
    }
    for (const [exp] of owned) await plant(exp)
    ownRows.set(actor.label, mine)
  }

  // Rows of shared tables (no owner; createdBy) each actor added: a product it may change.
  const sharedMine = new Map<string, Map<string, Row>>()
  for (const { actor } of x.actors) {
    const made = new Map<string, Row>()
    for (const [exp, t] of x.tables) {
      if (x.skipTable(t) || 'ownerId' in cols(t) || !('createdBy' in cols(t)) || !('id' in cols(t))) continue
      if (x.governed.has(exp) && !kit.may(actor, exp, 'update')) continue
      const row = await x.seed(t, { id: undefined, createdBy: actor.id }, { canary: false }).catch(() => null)
      if (row) made.set(exp, row)
    }
    sharedMine.set(actor.label, made)
  }

  // ---- should see: a role's own rows come back on its own lists and records ----
  for (const { actor, cookie } of x.actors) {
    for (const [exp, row] of ownRows.get(actor.label)!) {
      const f = routerOf(exp)
      const list = f && routeIn(f, 'GET', '/')
      const one = f && routeIn(f, 'GET', '/:id')
      if (!f || !list || !one || flagged(f, 'GET', one.shown) || flagged(f, 'GET', list.shown)) continue
      ran.own++
      const got = await call(one.router, 'GET', fill(one.path, String(row.id)), cookie)
      const all = await call(list.router, 'GET', fill(list.path, 'x'), cookie)
      const missing = got.status !== 200 ? one : !idsIn(all.text).has(row.id) && all.status === 200 ? list : null
      if (!missing) continue
      const r = kit.rightOf(actor, exp)!
      errors.push({
        check: 'rights',
        file: f.file,
        line: lineOfRoute(f.text, 'GET', missing.path),
        message: `GET ${missing.shown} does not show ${label(actor)} its own row of ${exp} (${r.rows === 'own' || r.rows === 'all' ? 'ownerId' : r.rows} is that person); app/rights.ts gives it ${kit.given(actor, exp)}`,
        fix: `filter with visibleTo(c.get('user'), ${exp}.ownerId) from ./_owned (it reads app/rights.ts) rather than a condition of your own; if the ${roleOf(actor)} must not see these rows, change app/rights.ts (ask the user)`,
      })
    }
  }

  // ---- reassign: a write that gives a row to someone else needs the reassign right ----
  const handColumns = (actor: Actor, exp: string) => {
    const r = kit.rightOf(actor, exp)
    const c = cols(schema[exp])
    return [...new Set(['ownerId', ...(r && !['own', 'all', 'none'].includes(r.rows) && r.rows in c ? [r.rows] : [])])]
  }
  const reassignFix = (actor: Actor, exp: string, col: string) =>
    `answer 403 unless can(user, '${exp}', 'reassign') when the body sets ${col} to anyone but the row's own (handsOver(user, '${exp}', data, before) from ./_rights); if the ${roleOf(actor)} should hand ${exp} to other people, add 'reassign' to its line in app/rights.ts (ask the user)`
  for (const { actor, cookie } of x.actors) {
    const mine = ownRows.get(actor.label)!
    for (const [exp, row] of mine) {
      if (kit.may(actor, exp, 'reassign')) continue
      const t = schema[exp]
      const f = routerOf(exp)
      for (const col of handColumns(actor, exp)) {
        // PATCH of the role's own row with the column set to another person.
        const patch = f && kit.may(actor, exp, 'update') ? (routeIn(f, 'PATCH', '/:id') ?? routeIn(f, 'PUT', '/:id')) : undefined
        if (patch && f && !flagged(f, patch.method, patch.shown)) {
          const was = (await db.select().from(t).where(orm.eq(t.id, row.id)))[0]
          const to = was?.[col] === other.id ? A.id : other.id
          ran.reassign++
          await call(patch.router, patch.method, fill(patch.path, String(row.id)), cookie, { [col]: to })
          const now = (await db.select().from(t).where(orm.eq(t.id, row.id)))[0]
          if (was) await db.update(t).set(was).where(orm.eq(t.id, row.id)).catch(() => {})
          if (now && was && now[col] === to && was[col] !== to) {
            errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, patch.method, patch.path), message: `${patch.method} ${patch.shown} let ${label(actor)} hand its own row of ${exp} to another person (${col}) without reassign; app/rights.ts gives it ${kit.given(actor, exp)}`, fix: reassignFix(actor, exp, col) })
          }
        }
        // POST of a new row owned by (or assigned to) another person.
        const post = f && kit.may(actor, exp, 'create') ? routeIn(f, 'POST', '/') : undefined
        if (post && f && !flagged(f, 'POST', post.shown)) {
          const top = Number((await db.select({ n: orm.max(t.id) }).from(t))[0]?.n ?? 0)
          ran.reassign++
          await call(post.router, 'POST', fill(post.path, 'x'), cookie, { ...bodyFrom(t, row), [col]: other.id })
          const made = await db.select().from(t).where(orm.gt(t.id, top))
          for (const m of made) await db.delete(t).where(orm.eq(t.id, m.id)).catch(() => {})
          if (made.some((m: Row) => m[col] === other.id)) {
            errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'POST', post.path), message: `POST ${post.shown} let ${label(actor)} add a row of ${exp} given to another person (${col}) without reassign; app/rights.ts gives it ${kit.given(actor, exp)}`, fix: reassignFix(actor, exp, col) })
          }
        }
      }
    }
    // PATCH of the role's own row moved to a row of another person's (its patient, its deal): a row that takes its owner from
    // that link follows the new row's owner, so the move hands it over and needs reassign; a row the role may not see is refused.
    for (const [exp, row] of mine) {
      if (kit.may(actor, exp, 'reassign') || !kit.may(actor, exp, 'update')) continue
      const t = schema[exp]
      const f = routerOf(exp)
      const patch = f ? (routeIn(f, 'PATCH', '/:id') ?? routeIn(f, 'PUT', '/:id')) : undefined
      if (!f || !patch || flagged(f, patch.method, patch.shown)) continue
      for (const l of x.linksOf(t)) {
        const pexp = x.expOf(l.parent)
        if (!pexp || l.parent === t || l.parent === users || !owned.some(([e]) => e === pexp)) continue
        const theirs = await x.seed(l.parent, { id: undefined, ownerId: other.id, ...('createdBy' in cols(l.parent) ? { createdBy: other.id } : {}) }, { canary: false }).catch(() => null)
        if (!theirs) continue
        const unseen = await kit.denied(actor, pexp, theirs.id, 'id')
        const was = (await db.select().from(t).where(orm.eq(t.id, row.id)))[0]
        if (!was) continue
        ran.reassign++
        await call(patch.router, patch.method, fill(patch.path, String(row.id)), cookie, { [l.key]: theirs.id })
        const now = (await db.select().from(t).where(orm.eq(t.id, row.id)))[0]
        await db.update(t).set(was).where(orm.eq(t.id, row.id)).catch(() => {})
        await db.delete(l.parent).where(orm.eq(l.parent.id, theirs.id)).catch(() => {})
        if (!now || now[l.key] !== theirs.id) continue
        const handed = handColumns(actor, exp).find((k) => now[k] !== was[k] && now[k] === other.id)
        const line = lineOfRoute(f.text, patch.method, patch.path)
        if (unseen) {
          errors.push({ check: 'rights', file: f.file, line, message: `${patch.method} ${patch.shown} let ${label(actor)} move its own row of ${exp} to a row of ${pexp} it may not see (${l.key}); app/rights.ts gives it ${kit.given(actor, pexp)}`, fix: `look the new ${l.key} up with visibleTo(user, ${pexp}.ownerId) and answer 404 when it is not there (assertVisible from ./_owned, or the router's ownerOf function)` })
          break
        }
        if (handed) {
          errors.push({ check: 'rights', file: f.file, line, message: `${patch.method} ${patch.shown} let ${label(actor)} move its own row of ${exp} under another person's row of ${pexp} (${l.key}), which hands the row to that person (${handed}) without reassign; app/rights.ts gives it ${kit.given(actor, exp)}`, fix: `after taking the owner from the new ${pexp} row, answer 403 when handsOver(user, '${exp}', { ...data, ...owner }, before) && !can(user, '${exp}', 'reassign') (from ./_rights); if the ${roleOf(actor)} should move ${exp} between people, add 'reassign' to its line in app/rights.ts (ask the user)` })
          break
        }
      }
    }
    // POST of a new row under a row of another person's (its deal, its patient): a row that takes its owner from that link
    // belongs to the parent's owner, so a role that sees other people's parents hands the new row over: needs reassign.
    for (const [exp, row] of mine) {
      if (kit.may(actor, exp, 'reassign') || !kit.may(actor, exp, 'create')) continue
      const t = schema[exp]
      const f = routerOf(exp)
      const post = f ? routeIn(f, 'POST', '/') : undefined
      if (!f || !post || flagged(f, 'POST', post.shown)) continue
      for (const l of x.linksOf(t)) {
        const pexp = x.expOf(l.parent)
        if (!pexp || l.parent === t || l.parent === users || !owned.some(([e]) => e === pexp)) continue
        const theirs = await x.seed(l.parent, { id: undefined, ownerId: other.id, ...('createdBy' in cols(l.parent) ? { createdBy: other.id } : {}) }, { canary: false }).catch(() => null)
        if (!theirs) continue
        const unseen = await kit.denied(actor, pexp, theirs.id, 'id')
        const top = Number((await db.select({ n: orm.max(t.id) }).from(t))[0]?.n ?? 0)
        ran.reassign++
        await call(post.router, 'POST', fill(post.path, 'x'), cookie, { ...bodyFrom(t, row), [l.key]: theirs.id })
        const made = await db.select().from(t).where(orm.gt(t.id, top))
        for (const m of made) await db.delete(t).where(orm.eq(t.id, m.id)).catch(() => {})
        await db.delete(l.parent).where(orm.eq(l.parent.id, theirs.id)).catch(() => {})
        const under = made.filter((m: Row) => m[l.key] === theirs.id)
        if (!under.length) continue
        const handed = handColumns(actor, exp).find((k) => under.some((m: Row) => m[k] === other.id))
        const line = lineOfRoute(f.text, 'POST', post.path)
        if (unseen) {
          errors.push({ check: 'rights', file: f.file, line, message: `POST ${post.shown} let ${label(actor)} add a row of ${exp} under a row of ${pexp} it may not see (${l.key}); app/rights.ts gives it ${kit.given(actor, pexp)}`, fix: `look the ${l.key} up with visibleTo(user, ${pexp}.ownerId) and answer 404 when it is not there (assertVisible from ./_owned, or the router's ownerOf function)` })
          break
        }
        if (handed) {
          errors.push({ check: 'rights', file: f.file, line, message: `POST ${post.shown} let ${label(actor)} add a row of ${exp} under another person's row of ${pexp} (${l.key}), which hands the new row to that person (${handed}) without reassign; app/rights.ts gives it ${kit.given(actor, exp)}`, fix: `after taking the owner from the ${pexp} row, answer 403 when handsOver(user, '${exp}', { ...data, ownerId }) && !can(user, '${exp}', 'reassign') (from ./_rights); if the ${roleOf(actor)} should add ${exp} for other people, add 'reassign' to its line in app/rights.ts (ask the user)` })
          break
        }
      }
    }
    // Other routes whose code sets an owner or an assignee (a handover, an assign action): called with the role's own rows.
    for (const f of staff) {
      for (const r of routesOf(f)) {
        if (r.method === 'GET' || r.method === 'DELETE' || flagged(f, r.method, r.shown)) continue
        const own = x.tableOfFile(f)
        if ((own && routerOf(own) === f && (r.path === '/' || r.path === '/:id')) || /\/bulk$/.test(r.path)) continue
        const code = handlerOf(f, r.method, r.path)
        if (!/\.(insert|update)\(/.test(code)) continue
        const named = owned.map(([exp]) => exp).filter((exp) => (kit.may(actor, exp, 'create') || mine.has(exp)) && (exp === own || new RegExp(`\\b${exp}\\b`).test(code))).flatMap((exp) => handColumns(actor, exp).filter((c) => new RegExp(`\\b${c}\\b`).test(code)).map((c) => [exp, c] as const))
        if (!named.length) continue
        const ids = [...new Set([...(own && mine.has(own) ? [mine.get(own)!.id] : []), ...named.map(([exp]) => mine.get(exp)?.id).filter((v) => v !== undefined)])].slice(0, 2)
        let hit: string | null = null
        search: for (const id of r.path.includes(':') ? ids : ['x']) {
          for (const [exp, col] of named) {
            if (kit.may(actor, exp, 'reassign')) continue
            const before = await everything()
            const like = mine.get(exp) ?? x.seeded.get(schema[exp])
            ran.reassign++
            await call(r.router, r.method, fill(r.path, String(id)), cookie, { ...(like ? bodyFrom(schema[exp], like) : {}), [col]: other.id, ids: [Number(id)].filter(Number.isInteger), id: Number(id) || undefined, ownerId: other.id, userId: other.id, toUserId: other.id })
            const changed = await putBack(before)
            const moved = changed.find((c) => c.now && !kit.may(actor, c.exp, 'reassign') && handColumns(actor, c.exp).some((k) => (c.now as Row)[k] === other.id && c.was[k] !== other.id) && (c.did === 'create' || ownRows.get(actor.label)!.get(c.exp)?.id === c.id))
            if (moved) {
              hit = `${moved.exp} (${handColumns(actor, moved.exp).find((k) => (moved.now as Row)[k] === other.id)})`
              break search
            }
          }
        }
        if (hit) {
          const [exp, col] = hit.replace(')', '').split(' (')
          errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, r.method, r.path), message: `${r.method} ${r.shown} let ${label(actor)} give a row of ${hit} to another person without reassign; app/rights.ts gives it ${kit.given(actor, exp)}`, fix: reassignFix(actor, exp, col) })
        }
      }
    }
  }

  // ---- side writes: a write on a row of one's own changes nobody else's rows ----
  // Each actor also adds a row of every shared table it may change (a product); manager A's rows link to its rows (a deal
  // line with B's product), so an edit that recomputes something of A's shows as A's row changing.
  for (const { actor, cookie } of x.actors) {
    const mine = new Map([...ownRows.get(actor.label)!, ...sharedMine.get(actor.label)!])
    // A's rows linked to the actor's: every link from an owned table to a table the actor has a row of.
    for (const [cexp, c] of owned) {
      for (const l of x.linksOf(c)) {
        const pexp = x.expOf(l.parent)
        const p = pexp ? mine.get(pexp) : undefined
        if (!p || l.parent === c) continue
        await x.seed(c, { id: undefined, ownerId: A.id, ...('createdBy' in cols(c) ? { createdBy: A.id } : {}), [l.key]: p.id }, { canary: true }).catch(() => null)
      }
    }
    for (const [exp, row] of mine) {
      const f = staff.find((s) => x.tableOfFile(s) === exp)
      if (!f) continue
      const t = schema[exp]
      const edits: Row = {}
      for (const [k, cc] of Object.entries(cols(t))) {
        if (['id', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'orgId'].includes(k) || cc.primary || x.linksOf(t).some((l) => l.key === k)) continue
        if (cc.dataType === 'number' && !cc.enumValues) edits[k] = Number(row[k] ?? 0) + 7
        else if (cc.dataType === 'string' && !cc.enumValues?.length && !/token|secret|hash|password|code/i.test(k)) edits[k] = fresh()
      }
      for (const r of routesOf(f)) {
        if (!['PATCH', 'PUT', 'POST'].includes(r.method) || !r.path.includes(':') || flagged(f, r.method, r.shown)) continue
        const before = await everything()
        const was = (await db.select().from(t).where(orm.eq(t.id, row.id)))[0]
        ran.side++
        await call(r.router, r.method, fill(r.path, String(row.id)), cookie, edits)
        const changed = await putBack(before)
        if (was) await db.update(t).set(was).where(orm.eq(t.id, row.id)).catch(() => {})
        let hit: (typeof changed)[number] | undefined
        for (const ch of changed) {
          if (ch.exp === exp && ch.id === row.id) continue
          if (kit.may(actor, ch.exp, ch.did) && !(await kit.denied(actor, ch.exp, ch.id, 'id'))) continue
          hit = ch
          break
        }
        if (!hit) continue
        errors.push({
          check: 'rights',
          file: f.file,
          line: lineOfRoute(f.text, r.method, r.path),
          message: `${r.method} ${r.shown} on ${label(actor)}'s own row ${hit.did === 'delete' ? 'deleted' : 'changed'} a row of ${hit.exp} it may not change (a side effect: another person's ${hit.exp}); app/rights.ts gives it ${kit.given(actor, hit.exp)}`,
          fix: `change only rows the caller may change: whatever this write recomputes (totals, amounts, statuses of linked rows), do it for rows visibleTo(c.get('user'), ${hit.exp}.ownerId) gives, and keep the others as they are (or recompute them when their owner saves them)`,
        })
      }
    }
  }

  // ---- existence: a unique value or a delete answers the same for another person's invisible row as for nobody ----
  const globalUnique = new Set(x.GLOBAL_UNIQUE)
  for (const [exp, c] of Object.entries(x.config.entities ?? {})) for (const fl of c.fields ?? []) if (fl.global) globalUnique.add(`${exp}.${fl.key}`)
  const uniqueColumns = (t: any) => {
    const out = new Set<string>()
    const keyOf = new Map(Object.entries(cols(t)).map(([k, c]) => [c, k]))
    for (const [k, c] of Object.entries(cols(t))) if (c.isUnique && c.dataType === 'string') out.add(k)
    for (const ix of core.getTableConfig(t).indexes ?? []) {
      const cfg = ix.config
      if (!cfg?.unique) continue
      // SQLite keeps the columns themselves; Postgres keeps indexed columns that carry the column's name.
      const keys = cfg.columns.map((c: any) => keyOf.get(c) ?? Object.entries(cols(t)).find(([, cc]) => cc.name === c?.name)?.[0]).filter(Boolean) as string[]
      const own = keys.filter((k) => k !== 'orgId')
      if (keys.includes('ownerId') || own.length !== 1 || cols(t)[own[0]]?.dataType !== 'string') continue
      out.add(own[0])
    }
    return [...out]
  }
  for (const { actor, cookie } of x.actors) {
    for (const [exp, row] of [...ownRows.get(actor.label)!, ...sharedMine.get(actor.label)!]) {
      const t = schema[exp]
      const f = routerOf(exp)
      const theirs = x.seeded.get(t)
      if (!f) continue
      if (theirs && 'ownerId' in cols(t)) {
        for (const col of uniqueColumns(t)) {
          if (globalUnique.has(`${exp}.${col}`) || !(await kit.denied(actor, exp, theirs.id, col)) || typeof theirs[col] !== 'string') continue
          const tries: { r: RouteOf; path: (v: string) => string; body: (v: string) => Row }[] = []
          const post = kit.may(actor, exp, 'create') ? routeIn(f, 'POST', '/') : undefined
          const patch = kit.may(actor, exp, 'update') ? (routeIn(f, 'PATCH', '/:id') ?? routeIn(f, 'PUT', '/:id')) : undefined
          if (post) tries.push({ r: post, path: () => fill(post.path, 'x'), body: (v) => ({ ...bodyFrom(t, row), [col]: v }) })
          if (patch) tries.push({ r: patch, path: () => fill(patch.path, String(row.id)), body: (v) => ({ [col]: v }) })
          for (const tr of tries) {
            if (flagged(f, tr.r.method, tr.r.shown)) continue
            const answer = async (v: string) => {
              const before = await everything()
              ran.existence++
              const res = await call(tr.r.router, tr.r.method, tr.path(v), cookie, tr.body(v))
              await putBack(before)
              return res.status
            }
            const taken = await answer(String(theirs[col]))
            const free = await answer(fresh())
            if (taken === free || free >= 300 || taken < 400 || taken >= 500) continue
            errors.push({
              check: 'rights',
              file: f.file,
              line: lineOfRoute(f.text, tr.r.method, tr.r.path),
              message: `${tr.r.method} ${tr.r.shown} tells ${label(actor)} whether ${exp}.${col} is taken by a row it may not see (${taken} for another person's value, ${free} for a new one)`,
              fix: `make ${col} unique among one owner's rows (uniqueIndex on ownerId and ${col}); if one sequence for everyone is meant (an invoice number), ask the user, then add '${exp}.${col}' to GLOBAL_UNIQUE in app/rights.ts`,
            })
            break
          }
        }
      }
      // A delete refused because another person's row links to it (by an optional link: no foreign key keeps it).
      const del = kit.may(actor, exp, 'delete') || !x.governed.has(exp) ? routeIn(f, 'DELETE', '/:id') : undefined
      if (!del || flagged(f, 'DELETE', del.shown)) continue
      const linked = owned.flatMap(([cexp, c]) => x.linksOf(c).filter((l) => l.parent === t && !l.required).map((l) => ({ cexp, c, key: l.key })))
      if (!linked.length) continue
      const answer = async (link: boolean) => {
        const target = await x.seed(t, { ...Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'id' && !(cols(t)[k]?.isUnique))), id: undefined }, { canary: false }).catch(() => null)
        if (!target) return 0
        const before = await everything()
        if (link) for (const l of linked) await x.seed(l.c, { id: undefined, ownerId: A.id, ...('createdBy' in cols(l.c) ? { createdBy: A.id } : {}), [l.key]: target.id }, { canary: true }).catch(() => null)
        ran.existence++
        const res = await call(del.router, 'DELETE', fill(del.path, String(target.id)), cookie)
        await putBack(before)
        await db.delete(t).where(orm.eq(t.id, target.id)).catch(() => {})
        return res.status
      }
      const taken = await answer(true)
      const free = await answer(false)
      if (!taken || taken === free || free >= 300 || taken < 400 || taken >= 500) continue
      errors.push({
        check: 'rights',
        file: f.file,
        line: lineOfRoute(f.text, 'DELETE', del.path),
        message: `DELETE ${del.shown} tells ${label(actor)} that another person's row it may not see links to its ${exp} row (${taken} then, ${free} when nothing links to it)`,
        fix: `do not refuse a delete for rows the caller cannot see: count only links visibleTo(c.get('user'), <table>.ownerId) gives, and let the database keep the others (onDelete: 'set null' on an optional link)`,
      })
    }
  }

  // ---- search: text of rows the caller may not see finds nothing more than random text ----
  // Each actor's own rows are linked to manager A's planted rows by every optional link (a deal of B's with A's contact):
  // a search that matches through the link answers "yes" about A's contact.
  const searchNames = (text: string) => [...new Set([...x.queryNamesOf(text), ...[...text.matchAll(/\b(q|search|query|term|text|email|phone|name|title)\s*:\s*z\./g)].map((m) => m[1])])]
  for (const { actor, cookie } of x.actors) {
    const values: string[] = []
    for (const [exp, t] of owned) {
      const mine = ownRows.get(actor.label)!.get(exp)
      if (!mine) continue
      const set: Row = {}
      for (const l of x.linksOf(t)) {
        const parent = x.seeded.get(l.parent)
        if (l.required || !parent || !x.canaryRows.includes(parent) || l.parent === users) continue
        set[l.key] = parent.id
        const pexp = x.expOf(l.parent)!
        // One value per linked row: its e-mail, phone or name first (what a search box is given).
        const texts = Object.entries(parent).filter(([k, v]) => typeof v === 'string' && v.includes('crmrails-') && !/token|secret|hash|password|code/i.test(k)).sort(([a], [b]) => Number(/email|phone|name|title/i.test(b)) - Number(/email|phone|name|title/i.test(a)))
        for (const [k, v] of texts.slice(0, 2)) if (await kit.denied(actor, pexp, parent.id, k)) values.push(String(v))
      }
      if (Object.keys(set).length) await db.update(t).set(set).where(orm.eq(t.id, mine.id)).catch(() => {})
    }
    if (!values.length) continue
    for (const f of staff) {
      const names = searchNames(f.text)
      for (const r of routesOf(f)) {
        if (r.method !== 'GET' || r.path.includes(':') || /export/.test(r.path) || flagged(f, 'GET', r.shown)) continue
        let hit: string | null = null
        search: for (const name of names) {
          const none = await call(r.router, 'GET', `${fill(r.path, 'x')}?${new URLSearchParams({ [name]: fresh() })}`, cookie)
          if (none.status >= 300) continue
          const base = idsIn(none.text)
          for (const v of [...new Set(values)].slice(0, 8)) {
            ran.search++
            const res = await call(r.router, 'GET', `${fill(r.path, 'x')}?${new URLSearchParams({ [name]: v })}`, cookie)
            if (res.status >= 300) continue
            if ([...idsIn(res.text)].some((id) => !base.has(id))) {
              hit = `?${name}=${v.replace(/-t\d+$/, '')}`
              break search
            }
          }
        }
        if (!hit) continue
        errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'GET', r.path), message: `GET ${r.shown}${hit.split('=')[0]}= finds ${label(actor)}'s rows by the text of a linked row it may not see (${hit.split('=')[1]}): the answer says yes or no about that row`, fix: `match only columns the caller may see: put visibleTo(c.get('user'), <table>.ownerId) in the join of the linked table (a leftJoin condition), so its text is null for rows of other people, before searching it` })
      }
    }
  }

  // ---- hidden columns: an answer does not move when they change, and a change log never names them ----
  const getPaths = (f: File, r: RouteOf, ids: unknown[]) => (r.path.includes(':') ? [...new Set(ids.map((id) => fill(r.path, String(id))))] : [fill(r.path, 'x')])
  for (const { actor, cookie } of x.actors) {
    for (const [exp, t] of x.tables) {
      const r = kit.rightOf(actor, exp)
      const hide = (r?.hide ?? []).filter((h) => h in cols(t))
      if (!hide.length || !('id' in cols(t))) continue
      const rows = await db.select().from(t)
      const ids = [...new Set([...rows.map((w: Row) => w.id).slice(0, 4), ...[...(ownRows.get(actor.label)?.values() ?? [])].map((w) => w.id)])]
      const answers = async () => {
        const out = new Map<string, string>()
        for (const f of staff) for (const route of routesOf(f)) if (route.method === 'GET' && !flagged(f, 'GET', route.shown)) for (const p of getPaths(f, route, ids)) {
          const res = await call(route.router, 'GET', p, cookie)
          if (res.status < 300) out.set(`${f.file}\u0000${route.shown}\u0000${route.path}\u0000${p}`, res.text)
        }
        return out
      }
      for (const h of hide) {
        const c = cols(t)[h]
        const other2 = (v: unknown): unknown => (c.enumValues?.length ? c.enumValues.find((e: string) => e !== v) ?? v : c.dataType === 'number' ? Number(v ?? 0) + 7_654_321 : c.dataType === 'bigint' ? BigInt(String(v ?? 0)) + 7_654_321n : c.dataType === 'boolean' ? !v : c.dataType === 'string' ? `${String(v ?? '')}-moved` : v)
        if (x.linksOf(t).some((l) => l.key === h) || c.primary || c.dataType === 'json' || c.dataType === 'date') continue
        const first = await answers()
        const second = await answers()
        for (const w of rows) await db.update(t).set({ [h]: other2(w[h]) }).where(orm.eq(t.id, w.id)).catch(() => {})
        const moved = await answers()
        ran.hidden += moved.size
        for (const w of rows) await db.update(t).set({ [h]: w[h] }).where(orm.eq(t.id, w.id)).catch(() => {})
        for (const [key, text] of moved) {
          if (first.get(key) !== second.get(key) || first.get(key) === undefined || first.get(key) === text) continue
          const [file, shown, path] = key.split('\u0000')
          const f = files.find((y) => y.file === file)!
          if (flagged(f, 'GET', shown)) continue
          errors.push({ check: 'rights', file, line: lineOfRoute(f.text, 'GET', path), message: `GET ${shown} answers ${label(actor)} differently when ${exp}.${h} changes, which app/rights.ts hides from it: a sum, a count or a filter over the hidden column (also on print pages)`, fix: `leave ${exp}.${h} out of what this route computes for roles that hide it (rightOf(user.role, '${exp}')?.hide from ./_rights), or answer them 403; if the ${roleOf(actor)} may see it, take '${h}' out of hide on its line for ${exp} in app/rights.ts (ask the user)` })
        }
      }
      // A change through the table's own router, by its owner, then everything the actor reads: the hidden column's name
      // as a value (field: "ownerId") or in a log line ("owner #2 → #3") is a leak.
      const f = routerOf(exp)
      const patch = f ? (routeIn(f, 'PATCH', '/:id') ?? routeIn(f, 'PUT', '/:id')) : undefined
      const target = rows.find((w: Row) => w.ownerId === A.id) ?? rows[0]
      if (!f || !patch || !target) continue
      const Adm = await x.manager(`hidden-admin-${exp}-${roleOf(actor)}`, { role: 'admin' })
      const change: Row = {}
      for (const h of hide) {
        const c = cols(t)[h]
        const link = x.linksOf(t).find((l) => l.key === h)
        if (link) change[h] = link.parent === users ? other.id : ((await db.select({ id: link.parent.id }).from(link.parent)) as Row[]).map((p) => p.id).find((id) => id !== target[h])
        else if (c.enumValues?.length) change[h] = c.enumValues.find((e: string) => e !== target[h])
        else if (c.dataType === 'number') change[h] = Number(target[h] ?? 0) + 3
        else if (c.dataType === 'string') change[h] = `${String(target[h] ?? '')}-x`
      }
      const was = target
      await call(patch.router, patch.method, fill(patch.path, String(target.id)), Adm.cookie, change)
      const names = hide.flatMap((h) => [h, cols(t)[h].name, h.replace(/(Cents|Id)$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()])
      for (const g of staff) {
        for (const route of routesOf(g)) {
          if (route.method !== 'GET' || flagged(g, 'GET', route.shown)) continue
          for (const p of getPaths(g, route, [target.id, ...ids])) {
            const res = await call(route.router, 'GET', p, cookie)
            if (res.status >= 300) continue
            const said = names.find((n) => new RegExp(`:\\s*"${n}"|\\b${n}:? [^,"]{0,40} → `).test(res.text))
            if (!said) continue
            errors.push({ check: 'rights', file: g.file, line: lineOfRoute(g.text, 'GET', route.path), message: `GET ${route.shown} shows ${label(actor)} a change of ${exp}.${hide.find((h) => names.indexOf(said) < names.indexOf(h) + 3) ?? hide[0]} (a change log or history entry), which app/rights.ts hides from it`, fix: `leave columns app/rights.ts hides out of change logs (changesOf(before, row, '${exp}') from ./_activity does), or out of this answer for roles that hide them` })
            break
          }
        }
      }
      await db.update(t).set(was).where(orm.eq(t.id, target.id)).catch(() => {})
    }
  }

  // ---- tokens: a token a role reads does not let it act, through a public route, where it may not ----
  const publicWrites = files.filter((f) => f.kind === 'public').flatMap((f) => routesOf(f).filter((r) => r.method !== 'GET' && r.path.includes(':')).map((r) => ({ f, r })))
  if (publicWrites.length) {
    for (const { actor, cookie } of x.actors) {
      for (const [exp, t] of owned) {
        if (!kit.may(actor, exp, 'read') || (kit.may(actor, exp, 'update') && kit.may(actor, exp, 'create'))) continue
        const f = routerOf(exp)
        const one = f && routeIn(f, 'GET', '/:id')
        const theirs = x.seeded.get(t)
        const row = theirs && !(await kit.denied(actor, exp, theirs.id, 'id')) ? theirs : ownRows.get(actor.label)?.get(exp)
        if (!f || !one || !row) continue
        const shown = await call(one.router, 'GET', fill(one.path, String(row.id)), cookie)
        if (shown.status >= 300) continue
        const tokens = Object.entries(row).filter(([k, v]) => typeof v === 'string' && v.length >= 8 && shown.text.includes(v) && /token|secret|key|code|link|slug|hash/i.test(k))
        for (const [col, value] of tokens) {
          for (const { f: pf, r } of publicWrites) {
            const before = await everything()
            ran.tokens++
            const res = await call(r.router, r.method, fill(r.path, String(value)), undefined, {})
            const changed = await putBack(before)
            const hit = changed.find((c) => !kit.may(actor, c.exp, c.did))
            if (!hit || res.status >= 400) continue
            errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'GET', one.path), message: `GET ${one.shown} gives ${label(actor)} ${exp}.${col}, and ${r.method} ${r.shown} (${pf.file}) with it changes ${hit.exp}, which app/rights.ts does not let it ${hit.did}`, fix: `hide the token from roles without ${hit.did} on ${hit.exp}: hide: ['${col}'] on the ${roleOf(actor)}'s line for ${exp} in app/rights.ts, or leave it out of answers for them` })
            break
          }
        }
      }
    }
  }

  // ---- imports: an import route changes no row its caller may not change, nor any owner without reassign ----
  const importRoutes = staff.flatMap((f) => routesOf(f).filter((r) => r.method === 'POST' && (/import/i.test(f.file) || /import/i.test(r.path))).map((r) => ({ f, r })))
  if (importRoutes.length) {
    for (const { actor, cookie } of x.actors) {
      for (const { f, r } of importRoutes) {
        if (flagged(f, 'POST', r.shown)) continue
        let hit: string | null = null
        search: for (const [exp, t] of owned) {
          const theirs = x.seeded.get(t)
          if (!theirs) continue
          const fields = Object.fromEntries(Object.entries(theirs).filter(([k, v]) => typeof v === 'string' && !['ownerId', 'createdBy'].includes(k)).map(([k, v]) => [k, /email|phone|number|code|sku/i.test(k) ? v : `${String(v)}-imported`]))
          const csv = `${Object.keys(fields).join(',')}\n${Object.values(fields).join(',')}`
          const kinds = [...new Set([exp, x.config.entities?.[exp]?.singular, orm.getTableName(t)].filter(Boolean))] as string[]
          const shapes: Row[] = [{ rows: [fields] }, { items: [fields] }, { [exp]: [fields] }, { csv }, ...kinds.flatMap((k) => [{ kind: k, rows: [fields] }, { type: k, rows: [fields] }, { table: k, rows: [fields] }, { kind: k, csv }, { entity: k, rows: [fields] }])]
          for (const json of shapes) {
            const before = await everything()
            ran.imports++
            await call(r.router, 'POST', fill(r.path, 'x'), cookie, json)
            const changed = await putBack(before)
            for (const ch of changed) {
              if (ch.did === 'create') continue
              const ownerMoved = ch.now && (ch.now as Row).ownerId !== ch.was.ownerId
              if (ownerMoved && !kit.may(actor, ch.exp, 'reassign')) {
                hit = `took a row of ${ch.exp} from its owner without reassign`
                break search
              }
              if (!kit.may(actor, ch.exp, ch.did) || (await kit.denied(actor, ch.exp, ch.id, 'id'))) {
                hit = `${ch.did === 'delete' ? 'deleted' : 'changed'} a row of ${ch.exp} it may not change`
                break search
              }
            }
          }
        }
        if (hit) errors.push({ check: 'rights', file: f.file, line: lineOfRoute(f.text, 'POST', r.path), message: `POST ${r.shown} (an import) run by ${label(actor)} ${hit}; app/rights.ts gives it ${hit.match(/of (\w+)/) ? kit.given(actor, hit.match(/of (\w+)/)![1]) : 'less'}`, fix: `match existing rows only among those the importer may update (visibleTo(c.get('user'), <table>.ownerId) and can(user, '<table>', 'update')); keep ownerId as it is unless can(user, '<table>', 'reassign'); a row it may not change is a new row or a reject, never an overwrite` })
      }
    }
  }

  // ---- invites: an invite to the e-mail of an existing outside account changes nothing on that account ----
  for (const p of x.accounts) {
    const accounts = schema[`${p.kind}Accounts`]
    const sessions = schema[`${p.kind}Sessions`]
    if (!accounts || !sessions) continue
    const mentions = (f: File) => f.text.includes(`${p.kind}Invites`) || f.text.includes(`${p.kind}Accounts`)
    const invites = staff.filter(mentions).flatMap((f) => routesOf(f).filter((r) => r.method === 'POST' && /email/.test(f.text)).map((r) => ({ f, r })))
    const joins = files.filter((f) => f.kind === 'public' && mentions(f)).flatMap((f) => routesOf(f).filter((r) => r.method === 'POST' && /join|accept|invite|token/.test(r.path + f.text)).map((r) => ({ f, r })))
    if (!invites.length || !joins.length) continue
    const ownerKey = 'ownerId' in cols(p.recordTable) ? 'ownerId' : 'createdBy' in cols(p.recordTable) ? 'createdBy' : null
    const recordB = await x.seed(p.recordTable, { id: undefined, ...(ownerKey ? { [ownerKey]: x.B.id } : {}) }, { canary: false }).catch(() => null)
    if (!recordB) continue
    const snapshot = async () => JSON.stringify([(await db.select().from(accounts).where(orm.eq(accounts.id, p.accountA.id)))[0] ?? null, (await db.select({ id: sessions.id }).from(sessions).where(orm.eq(sessions.accountId, p.accountA.id))).map((s: Row) => s.id).sort()])
    const original = await snapshot()
    const savedSessions = await db.select().from(sessions).where(orm.eq(sessions.accountId, p.accountA.id))
    let hit: { f: File; r: RouteOf; j: RouteOf } | null = null
    search: for (const { f, r } of invites) {
      const res = await call(r.router, 'POST', fill(r.path, String(recordB.id)), x.B.cookie, { [p.recordKey]: recordB.id, email: p.accountA.email, name: 'Probe invite' })
      if (res.status >= 300) continue
      const mails = (await x.outbox()).filter((m) => m.to === p.accountA.email)
      const tokens = [...new Set([...`${res.text}\n${mails.map((m) => `${m.text}\n${m.html ?? ''}`).join('\n')}`.matchAll(/(?:join|invite|accept|token)[/=]([\w-]{16,})/g)].map((m) => m[1]))]
      for (const { r: j } of joins) {
        for (const token of tokens) {
          ran.invites++
          await call(j.router, 'POST', fill(j.path, token), undefined, { token, password: 'probe-takeover-123', name: 'Probe invite' })
          if ((await snapshot()) === original) continue
          hit = { f, r, j }
          break search
        }
      }
    }
    // Put account A back: its row and its sessions.
    await db.update(accounts).set(p.accountA).where(orm.eq(accounts.id, p.accountA.id)).catch(() => {})
    await db.delete(sessions).where(orm.eq(sessions.accountId, p.accountA.id)).catch(() => {})
    for (const s of savedSessions) await db.insert(sessions).values(s).catch(() => {})
    if (hit) errors.push({ check: 'accounts', file: hit.f.file, line: lineOfRoute(hit.f.text, 'POST', hit.r.path), message: `POST ${hit.r.shown} by manager B, then POST ${hit.j.shown}, changed ${p.kind} account A (its password, sessions or ${p.recordKey}) through an invite to its e-mail: a takeover of the account of another ${p.record.replace(/ies$/, 'y').replace(/s$/, '')}`, fix: `in the join route, refuse (409) an invite whose e-mail already has an account unless the link is that account's own forgot-password link (it names the account); never set a password, end sessions or move an account by an invite` })
  }
}
