// Organization and ownership rules. Every table of business data has orgId (the organization it belongs to).
//   .where(and(eq(cars.id, id), visibleTo(c.get('user'), cars.ownerId)))   — owned rows (ownerId)
//   .where(inOrg(c.get('user'), tools.orgId))                               — shared rows (no ownerId)
//   await assertVisible(user, contacts, data.contactId, 'contact')           — before saving a link
// The organization comes first: nobody, an admin included, sees another organization's rows. Inside it, app/rights.ts
// says which rows a role sees (admins every owned row, managers their own). orgId is set from c.get('user').orgId, never from the request body.
// `crmrails check` calls every route as users of another organization and as another manager, and fails on a leak.
import { and, eq, getTableColumns, getTableName, type SQL } from 'drizzle-orm'
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import type { SessionUser } from './_guard'
import { rowsOf } from './_rights'

/** Filter for "rows of this user's organization". */
export function inOrg(user: SessionUser, orgColumn: SQLiteColumn): SQL {
  return eq(orgColumn, user.orgId)
}

/** The orgId column of the table that `column` belongs to. */
function orgColumnOf(column: SQLiteColumn): SQLiteColumn {
  const org = (getTableColumns(column.table) as Record<string, SQLiteColumn>).orgId
  if (!org) throw new Error(`table ${getTableName(column.table)} has no orgId column; every table of business data needs one`)
  return org
}

/** Filter for "owned rows this user may see": their organization, then what app/rights.ts gives the role. */
export function visibleTo(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  return and(inOrg(user, orgColumnOf(ownerColumn)), rowsOf(user, ownerColumn))
}

export function notFound(what: string): never {
  throw new HTTPException(404, { message: `${what} not found` })
}

/**
 * The row `id` of `table` exists and the user may see it, otherwise 404.
 * Owned tables (ownerId) use visibleTo; shared tables only need to be in the user's organization. A null/undefined id passes (no link).
 */
export async function assertVisible(user: SessionUser, table: SQLiteTable & { id: SQLiteColumn; ownerId?: SQLiteColumn; orgId: SQLiteColumn }, id: number | null | undefined, what: string) {
  if (id == null) return
  const [row] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(eq(table.id, id), table.ownerId ? visibleTo(user, table.ownerId) : inOrg(user, table.orgId)))
  if (!row) notFound(what)
}
