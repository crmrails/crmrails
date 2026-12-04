// Staff side of orders. ownerId is the manager handling the order: every query keeps visibleTo(user, orders.ownerId).
// Refunds are made in the payment provider's dashboard; "refunded" here only records it.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, desc, eq, getTableColumns } from 'drizzle-orm'
import { db } from '../db/client'
import { ORDER_STATUSES, contacts, orderItems, orders } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body, query } from './_validate'
import { notFound, visibleTo } from './_crm'
import { expireUnpaid, markPaid, setOrderStatus } from './_shop'

async function visibleOrder(user: SessionUser, id: number) {
  const [row] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, id), visibleTo(user, orders.ownerId)))
  if (!row) notFound('order')
  return row
}

export const orderRoutes = new Hono<Env>()
  .use('*', requireUser)
  .use('*', async (_c, next) => {
    await expireUnpaid()
    await next()
  })
  .get('/', query(z.object({ status: z.enum(ORDER_STATUSES).optional(), contactId: z.coerce.number().int().optional() })), async (c) => {
    const { status, contactId } = c.req.valid('query')
    const rows = await db
      .select({ ...getTableColumns(orders), contactName: contacts.name })
      .from(orders)
      .innerJoin(contacts, eq(contacts.id, orders.contactId))
      .where(and(visibleTo(c.get('user'), orders.ownerId), status ? eq(orders.status, status) : undefined, contactId === undefined ? undefined : eq(orders.contactId, contactId)))
      .orderBy(desc(orders.id))
      .limit(500)
    return c.json(rows.map(({ tokenHash: _t, ...o }) => o))
  })
  .get('/:id', async (c) => {
    const { tokenHash: _t, ...order } = await visibleOrder(c.get('user'), Number(c.req.param('id')))
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id))
    const [contact] = await db.select({ id: contacts.id, name: contacts.name, email: contacts.email, phone: contacts.phone }).from(contacts).where(eq(contacts.id, order.contactId))
    return c.json({ ...order, items, contact })
  })
  .patch('/:id/status', body(z.object({ status: z.enum(ORDER_STATUSES) })), async (c) => {
    const user = c.get('user')
    const order = await visibleOrder(user, Number(c.req.param('id')))
    const { tokenHash: _t, ...row } = await setOrderStatus(order, c.req.valid('json').status, user)
    return c.json(row)
  })
  // Manual payments only (bank transfer, cash): online payments are marked paid by the provider's webhook.
  .post('/:id/mark-paid', async (c) => {
    const order = await visibleOrder(c.get('user'), Number(c.req.param('id')))
    if (order.provider !== 'manual') throw new HTTPException(400, { message: `this order is paid through ${order.provider}; its webhook marks it paid` })
    const { tokenHash: _t, ...row } = await markPaid(order, { paymentId: `manual-${order.id}`, amountCents: order.totalCents, currency: order.currency })
    return c.json(row)
  })
