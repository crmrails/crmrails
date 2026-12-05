// Tax rates (crmrails add invoices): shared data, every signed-in user reads; app/rights.ts says who adds and changes them
// (admins); only the person who added a rate or an admin changes it. A line keeps a copy of its rate, so changing or
// switching off a rate changes no document already made.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { taxRates } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body } from './_validate'
import { notFound } from './_owned'
import { allow } from './_rights'
import { toBp } from './_invoice-math'

const input = z.object({
  name: z.string().trim().min(1).max(60),
  // 20 = 20 %; 7.5 = 7.5 %
  percent: z.number().min(0).max(100),
  inclusive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  active: z.boolean().optional(),
})

/** The rate, if it exists and this user may change it (who added it, or an admin). */
async function editable(user: SessionUser, id: number) {
  const [row] = await db.select().from(taxRates).where(eq(taxRates.id, id))
  if (!row) notFound('tax rate')
  if (user.role !== 'admin' && row.createdBy !== user.id) throw new HTTPException(403, { message: 'only the person who added it or an admin can change this' })
  return row
}

const valuesOf = ({ percent, ...rest }: Partial<z.infer<typeof input>>) => ({ ...rest, ...(percent === undefined ? {} : { rateBp: toBp(percent) }) })

export const taxRateRoutes = new Hono<Env>()
  .use('*', requireUser, allow('taxRates'))
  .get('/', async (c) => c.json(await db.select().from(taxRates).orderBy(asc(taxRates.rateBp), asc(taxRates.id))))
  .post('/', body(input), async (c) => {
    const v = c.req.valid('json')
    const row = await db.transaction(async (tx) => {
      // One default rate: a new default takes the place of the old one.
      if (v.isDefault) await tx.update(taxRates).set({ isDefault: false }).where(eq(taxRates.isDefault, true))
      const values = { name: v.name, rateBp: toBp(v.percent), inclusive: v.inclusive ?? false, isDefault: v.isDefault ?? false, active: v.active ?? true, createdBy: c.get('user').id }
      return (await tx.insert(taxRates).values(values).returning())[0]
    })
    return c.json(row)
  })
  .patch('/:id', body(input.partial()), async (c) => {
    const data = valuesOf(c.req.valid('json'))
    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })
    const before = await editable(c.get('user'), Number(c.req.param('id')))
    const row = await db.transaction(async (tx) => {
      if (data.isDefault) await tx.update(taxRates).set({ isDefault: false }).where(eq(taxRates.isDefault, true))
      return (await tx.update(taxRates).set(data).where(eq(taxRates.id, before.id)).returning())[0]
    })
    return c.json(row)
  })
  .delete('/:id', async (c) => {
    const before = await editable(c.get('user'), Number(c.req.param('id')))
    await db.delete(taxRates).where(eq(taxRates.id, before.id))
    return c.json({ ok: true })
  })
