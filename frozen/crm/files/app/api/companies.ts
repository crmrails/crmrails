import { Hono } from 'hono'
import { z } from 'zod'
import { and, asc, eq, like } from 'drizzle-orm'
import { db } from '../db/client'
import { companies } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { logActivity, notFound, visibleTo } from './_crm'

const input = z.object({
  name: z.string().trim().min(1),
  website: z.string().trim().optional(),
  notes: z.string().optional(),
})

export const companyRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', query(z.object({ q: z.string().optional() })), async (c) => {
    const { q } = c.req.valid('query')
    const rows = await db
      .select()
      .from(companies)
      .where(and(visibleTo(c.get('user'), companies.ownerId), q ? like(companies.name, `%${q}%`) : undefined))
      .orderBy(asc(companies.name))
    return c.json(rows)
  })
  .post('/', body(input), async (c) => {
    const user = c.get('user')
    const [row] = await db.insert(companies).values({ ...c.req.valid('json'), ownerId: user.id }).returning()
    await logActivity(user, 'company', row.id, 'created', row.name)
    return c.json(row)
  })
  // An empty body answers 400; drizzle cannot update a row with no columns.
  .patch('/:id', body(input.partial().refine((d) => Object.keys(d).length > 0, 'nothing to change: send at least one field')), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [row] = await db
      .update(companies)
      .set(c.req.valid('json'))
      .where(and(eq(companies.id, id), visibleTo(user, companies.ownerId)))
      .returning()
    if (!row) notFound('company')
    await logActivity(user, 'company', id, 'updated', row.name)
    return c.json(row)
  })
  .get('/:id', async (c) => {
    const [row] = await db
      .select()
      .from(companies)
      .where(and(eq(companies.id, Number(c.req.param('id'))), visibleTo(c.get('user'), companies.ownerId)))
    if (!row) notFound('company')
    return c.json(row)
  })
  .delete('/:id', async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [row] = await db
      .delete(companies)
      .where(and(eq(companies.id, id), visibleTo(user, companies.ownerId)))
      .returning()
    if (!row) notFound('company')
    await logActivity(user, 'company', id, 'deleted', row.name)
    return c.json({ ok: true })
  })
