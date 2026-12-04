// Staff side of customer requests: the owner of the contact (or an admin) sees and moves them.
import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, getTableColumns } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, requests, REQUEST_STATUSES } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body } from './_validate'
import { logActivity, notFound, visibleTo } from './_crm'

const visibleRow = (user: SessionUser, id: number) => and(eq(requests.id, id), visibleTo(user, requests.ownerId))

export const requestRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', async (c) => {
    const rows = await db
      .select({ ...getTableColumns(requests), contactName: contacts.name })
      .from(requests)
      .innerJoin(contacts, eq(contacts.id, requests.contactId))
      .where(visibleTo(c.get('user'), requests.ownerId))
      .orderBy(desc(requests.id))
    return c.json(rows)
  })
  .get('/:id', async (c) => {
    const [row] = await db.select().from(requests).where(visibleRow(c.get('user'), Number(c.req.param('id'))))
    if (!row) notFound('request')
    return c.json(row)
  })
  .patch('/:id', body(z.object({ status: z.enum(REQUEST_STATUSES) })), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [row] = await db.update(requests).set(c.req.valid('json')).where(visibleRow(user, id)).returning()
    if (!row) notFound('request')
    await logActivity(user, 'request', id, 'updated', `${row.title} → ${row.status}`)
    return c.json(row)
  })
