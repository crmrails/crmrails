// The activity log: logActivity(user, 'car', row.id, 'updated', 'Lada → sold') after a change.
import { db } from '../db/client'
import { activities } from '../db/schema'
import type { SessionUser } from './_guard'

type Action = (typeof activities.$inferInsert)['action']

export function logActivity(user: Pick<SessionUser, 'id'>, entity: string, entityId: number, action: Action, summary: string) {
  db.insert(activities).values({ userId: user.id, entity, entityId, action, summary }).run()
}
