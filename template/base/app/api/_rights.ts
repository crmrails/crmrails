// app/rights.ts applied to the API. Every generated router starts with it:
//   new Hono<Env>().use('*', requireUser, allow('deals'))   — 403 unless the person's role may do this with deals
//   can(user, 'deals', 'reassign')                          — inside a handler, for an action the method does not say
// visibleTo (./_owned) asks rowsOf which rows of a table a person sees. A role or table app/rights.ts does not list gets
// nothing. Fields in `hide` are dropped from the JSON answers and exports of the table's router.
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import * as schema from '../db/schema'
import { RIGHTS, type Action, type Right } from '../rights'
import type { Env, SessionUser } from './_guard'

/** Rules named in app/rights.ts (rows: 'myTeam'): the filter for the rows of `table` this person sees. */
export const ROW_RULES: Record<string, (user: SessionUser, table: string) => SQL | undefined> = {
  // crmrails:row-rules
}

/** The right of a role on a table (by the name app/db/schema.ts exports); undefined = none. */
export function rightOf(role: string, table: string): Right | undefined {
  const rights = (RIGHTS as Record<string, Record<string, Right> | undefined>)[role]
  return rights?.[table] ?? rights?.['*']
}

/** Whether the person's role may do `action` on `table`. */
export const can = (user: SessionUser, table: string, action: Action) => !!rightOf(user.role, table)?.can.includes(action)

/**
 * Whether a write hands a row to someone else: it sets ownerId, or the column that makes the row this person's (rows:
 * 'assigneeId' in app/rights.ts), to another person. Needs reassign: if (handsOver(user, 'tasks', data, before) && !can(…)).
 */
export function handsOver(user: SessionUser, table: string, data: Record<string, unknown>, before: Record<string, unknown> = {}) {
  const rows = rightOf(user.role, table)?.rows
  const columns = ['ownerId', ...(rows && !['own', 'all', 'none'].includes(rows) && !(rows in ROW_RULES) ? [rows] : [])]
  return columns.some((k) => data[k] != null && data[k] !== before[k] && data[k] !== user.id)
}

/** What a request does: GET reads (…/export exports), POST to the list creates, DELETE deletes, anything else updates. */
export function actionOf(method: string, path: string): Action {
  if (method === 'GET' || method === 'HEAD') return /\/export\/?$/.test(path) ? 'export' : 'read'
  if (method === 'DELETE') return 'delete'
  if (method === 'POST' && !/\/(\d+|bulk)(\/|$)/.test(path)) return 'create'
  return 'update'
}

const hidden = new WeakMap<Request, readonly string[]>()

/** Columns this request's answer must not carry (app/rights.ts hide); sendTable drops them from exports. */
export const hiddenFields = (req: Request) => hidden.get(req) ?? []

/** Drops `fields` from every object in a JSON value. */
export function strip(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((v) => strip(v, fields))
  if (!value || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value).filter(([k]) => !fields.includes(k)).map(([k, v]) => [k, strip(v, fields)]))
}

/** The 403 message per action, one literal each so the app's dictionary (app/locales) can translate it. */
const DENIED: Record<Action, string> = {
  read: 'your role may not read this',
  create: 'your role may not add this',
  update: 'your role may not change this',
  delete: 'your role may not delete this',
  export: 'your role may not export this',
  reassign: 'your role may not hand rows to another person',
}

/** 403 unless the role may do what this request does with `table`; drops the role's hidden fields from the answer. */
export const allow = (table: string) =>
  createMiddleware<Env>(async (c, next) => {
    const right = rightOf(c.get('user').role, table)
    const action = actionOf(c.req.method, c.req.path)
    if (!right || right.rows === 'none') throw new HTTPException(403, { message: 'your role has no access to this' })
    if (!right.can.includes(action)) throw new HTTPException(403, { message: DENIED[action] })
    if (right.hide?.length) hidden.set(c.req.raw, right.hide)
    await next()
    if (!right.hide?.length || !c.res.headers.get('content-type')?.includes('application/json')) return
    const body = strip(await c.res.json(), right.hide)
    const headers = new Headers(c.res.headers)
    headers.delete('content-length')
    c.res = new Response(JSON.stringify(body), { status: c.res.status, headers })
  })

const names = new Map<unknown, string>(Object.entries(schema).map(([name, value]) => [value, name]))
const NOTHING = sql`1 = 0`

/** Filter for the rows of the table of `ownerColumn` this person sees (undefined = every row; nothing when not listed). */
export function rowsOf(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  const table = names.get(ownerColumn.table) ?? ''
  const right = rightOf(user.role, table)
  if (!right || right.rows === 'none' || !right.can.includes('read')) return NOTHING
  if (right.rows === 'all') return undefined
  if (right.rows === 'own') return eq(ownerColumn, user.id)
  const column = (getTableColumns(ownerColumn.table) as Record<string, SQLiteColumn>)[right.rows]
  if (column) return eq(column, user.id)
  const rule = ROW_RULES[right.rows]
  if (rule) return rule(user, table)
  throw new Error(`app/rights.ts: ${table} rows '${right.rows}' is neither a column of ${table} nor a rule in ROW_RULES`)
}
