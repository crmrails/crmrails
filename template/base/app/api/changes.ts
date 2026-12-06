// What every change to the app since it was created did, in plain words, for admins (the Changes page), and Undo for the
// latest one. crmrails writes the list to .crmrails/changes.json after every generator, `crmrails changes` and `crmrails
// undo`; when a file of app/ is newer than the list (a change made by hand), this file has crmrails write it again. Undo
// runs `crmrails undo` on this computer: only under bun run dev on the app's own database (never in production, nor on the
// in-memory database of crmrails check and the tests), only for the change the admin saw, and it refuses when data
// entered since would be lost. ADMIN_ONLY in app/rights.ts lists this router; check calls it as
// every other role, account and visitor, from another computer and under another host name.
// Both the list and Undo answer only the app's own operator: an admin on this computer (the check of the Point button,
// app/dev/selection.ts), and in an app with organizations, where anyone can sign up as the admin of one, only an admin
// of the app's first organization. Everyone else gets 403 before anything is read or run.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createMiddleware } from 'hono/factory'
import { asc } from 'drizzle-orm'
import { body } from './_validate'
import { requireRole, type Env } from './_guard'
import { db } from '../db/client'
import * as schema from '../db/schema'

type Item = { group: string; risk: 'risky' | 'attention' | 'info'; text: string }
type Entry = { snapshot: string; at: string; note: string; items: Item[]; created?: boolean }
type Log = { cli?: string; updatedAt?: string; latest?: string; entries?: Entry[] }

const LOG = '.crmrails/changes.json'
const readLog = (): Log | null => {
  try {
    return JSON.parse(readFileSync(LOG, 'utf8')) as Log
  } catch {
    return null
  }
}
const production = () => process.env.NODE_ENV === 'production'

/** The newest change to the app's own files (app/, crmrails.json), in ms. */
function newestEdit() {
  let newest = existsSync('crmrails.json') ? statSync('crmrails.json').mtimeMs : 0
  for (const e of readdirSync('app', { withFileTypes: true, recursive: true })) {
    if (e.isFile()) newest = Math.max(newest, statSync(join(e.parentPath, e.name)).mtimeMs)
  }
  return newest
}

/** The list, written again by crmrails first when a file of the app changed after it (bun run dev or start, on this computer). */
function freshLog(): Log | null {
  const log = readLog()
  if (!log?.cli || !existsSync(log.cli) || process.env.DATABASE_PATH === ':memory:' || process.env.DATABASE_URL === 'pglite:memory') return log
  if (log.updatedAt && newestEdit() <= Date.parse(log.updatedAt)) return log
  const node = Bun.which('node') ?? process.execPath
  Bun.spawnSync([node, log.cli, 'changes', '--json'], { cwd: process.cwd(), stdout: 'ignore', stderr: 'ignore', timeout: 30_000 })
  return readLog()
}
/** Undo works only here: bun run dev on the app's own database. */
const undoHere = () => !production() && process.env.DATABASE_PATH !== ':memory:' && process.env.DATABASE_URL !== 'pglite:memory'

/**
 * Only this computer: a loopback peer (server.ts passes it as ip), a Host of localhost / 127.0.0.1 / [::1] (a site that
 * points its own name here arrives with that name) and no Origin but the page's own (required for Undo).
 */
function fromThisComputer(req: Request, peer: string | undefined) {
  if (!peer || !(peer === '::1' || /^127\./.test(peer) || /^::ffff:127\./i.test(peer))) return false
  let host = ''
  try {
    host = new URL(`http://${req.headers.get('host') ?? ''}`).hostname
  } catch {
    return false
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false
  const origin = req.headers.get('origin')
  if (origin === null) return req.method === 'GET'
  return origin === new URL(req.url).origin
}

const onlyHere = createMiddleware<Env>(async (c, next) => {
  if (!fromThisComputer(c.req.raw, (c.env as { ip?: string } | undefined)?.ip)) throw new HTTPException(403, { message: 'the changes open only on the computer where the app is built' })
  await next()
})

/**
 * With organizations: only the app's operator, an admin of its first organization (the lowest id in organizations), never
 * the admin of an organization that signed up, whatever happens to the first admin's role or account.
 */
const operatorOnly = createMiddleware<Env>(async (c, next) => {
  const user = c.get('user')
  if ('orgId' in user) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const organizations = (schema as Record<string, any>).organizations
    const [first] = organizations ? await db.select({ orgId: organizations.id }).from(organizations).orderBy(asc(organizations.id)).limit(1) : []
    if (first?.orgId == null || first.orgId !== (user as { orgId: unknown }).orgId) throw new HTTPException(403, { message: 'only the first admin of the app sees its changes' })
  }
  await next()
})

export const changesRoutes = new Hono<Env>()
  .use('*', onlyHere)
  .use('*', requireRole('admin'))
  .use('*', operatorOnly)
  .get('/', (c) => {
    // Also under bun run start on this computer; a deployed app has no list (.crmrails stays where the app is built).
    const log = freshLog()
    const entries = Array.isArray(log?.entries) ? log.entries : []
    const latest = entries[0]
    return c.json({ entries, undo: undoHere() && !!log?.cli && latest && !latest.created && (!log.latest || latest.snapshot === log.latest) ? latest.snapshot : null })
  })
  .post('/undo', body(z.object({ snapshot: z.string().regex(/^\d{4}-\d\d-\d\dT[\d-]+Z$/) })), (c) => {
    const log = readLog()
    if (!undoHere() || !log?.cli) throw new HTTPException(409, { message: 'undo works only where the app is built (bun run dev)' })
    const node = Bun.which('node') ?? process.execPath
    const r = Bun.spawnSync([node, log.cli, 'undo', '--expect', c.req.valid('json').snapshot, '--json'], { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' })
    let out: { ok?: boolean; stale?: boolean; text?: string } = {}
    try {
      out = JSON.parse(r.stdout.toString().trim().split('\n').pop() ?? '{}')
    } catch {}
    if (out.stale) throw new HTTPException(409, { message: 'this is no longer the latest change; reload the page' })
    // The first line is for the person (what would be lost, in the app's language); the rest is for the agent.
    if (!out.ok) throw new HTTPException(409, { message: (out.text ?? r.stderr.toString()).trim().split('\n')[0] || 'undo failed' })
    return c.json({ ok: true })
  })
