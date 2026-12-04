// The staff roles of app/db/roles.ts, applied to the API. Written by `crmrails add role`.
//   new Hono<Env>().use('*', requireUser, allow('requests'))   — the router of each table
// visibleTo (./_owned) asks rowsOf which rows of an owned table a person sees: admins every row, managers their own,
// other roles what RIGHTS says (a table they have no right to: only rows they own).
import { createMiddleware } from 'hono/factory'
import { HTTPException } from 'hono/http-exception'
import { eq, getTableColumns, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import * as schema from '../db/schema'
import { RIGHTS, type Right, type TableName } from '../db/roles'
import type { Env, SessionUser } from './_guard'

/** The right of the user's role on a table; null for admins and managers (they are not limited by RIGHTS). */
function rightOf(user: SessionUser, table: string): Right | null | undefined {
  if (user.role === 'admin' || user.role === 'manager') return null
  return (RIGHTS[user.role] as Record<string, Right> | undefined)?.[table]
}

/** 403 unless the user's role may read this table (GET) or change it (any other method). */
export const allow = (table: TableName) =>
  createMiddleware<Env>(async (c, next) => {
    const right = rightOf(c.get('user'), table)
    if (right !== null) {
      if (!right) throw new HTTPException(403, { message: 'your role has no access to this' })
      if (c.req.method !== 'GET' && right.can !== 'write') throw new HTTPException(403, { message: 'your role can only look at this' })
    }
    await next()
  })

const names = new Map<unknown, string>(Object.entries(schema).map(([name, value]) => [value, name]))

/** Filter for the rows of the owned table of `ownerColumn` that this user sees; undefined = every row. */
export function rowsOf(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  if (user.role === 'admin') return undefined
  const table = names.get(ownerColumn.table) ?? ''
  const rows = rightOf(user, table)?.rows ?? 'own'
  if (rows === 'all') return undefined
  if (rows === 'own') return eq(ownerColumn, user.id)
  const assigned = (getTableColumns(ownerColumn.table) as Record<string, SQLiteColumn>)[rows]
  if (!assigned) throw new Error(`app/db/roles.ts: ${table} has no column ${rows}`)
  return eq(assigned, user.id)
}
