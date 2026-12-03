// Shared CRM helpers: who may see a record, and the activity log.
import { and, eq, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { activities, companies, contacts } from '../db/schema'
import type { SessionUser } from './_guard'

/** Filter for "records this user may see": admins see all, others only their own. */
export function visibleTo(user: SessionUser, ownerColumn: SQLiteColumn): SQL | undefined {
  return user.role === 'admin' ? undefined : eq(ownerColumn, user.id)
}

export function notFound(what: string): never {
  throw new HTTPException(404, { message: `${what} not found` })
}

/** A linked company must exist and be visible to the user. */
export function assertCompany(user: SessionUser, id: number | null | undefined) {
  if (id == null) return
  const row = db.select({ id: companies.id }).from(companies).where(and(eq(companies.id, id), visibleTo(user, companies.ownerId))).get()
  if (!row) notFound('company')
}

/** A linked contact must exist and be visible to the user. */
export function assertContact(user: SessionUser, id: number | null | undefined) {
  if (id == null) return
  const row = db.select({ id: contacts.id }).from(contacts).where(and(eq(contacts.id, id), visibleTo(user, contacts.ownerId))).get()
  if (!row) notFound('contact')
}

type Entity = (typeof activities.$inferInsert)['entity']
type Action = (typeof activities.$inferInsert)['action']

export function logActivity(user: SessionUser, entity: Entity, entityId: number, action: Action, summary: string) {
  db.insert(activities).values({ userId: user.id, entity, entityId, action, summary }).run()
}
