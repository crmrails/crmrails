// The activity log of the user's organization: logActivity(user, 'car', row.id, 'updated', 'Lada → sold') after a change.
import { db } from '../db/client'
import { activities } from '../db/schema'
import type { SessionUser } from './_guard'

type Action = (typeof activities.$inferInsert)['action']

export function logActivity(user: Pick<SessionUser, 'id' | 'orgId'>, entity: string, entityId: number, action: Action, summary: string) {
  db.insert(activities).values({ userId: user.id, orgId: user.orgId, entity, entityId, action, summary }).run()
}
