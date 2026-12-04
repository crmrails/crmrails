// Who gets a new record that nobody on the team created (a web-form lead, a ticket, an order).
//   const owner = await pickAssignee(assignMode(process.env.FORM_ASSIGN, 'first-admin'), { orgId: org.id, ownerColumn: leads.ownerId })
// Only people of organization orgId are picked. Modes:
//   first-admin   — the organization's first admin (lowest id).
//   round-robin   — the manager with the fewest open rows (counted by ownerColumn, rows matching openWhere);
//                   ties go to the lowest id. When there are no managers, the admins share the work.
//   contact-owner — the owner of the customer's contact; round-robin when there is none.
import { and, asc, count, eq, inArray, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db, type Tx } from '../db/client'
import { users } from '../db/schema'
import type { SessionUser } from './_guard'

export const ASSIGN_MODES = ['first-admin', 'round-robin', 'contact-owner'] as const
export type AssignMode = (typeof ASSIGN_MODES)[number]

/** The mode from an env value, or the fallback when it is empty or unknown. */
export function assignMode(value: string | undefined, fallback: AssignMode): AssignMode {
  return (ASSIGN_MODES as readonly string[]).includes(value ?? '') ? (value as AssignMode) : fallback
}

const person = { id: users.id, email: users.email, name: users.name, role: users.role, orgId: users.orgId }

export async function pickAssignee(
  mode: AssignMode,
  { orgId, ownerColumn, openWhere, contactOwnerId, candidates, tx = db }: { orgId: number; ownerColumn: SQLiteColumn; openWhere?: SQL; contactOwnerId?: number | null; candidates?: SessionUser[]; tx?: Tx | typeof db },
): Promise<SessionUser> {
  const inOrg = eq(users.orgId, orgId)
  if (mode === 'contact-owner' && contactOwnerId != null) {
    const [owner] = await tx.select(person).from(users).where(and(inOrg, eq(users.id, contactOwnerId)))
    if (owner) return owner
  }
  if (mode === 'first-admin') {
    const [admin] = await tx.select(person).from(users).where(and(inOrg, eq(users.role, 'admin'))).orderBy(asc(users.id)).limit(1)
    if (admin) return admin
  }
  let pool = (candidates ?? (await tx.select(person).from(users).where(and(inOrg, eq(users.role, 'manager'))).orderBy(asc(users.id)))).filter((u) => u.orgId === orgId)
  if (!pool.length) pool = await tx.select(person).from(users).where(inOrg).orderBy(asc(users.id))
  if (!pool.length) throw new HTTPException(503, { message: 'nobody can take this yet: the organization has no people' })
  pool = [...pool].sort((a, b) => a.id - b.id)
  const open = new Map(
    (
      await tx
        .select({ ownerId: ownerColumn, n: count() })
        .from(ownerColumn.table)
        .where(and(inArray(ownerColumn, pool.map((u) => u.id)), openWhere))
        .groupBy(ownerColumn)
    ).map((r) => [Number(r.ownerId), r.n]),
  )
  return pool.reduce((best, u) => ((open.get(u.id) ?? 0) < (open.get(best.id) ?? 0) ? u : best))
}
