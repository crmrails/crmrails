import { Hono } from 'hono'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, users } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { visibleTo } from './_crm'

export const activityRoutes = new Hono<Env>()
  .use('*', requireUser)
  // Latest 200 changes; managers see their own actions, admins see everyone's.
  .get('/', (c) => {
    const rows = db
      .select({
        id: activities.id,
        entity: activities.entity,
        entityId: activities.entityId,
        action: activities.action,
        summary: activities.summary,
        createdAt: activities.createdAt,
        userName: users.name,
      })
      .from(activities)
      .innerJoin(users, eq(users.id, activities.userId))
      .where(visibleTo(c.get('user'), activities.userId))
      .orderBy(desc(activities.id))
      .limit(200)
      .all()
    return c.json(rows)
  })
