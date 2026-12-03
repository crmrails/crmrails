// The activity log. Managers see their own actions, admins everyone's.
// ?entity=deal&entityId=5 — the history of one record (record pages).
import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, users } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { query } from './_validate'
import { visibleTo } from './_owned'

export const activityRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', query(z.object({ entity: z.string().optional(), entityId: z.coerce.number().int().optional() })), (c) => {
    const { entity, entityId } = c.req.valid('query')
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
      .where(
        and(
          visibleTo(c.get('user'), activities.userId),
          entity === undefined ? undefined : eq(activities.entity, entity),
          entityId === undefined ? undefined : eq(activities.entityId, entityId),
        ),
      )
      .orderBy(desc(activities.id))
      .limit(200)
      .all()
    return c.json(rows)
  })
