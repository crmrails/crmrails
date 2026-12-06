import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { activities, users } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { query } from './_validate'
import { visibleTo } from './_crm'
import { forReader } from './_events'

export const activityRoutes = new Hono<Env>()
  .use('*', requireUser)
  // Latest 200 changes; managers see their own actions, admins see everyone's. Parts of a line some people may not read
  // (an amount, an e-mail: onlyFor in ./_events) are shown as the reader's rights allow, not the rights of whoever did it.
  // ?entity=contact&entityId=5 — the history of one record (record pages).
  .get('/', query(z.object({ entity: z.string().optional(), entityId: z.coerce.number().int().optional() })), async (c) => {
    const { entity, entityId } = c.req.valid('query')
    const rows = await db
      .select({
        id: activities.id,
        entity: activities.entity,
        entityId: activities.entityId,
        action: activities.action,
        summary: activities.summary,
        by: activities.userId,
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
    return c.json(rows.map(({ by, ...r }) => ({ ...r, summary: forReader(c.get('user'), r.summary, by) })))
  })
