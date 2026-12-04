// Payments for staff (crmrails add payments): the charges of the rows they may see, paying online, pay links,
// and "Mark paid" for money that came outside the app. Every query keeps visibleTo(user, payments.ownerId).
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, count, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { payments } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body, query } from './_validate'
import { notFound, visibleTo } from './_owned'
import { activeProvider } from './_payments'
import { chargeFor, markPaid, markRefunded, newPayLink, payableOf, payableRow, returnUrl, startPayment } from './_billing'

const STATUS = ['due', 'pending', 'paid', 'failed', 'refunded'] as const
const listQuery = z.object({
  table: z.string().max(60).optional(),
  rowId: z.coerce.number().int().optional(),
  status: z.enum(STATUS).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})
const rowInput = z.object({ table: z.string().min(1).max(60), id: z.number().int() })

/** Charge `id`, if this user may see it; else 404. */
function visiblePayment(user: SessionUser, id: number) {
  const row = db.select().from(payments).where(and(eq(payments.id, id), visibleTo(user, payments.ownerId))).get()
  if (!row) notFound('payment')
  return row
}

/** The paid row, if this user may see it. */
const rowFor = (user: SessionUser, table: string, id: number) => payableRow(table, id, visibleTo(user, payableOf(table).owner))

export const paymentRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', query(listQuery), (c) => {
    const f = c.req.valid('query')
    const where = and(
      visibleTo(c.get('user'), payments.ownerId),
      f.table === undefined ? undefined : eq(payments.paidTable, f.table),
      f.rowId === undefined ? undefined : eq(payments.paidId, f.rowId),
      f.status === undefined ? undefined : eq(payments.status, f.status),
    )
    const rows = db.select().from(payments).where(where).orderBy(desc(payments.id)).limit(f.limit).offset(f.offset).all()
    const total = db.select({ n: count() }).from(payments).where(where).get()?.n ?? 0
    return c.json({ rows, total })
  })
  // Which provider takes payments now, for the buttons on the pages.
  .get('/setup', (c) => {
    const p = activeProvider()
    return c.json({ provider: p.name, online: p.name !== 'manual', subscriptions: !!p.createSubscription })
  })
  .get('/:id', (c) => c.json(visiblePayment(c.get('user'), Number(c.req.param('id')))))
  // The charge of a row (made with the row's amount if there is none); a subscription row: this month's.
  .post('/charge', body(rowInput), (c) => {
    const { table, id } = c.req.valid('json')
    return c.json(chargeFor(table, rowFor(c.get('user'), table, id)))
  })
  // Pay a charge online now (at the desk, or for the payer); answers where to send the browser.
  .post('/:id/pay', async (c) => {
    const payment = visiblePayment(c.get('user'), Number(c.req.param('id')))
    return c.json(await startPayment(payment, returnUrl(`/${payment.paidTable}/${payment.paidId}`)))
  })
  // A card subscription at the provider for a subscription row: it pays each month's charge by itself.
  .post('/subscribe', body(rowInput), async (c) => {
    const { table, id } = c.req.valid('json')
    const payment = chargeFor(table, rowFor(c.get('user'), table, id))
    return c.json(await startPayment(payment, returnUrl(`/${table}/${id}`), { subscription: true }))
  })
  // A secret link anyone can pay by (an invoice sent by e-mail); a new one replaces the old.
  .post('/:id/link', (c) => {
    const payment = visiblePayment(c.get('user'), Number(c.req.param('id')))
    if (payment.status === 'paid' || payment.status === 'refunded') throw new HTTPException(409, { message: 'this is paid already' })
    return c.json({ link: returnUrl(newPayLink(payment.id)) })
  })
  .post('/:id/mark-paid', (c) => {
    const user = c.get('user')
    const payment = visiblePayment(user, Number(c.req.param('id')))
    const done = markPaid(payment, user.id)
    if (!done) throw new HTTPException(409, { message: 'this is paid already' })
    return c.json(done)
  })
  .post('/:id/mark-refunded', (c) => {
    const user = c.get('user')
    const payment = visiblePayment(user, Number(c.req.param('id')))
    const done = markRefunded(payment, user.id)
    if (!done) throw new HTTPException(409, { message: 'only a paid payment can be refunded' })
    return c.json(done)
  })
