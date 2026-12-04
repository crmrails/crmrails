// Incoming webhooks from form builders (recipe: bunx crmrails help leads). app/api/hook-<source>.ts, made by
// crmrails add hook, does this for every delivery:
//   if (!secretOk(c.req.param('secret'), process.env.HOOK_TYPEFORM_SECRET)) throw new HTTPException(404, ...)
//   const { payload, raw } = await readPayload(c.req.raw)            — JSON, form-encoded or multipart
//   await receive({ config, entity: 'contacts', columns, payload, raw, ip }, async (values, source, tx) => { insert the row with tx })
// receive maps the body with "fields" of imports/<source>.json (the code crmrails import uses: _mapping.ts), stores a
// delivery seen before (same "id", or the same body when there is no id) only once within hook.windowSec, and logs
// every delivery in hook_deliveries for the admin's page /#/hook-log.
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { and, eq, gt, lt } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db, type Tx } from '../db/client'
import { hookDeliveries } from '../db/schema'
import { coerce, get, valueOf, type ColumnLike, type Spec } from './_mapping'
import { LEAD_SOURCE_KEYS, type LeadSource } from './_leads'

export type HookEntity = { id?: string; fields: Record<string, Spec>; leadSource?: Partial<Record<keyof LeadSource, Spec>> }
export type HookConfig = {
  source: string
  hook: { secretEnv: string; windowSec?: number; skip?: Record<string, string> }
  entities: Record<string, HookEntity>
}
type Column = ColumnLike & { hasDefault?: boolean; primary?: boolean }

const MAX_BODY = 100_000
const KEEP_MS = 30 * 86400_000
const DEFAULT_WINDOW_SEC = 86400
// Set by the receiver, never mapped from a delivery.
const NOT_MAPPED = new Set(['id', 'ownerId', 'createdBy', 'orgId', 'createdAt', 'updatedAt'])

/** imports/<source>.json, read once when the server starts. */
export function loadHookConfig(path: string): HookConfig {
  return JSON.parse(readFileSync(path, 'utf8')) as HookConfig
}

/** The secret from the URL against the one in .env, in constant time. No secret in .env (or a short one): nothing passes. */
export function secretOk(given: string | undefined, expected: string | undefined): boolean {
  if (!given || !expected || expected.length < 16) return false
  const hash = (s: string) => createHash('sha256').update(s).digest()
  return timingSafeEqual(hash(given), hash(expected))
}

/** The body as an object: JSON, form-encoded (a plain HTML form) or multipart. A repeated form key becomes a list. */
export async function readPayload(req: Request): Promise<{ payload: Record<string, unknown>; raw: string }> {
  const bytes = await req.arrayBuffer()
  if (bytes.byteLength > MAX_BODY) throw new HTTPException(413, { message: 'delivery too large' })
  const raw = new TextDecoder().decode(bytes)
  const type = req.headers.get('content-type') ?? ''
  if (type.includes('json') || /^\s*[{[]/.test(raw)) {
    try {
      const v: unknown = JSON.parse(raw || '{}')
      return { payload: v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { items: v }, raw }
    } catch {
      throw new HTTPException(400, { message: 'the body is not valid JSON' })
    }
  }
  const pairs: [string, string][] = []
  if (type.includes('multipart/form-data')) {
    const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': type }, body: bytes }).formData()
    form.forEach((v, k) => pairs.push([k, typeof v === 'string' ? v : v.name]))
  } else for (const [k, v] of new URLSearchParams(raw)) pairs.push([k, v])
  const payload: Record<string, unknown> = {}
  for (const [k, v] of pairs) {
    const had = payload[k]
    payload[k] = had === undefined ? v : Array.isArray(had) ? [...had, v] : [had, v]
  }
  return { payload, raw }
}

/** The delivery's id from the config's "id" path, else a hash of the body. */
function deliveryKey(entity: HookEntity, payload: Record<string, unknown>, raw: string): string {
  const id = entity.id ? get(payload, entity.id) : undefined
  if (id !== undefined && id !== null && id !== '') return `id:${String(id).slice(0, 200)}`
  return `sha256:${createHash('sha256').update(raw).digest('hex')}`
}

/** "fields" of the config → column values, checked against the table's columns; throws with the reason. */
export function mapFields(fields: Record<string, Spec>, payload: Record<string, unknown>, columns: Record<string, Column>): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const [key, spec] of Object.entries(fields)) {
    const col = columns[key]
    if (!col || NOT_MAPPED.has(key)) throw new Error(`"${key}" is not a field this webhook can fill`)
    const v = coerce(col, key, valueOf(payload, spec, key))
    if (v !== undefined) values[key] = v
  }
  for (const [key, col] of Object.entries(columns)) {
    if (!col.notNull || col.hasDefault || col.primary || NOT_MAPPED.has(key)) continue
    if (values[key] === undefined || values[key] === null) throw new Error(key in fields ? `${key} is required but empty in the delivery` : `${key} is required: map it in "fields"`)
  }
  return values
}

/** UTM, referrer and page: "leadSource" of the config, else keys named utm_source … page at the top of the body. */
function sourceOf(entity: HookEntity, payload: Record<string, unknown>): LeadSource {
  const out: LeadSource = {}
  for (const key of LEAD_SOURCE_KEYS) {
    const spec = entity.leadSource?.[key] ?? key
    const v = valueOf(payload, spec, key)
    if (v !== undefined && v !== null && v !== '') out[key] = String(v).slice(0, key === 'referrer' || key === 'page' ? 2000 : 300)
  }
  return out
}

export type Delivery = { config: HookConfig; entity: string; columns: Record<string, Column>; payload: Record<string, unknown>; raw: string; ip: string }

/**
 * One delivery: skipped (matches hook.skip, e.g. a builder's test ping), a repeat (logged, not stored again), or mapped
 * and handed to `save`, which inserts the row with `tx` (one transaction with the log line) and returns its id. A delivery
 * that cannot be mapped answers 400.
 */
export async function receive(d: Delivery, save: (values: Record<string, unknown>, source: LeadSource, tx: Tx) => Promise<number>): Promise<{ status: 'stored' | 'duplicate' | 'skipped' }> {
  const entity = d.config.entities[d.entity]
  if (!entity) throw new Error(`imports/${d.config.source}.json has no entities.${d.entity}`)
  const log = async (status: (typeof hookDeliveries.$inferInsert)['status'], deliveryKey: string, more: { rowId?: number; error?: string } = {}, tx: Tx | typeof db = db) => {
    await tx.insert(hookDeliveries).values({ source: d.config.source, deliveryKey, status, entity: d.entity, payload: d.raw.slice(0, 4000), ip: d.ip, ...more })
  }
  await db.delete(hookDeliveries).where(lt(hookDeliveries.createdAt, new Date(Date.now() - KEEP_MS)))

  const key = deliveryKey(entity, d.payload, d.raw)
  const skip = d.config.hook.skip ?? {}
  if (Object.keys(skip).length && Object.entries(skip).every(([path, value]) => String(get(d.payload, path) ?? '') === value)) {
    await log('skipped', key)
    return { status: 'skipped' }
  }
  const windowMs = Math.min(d.config.hook.windowSec ?? DEFAULT_WINDOW_SEC, KEEP_MS / 1000) * 1000
  const [seen] = await db
    .select({ id: hookDeliveries.id })
    .from(hookDeliveries)
    .where(and(eq(hookDeliveries.source, d.config.source), eq(hookDeliveries.deliveryKey, key), eq(hookDeliveries.status, 'stored'), gt(hookDeliveries.createdAt, new Date(Date.now() - windowMs))))
    .limit(1)
  if (seen) {
    await log('duplicate', key)
    return { status: 'duplicate' }
  }
  let values: Record<string, unknown>
  try {
    values = mapFields(entity.fields, d.payload, d.columns)
  } catch (e) {
    const error = String((e as Error)?.message ?? e).slice(0, 500)
    await log('rejected', key, { error })
    throw new HTTPException(400, { message: error })
  }
  const source = sourceOf(entity, d.payload)
  try {
    await db.transaction(async (tx) => {
      const rowId = await save(values, source, tx)
      await log('stored', key, { rowId }, tx)
    })
  } catch (e) {
    if (e instanceof HTTPException) throw e
    // A database rule refused the row (a unique e-mail, a link to nothing): the reason, without the SQL.
    const cause = (e as { cause?: Error }).cause?.message ?? String((e as Error)?.message ?? e)
    const error = cause.replace(/^Failed query: [\s\S]*?params: [^\n]*\n?/, '').split('\n')[0].slice(0, 500)
    await log('rejected', key, { error })
    // The reason stays in the log: "UNIQUE constraint failed" would tell the sender that someone else's e-mail is here.
    throw new HTTPException(400, { message: 'the delivery was not stored; the reason is in the webhook log' })
  }
  return { status: 'stored' }
}
