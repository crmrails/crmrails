// Ownership rules for tables with an ownerId column (records that belong to one user).
//   .where(and(eq(cars.id, id), visibleTo(c.get('user'), cars.ownerId)))   — in every query
//   await assertVisible(user, contacts, data.contactId, 'contact')           — before saving a link
// Which rows a role sees is app/rights.ts (admins every row, managers their own; a role or table it does not list: none).
// `crmrails check` calls every route as another manager and as each role, and fails when a row reaches someone it may not.
import { and, eq, type SQL } from 'drizzle-orm'
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import type { SessionUser } from './_guard'
import { rowsOf } from './_rights'

/** Filter for "records this user may see", as app/rights.ts says (rowsOf in ./_rights). */
export function visibleTo(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  return rowsOf(user, ownerColumn)
}

export function notFound(what: string): never {
  throw new HTTPException(404, { message: `${what} not found` })
}

/**
 * The row `id` of `table` exists and the user may see it, otherwise 404.
 * Tables without ownerId (shared data) only need to exist. A null/undefined id passes (no link).
 */
export async function assertVisible(user: SessionUser, table: SQLiteTable & { id: SQLiteColumn; ownerId?: SQLiteColumn }, id: number | null | undefined, what: string) {
  if (id == null) return
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.id, id), table.ownerId ? visibleTo(user, table.ownerId) : undefined))
  if (!row) notFound(what)
}
