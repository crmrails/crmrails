// Ownership rules for tables with an ownerId column (records that belong to one user).
//   .where(and(eq(cars.id, id), visibleTo(c.get('user'), cars.ownerId)))   — in every query
//   await assertVisible(user, contacts, data.contactId, 'contact')           — before saving a link
// Admins see everything; everyone else only their own rows. `crmrails check` calls every route as
// another manager and fails when one of A's rows reaches B.
import { and, eq, type SQL } from 'drizzle-orm'
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import type { SessionUser } from './_guard'

/** Filter for "records this user may see": admins see all, others only their own. */
export function visibleTo(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  return user.role === 'admin' ? undefined : eq(ownerColumn, user.id)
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
