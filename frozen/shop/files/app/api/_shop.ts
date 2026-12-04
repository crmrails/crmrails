// Shop rules in one place. Prices, totals and stock are computed here, on the server, from the database —
// never from what the browser sends. Stock changes only here and in the stock endpoint, each with a stockMoves row.
import { HTTPException } from 'hono/http-exception'
import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, orderItems, orders, products, stockMoves, type OrderStatus } from '../db/schema'
import type { SessionUser } from './_guard'
import { assignMode, pickAssignee } from './_assign'
import { logActivity } from './_crm'
import { sendMail } from './_mail'
import { activeProvider } from './_payments'
import { LANG, LOCALE, t } from '../i18n'

type Order = typeof orders.$inferSelect
export type Customer = { name: string; email: string; phone: string; address: string; comment?: string }

/** SHOP_CURRENCY, default RUB in a Russian app (app/i18n.ts), USD otherwise. */
export const shopCurrency = () => (process.env.SHOP_CURRENCY ?? (LANG === 'ru' ? 'RUB' : 'USD')).toUpperCase()
export const siteUrl = () => (process.env.SITE_URL ?? process.env.APP_URL ?? 'http://localhost:3000').replace(/\/$/, '')

export function hashToken(token: string) {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex')
}

export function formatMoney(cents: number, currency = shopCurrency()) {
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(cents / 100)
}

/** Orders that still need someone (counted for round-robin). */
const activeOrders = inArray(orders.status, ['pending_payment', 'paid', 'shipped'])

/**
 * Place an order in ONE transaction: read prices from the database, take stock with a conditional update
 * (`stock >= qty`, so two buyers can never both get the last unit), write stockMoves, find or create the contact
 * by e-mail. Throws 400 for unknown or inactive products and 409 "only N left of X" when stock is short.
 */
export async function placeOrder(items: { productId: number; qty: number }[], customer: Customer): Promise<{ order: Order; token: string }> {
  const wanted = new Map<number, number>()
  for (const i of items) wanted.set(i.productId, (wanted.get(i.productId) ?? 0) + i.qty)
  const email = customer.email.trim().toLowerCase()
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')
  const provider = activeProvider()
  const result = await db.transaction(async (tx) => {
    const lines: { productId: number; name: string; priceCents: number; qty: number }[] = []
    for (const [productId, qty] of wanted) {
      const [p] = await tx.select().from(products).where(eq(products.id, productId))
      if (!p || !p.active) throw new HTTPException(400, { message: `product ${productId} is not for sale` })
      const [taken] = await tx
        .update(products)
        .set({ stock: sql`${products.stock} - ${qty}` })
        .where(and(eq(products.id, productId), eq(products.active, true), gte(products.stock, qty)))
        .returning({ id: products.id })
      if (!taken) throw new HTTPException(409, { message: `only ${p.stock} left of ${p.name}` })
      lines.push({ productId, name: p.name, priceCents: p.priceCents, qty })
    }
    const [existing] = await tx
      .select({ id: contacts.id, ownerId: contacts.ownerId })
      .from(contacts)
      .where(sql`lower(${contacts.email}) = ${email}`)
      .orderBy(asc(contacts.id))
    const owner = await pickAssignee(assignMode(process.env.SHOP_ASSIGN, 'first-admin'), { ownerColumn: orders.ownerId, openWhere: activeOrders, contactOwnerId: existing?.ownerId })
    const contactId =
      existing?.id ??
      (
        await tx
          .insert(contacts)
          .values({ name: customer.name, email, phone: customer.phone, ownerId: owner.id })
          .returning({ id: contacts.id })
      )[0].id
    const [order] = await tx
      .insert(orders)
      .values({
        ownerId: owner.id,
        contactId,
        totalCents: lines.reduce((sum, l) => sum + l.priceCents * l.qty, 0),
        currency: shopCurrency(),
        tokenHash: hashToken(token),
        provider: provider.name,
        shipName: customer.name,
        shipPhone: customer.phone,
        shipAddress: customer.address,
        comment: customer.comment || null,
      })
      .returning()
    for (const l of lines) {
      await tx.insert(orderItems).values({ orderId: order.id, ...l })
      await tx.insert(stockMoves).values({ productId: l.productId, delta: -l.qty, reason: 'order', orderId: order.id })
    }
    return { order, owner }
  })
  await logActivity(result.owner, 'contact', result.order.contactId, 'updated', `order #${result.order.id} placed: ${formatMoney(result.order.totalCents, result.order.currency)}`)
  return { order: result.order, token }
}

/** Cancel an unpaid or paid order and put its stock back (stockMoves 'cancel'). Other statuses are left alone. */
export async function cancelOrder(order: Order, by: SessionUser | null, why: string) {
  const done = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(orders)
      .set({ status: 'cancelled' })
      .where(and(eq(orders.id, order.id), inArray(orders.status, ['pending_payment', 'paid'])))
      .returning()
    if (!row) return null
    for (const item of await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id))) {
      await tx
        .update(products)
        .set({ stock: sql`${products.stock} + ${item.qty}` })
        .where(eq(products.id, item.productId))
      await tx.insert(stockMoves).values({ productId: item.productId, delta: item.qty, reason: 'cancel', orderId: order.id, createdBy: by?.id ?? null })
    }
    return row
  })
  if (done && by) await logActivity(by, 'contact', order.contactId, 'updated', `order #${order.id} cancelled: ${why}`)
  return done
}

/** Cancel orders unpaid for longer than SHOP_RESERVE_MIN minutes (default 30), so their stock returns. Called at the start of shop requests. */
export async function expireUnpaid(now = new Date()) {
  const minutes = Number(process.env.SHOP_RESERVE_MIN ?? 30)
  const old = await db
    .select()
    .from(orders)
    .where(and(eq(orders.status, 'pending_payment'), lt(orders.createdAt, new Date(now.getTime() - minutes * 60_000))))
  for (const o of old) await cancelOrder(o, null, 'not paid in time')
}

/**
 * Mark an order paid after a verified webhook (or staff "Mark paid" for manual payments). Idempotent: a second call
 * changes nothing. A wrong amount or currency leaves the order unpaid and writes "payment mismatch" to the activity log.
 */
export async function markPaid(order: Order, payment: { paymentId: string; amountCents: number; currency: string }): Promise<Order> {
  const owner = { id: order.ownerId, email: '', name: '', role: 'manager' as const }
  if (order.status !== 'pending_payment') return order
  if (payment.amountCents !== order.totalCents || payment.currency.toUpperCase() !== order.currency.toUpperCase()) {
    await logActivity(owner, 'contact', order.contactId, 'updated', `order #${order.id}: payment mismatch (${payment.amountCents} ${payment.currency} for ${order.totalCents} ${order.currency}, ${payment.paymentId})`)
    return order
  }
  const [row] = await db
    .update(orders)
    .set({ status: 'paid', paidAt: new Date(), paymentId: payment.paymentId })
    .where(and(eq(orders.id, order.id), eq(orders.status, 'pending_payment')))
    .returning()
  if (!row) return order
  await logActivity(owner, 'contact', order.contactId, 'updated', `order #${order.id} paid (${payment.paymentId})`)
  const [contact] = await db.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, order.contactId))
  if (contact?.email) {
    await sendMail({
      to: contact.email,
      subject: t('Order #{id}: payment received', { id: order.id }),
      text: t('Thank you! We received {sum} for order #{id}. We will let you know when it ships.', { sum: formatMoney(order.totalCents, order.currency), id: order.id }),
    })
  }
  return row
}

const NEXT: Partial<Record<OrderStatus, OrderStatus[]>> = {
  pending_payment: ['cancelled'],
  paid: ['shipped', 'cancelled', 'refunded'],
  shipped: ['completed'],
}

/** Staff status changes: paid → shipped → completed; pending_payment|paid → cancelled (stock back); paid → refunded. */
export async function setOrderStatus(order: Order, to: OrderStatus, by: SessionUser): Promise<Order> {
  if (!(NEXT[order.status] ?? []).includes(to)) throw new HTTPException(400, { message: `a ${order.status.replace('_', ' ')} order cannot become ${to}` })
  if (to === 'cancelled') return (await cancelOrder(order, by, 'by staff')) ?? order
  const [row] = await db.update(orders).set({ status: to }).where(eq(orders.id, order.id)).returning()
  await logActivity(by, 'contact', order.contactId, 'updated', `order #${order.id} → ${to}`)
  return row
}
