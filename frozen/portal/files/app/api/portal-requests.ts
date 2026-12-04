// crmrails:portal — what a signed-in customer sees: only their own requests.
// Every query uses mine(account, requests.contactId); contactId always comes from the session.
import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, requests } from '../db/schema'
import { rateLimit } from './_guard'
import { body } from './_validate'
import { notFound } from './_owned'
import { mine, requirePortal, type PortalEnv } from './_portal'

const fields = { id: requests.id, title: requests.title, body: requests.body, status: requests.status, createdAt: requests.createdAt, updatedAt: requests.updatedAt }

export const portalRequestRoutes = new Hono<PortalEnv>()
  .use('*', requirePortal)
  .get('/', async (c) => {
    const rows = await db.select(fields).from(requests).where(mine(c.get('account'), requests.contactId)).orderBy(desc(requests.id))
    return c.json(rows)
  })
  .get('/:id', async (c) => {
    const [row] = await db
      .select(fields)
      .from(requests)
      .where(and(eq(requests.id, Number(c.req.param('id'))), mine(c.get('account'), requests.contactId)))
    if (!row) notFound('request')
    return c.json(row)
  })
  .post('/', rateLimit({ max: 20, windowSec: 3600 }), body(z.object({ title: z.string().trim().min(1).max(200), body: z.string().trim().max(5000).optional() })), async (c) => {
    const account = c.get('account')
    const { title, body: text } = c.req.valid('json')
    // The request goes to whoever owns the customer's contact record.
    const [contact] = await db.select({ ownerId: contacts.ownerId }).from(contacts).where(eq(contacts.id, account.contactId))
    if (!contact) notFound('contact')
    const [row] = await db
      .insert(requests)
      .values({ title, body: text || null, contactId: account.contactId, ownerId: contact.ownerId })
      .returning(fields)
    return c.json(row)
  })
