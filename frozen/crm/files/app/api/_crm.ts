// Shared CRM helpers: who may see a record, links between records, and the activity log.
import type { SessionUser } from './_guard'
import { db } from '../db/client'
import { activities, companies, contacts } from '../db/schema'
import { assertVisible } from './_owned'

export { visibleTo, notFound, assertVisible } from './_owned'

/** A linked company must exist and be visible to the user. */
export async function assertCompany(user: SessionUser, id: number | null | undefined) {
  await assertVisible(user, companies, id, 'company')
}

/** A linked contact must exist and be visible to the user. */
export async function assertContact(user: SessionUser, id: number | null | undefined) {
  await assertVisible(user, contacts, id, 'contact')
}

type Action = (typeof activities.$inferInsert)['action']

/** entity: the singular name of what changed — 'contact', 'deal', 'car'… */
export async function logActivity(user: SessionUser, entity: string, entityId: number, action: Action, summary: string) {
  await db.insert(activities).values({ userId: user.id, entity, entityId, action, summary })
}
