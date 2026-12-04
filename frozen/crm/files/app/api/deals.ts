import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, getTableColumns } from 'drizzle-orm'
import { db } from '../db/client'
import { companies, contacts, deals, DEAL_STAGES } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { assertCompany, assertContact, logActivity, notFound, visibleTo } from './_crm'

const input = z.object({
  title: z.string().trim().min(1),
  amountCents: z.number().int().min(0).default(0),
  stage: z.enum(DEAL_STAGES).default('lead'),
  contactId: z.number().int().nullable().optional(),
  companyId: z.number().int().nullable().optional(),
})

export const dealRoutes = new Hono<Env>()
  .use('*', requireUser)
  // ?contactId= / ?companyId= — deals of one contact or company (record pages).
  .get('/', query(z.object({ contactId: z.coerce.number().int().optional(), companyId: z.coerce.number().int().optional() })), async (c) => {
    const { contactId, companyId } = c.req.valid('query')
    const rows = await db
      .select({ ...getTableColumns(deals), contactName: contacts.name, companyName: companies.name })
      .from(deals)
      .leftJoin(contacts, and(eq(contacts.id, deals.contactId), visibleTo(c.get('user'), contacts.ownerId)))
      .leftJoin(companies, and(eq(companies.id, deals.companyId), visibleTo(c.get('user'), companies.ownerId)))
      .where(
        and(
          visibleTo(c.get('user'), deals.ownerId),
          contactId === undefined ? undefined : eq(deals.contactId, contactId),
          companyId === undefined ? undefined : eq(deals.companyId, companyId),
        ),
      )
      .orderBy(desc(deals.updatedAt))
    return c.json(rows)
  })
  .post('/', body(input), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
    await assertContact(user, data.contactId)
    await assertCompany(user, data.companyId)
    const [row] = await db.insert(deals).values({ ...data, ownerId: user.id }).returning()
    await logActivity(user, 'deal', row.id, 'created', row.title)
    return c.json(row)
  })
  // An empty body answers 400; drizzle cannot update a row with no columns.
  .patch('/:id', body(input.partial().refine((d) => Object.keys(d).length > 0, 'nothing to change: send at least one field')), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const data = c.req.valid('json')
    await assertContact(user, data.contactId)
    await assertCompany(user, data.companyId)
    const [before] = await db.select({ stage: deals.stage }).from(deals).where(and(eq(deals.id, id), visibleTo(user, deals.ownerId)))
    if (!before) notFound('deal')
    const [row] = await db.update(deals).set(data).where(eq(deals.id, id)).returning()
    const moved = data.stage && data.stage !== before.stage ? ` → ${data.stage}` : ''
    await logActivity(user, 'deal', id, 'updated', `${row.title}${moved}`)
    return c.json(row)
  })
  .delete('/:id', async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [row] = await db
      .delete(deals)
      .where(and(eq(deals.id, id), visibleTo(user, deals.ownerId)))
      .returning()
    if (!row) notFound('deal')
    await logActivity(user, 'deal', id, 'deleted', row.title)
    return c.json({ ok: true })
  })
