// The last deliveries of every incoming webhook (crmrails add hook), newest first: admins only (page /#/hook-log).
// ?source=typeform narrows it to one webhook.
import { Hono } from 'hono'
import { z } from 'zod'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { hookDeliveries } from '../db/schema'
import { requireRole, type Env } from './_guard'
import { query } from './_validate'

export const hookLogRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .get('/', query(z.object({ source: z.string().max(60).optional() })), (c) => {
    const { source } = c.req.valid('query')
    const rows = db
      .select()
      .from(hookDeliveries)
      .where(source ? eq(hookDeliveries.source, source) : undefined)
      .orderBy(desc(hookDeliveries.id))
      .limit(200)
      .all()
    return c.json(rows)
  })
