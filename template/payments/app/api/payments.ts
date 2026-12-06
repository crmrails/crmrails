// Payments for staff (crmrails add payments): the charges of the rows they may see, paying online, pay links,
// and "Mark paid" for money that came outside the app (written to the Activity log with who did it). Every query keeps visibleTo(user, payments.ownerId) and
// ofVisibleRows(user): a charge goes with its row, so whoever no longer sees the row (handed to someone else) loses its charges.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, count, desc, eq, inArray, or, sql, notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { payments } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body, query } from './_validate'
import { notFound, visibleTo } from './_owned'
import { activeProvider } from './_payments'
import { PAYABLE } from './_payable'
import { chargeFor, markPaid, markRefunded, newPayLink, payableOf, payableRow, returnUrl, startPayment } from './_billing'
import { amount, logEvent, onlyFor } from './_events'
import { t } from '../i18n'
import { allow, rightOf } from './_rights'

const STATUS = ['due', 'pending', 'paid', 'failed', 'refunded'] as const
const listQuery = z.object({
  table: z.string().max(60).optional(),
  rowId: z.coerce.number().int().optional(),
  status: z.enum(STATUS).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})
const rowInput = z.object({ table: z.string().min(1).max(60), id: z.number().int() })

/**
 * Charges whose paid row this user may see (whatever the row's status: a paid invoice too). A role that sees every payment
 * (rows: 'all' on payments in app/rights.ts: admins) also sees the charges whose row is gone, to find and refund them.
 */
function ofVisibleRows(user: SessionUser) {
  const parts = Object.entries(PAYABLE).map(([table, p]) => and(eq(payments.paidTable, table), inArray(payments.paidId, db.select({ id: p.id }).from(p.id.table).where(visibleTo(user, p.owner)))))
  if (rightOf(user.role, 'payments')?.rows === 'all') parts.push(rowGone())
  return parts.length ? or(...parts) : sql`1 = 0`
}

/** Charges whose paid row no longer exists, or whose table is no longer in PAYABLE. */
function rowGone() {
  const tables = Object.entries(PAYABLE)
  return or(tables.length ? notInArray(payments.paidTable, tables.map(([table]) => table)) : sql`1 = 1`, ...tables.map(([table, p]) => and(eq(payments.paidTable, table), notInArray(payments.paidId, db.select({ id: p.id }).from(p.id.table)))))
}

/** Each charge with rowGone: true when the row it was for is gone (only a role that sees every payment gets those). */
async function markGone<T extends { id: number }>(rows: T[]) {
  const gone = new Set(rows.length ? (await db.select({ id: payments.id }).from(payments).where(and(inArray(payments.id, rows.map((r) => r.id)), rowGone()))).map((r) => r.id) : [])
  return rows.map((r) => ({ ...r, rowGone: gone.has(r.id) }))
}

/** Charge `id`, if this user may see it and the row it is for; else 404. */
async function visiblePayment(user: SessionUser, id: number) {
  const [row] = await db.select().from(payments).where(and(eq(payments.id, id), visibleTo(user, payments.ownerId), ofVisibleRows(user)))
  if (!row) notFound('payment')
  return (await markGone([row]))[0]!
}

/** Charge `id` to pay, link or mark paid: as visiblePayment, and 409 when the row it was for is gone (it can be refunded). */
async function livePayment(user: SessionUser, id: number) {
  const payment = await visiblePayment(user, id)
  if (payment.rowGone) throw new HTTPException(409, { message: 'the row this charge was for is gone' })
  return payment
}

/** The paid row, if this user may see it. */
const rowFor = (user: SessionUser, table: string, id: number) => payableRow(table, id, visibleTo(user, payableOf(table).owner))

/** The Activity line of a payment: the amount only for readers app/rights.ts lets see it (onlyFor in ./_events). */
function paidLine(p: { amountCents: number; currency: string; paidTable: string; paidId: number; period: string }, refunded = false) {
  const what = paidWhat(p)
  const sum = amount(p.amountCents, p.currency)
  return refunded
    ? onlyFor('payments.amountCents', t('Payment refunded: {amount} for {what}', { amount: sum, what }), t('Payment refunded for {what}', { what }))
    : onlyFor('payments.amountCents', t('Payment recorded: {amount} for {what}', { amount: sum, what }), t('Payment recorded for {what}', { what }))
}
/** What a charge was for, as people read it: 'Fees #3, 2026-05'. */
const paidWhat = (p: { paidTable: string; paidId: number; period: string }) => `${t(p.paidTable.charAt(0).toUpperCase() + p.paidTable.slice(1))} #${p.paidId}${p.period ? `, ${p.period}` : ''}`

export const paymentRoutes = new Hono<Env>()
  // app/rights.ts: a role without payments (or with read only) gets 403 on what it may not do: charge, pay, mark paid.
  .use('*', requireUser, allow('payments'))
  .get('/', query(listQuery), async (c) => {
    const f = c.req.valid('query')
    const where = and(
      visibleTo(c.get('user'), payments.ownerId),
      ofVisibleRows(c.get('user')),
      f.table === undefined ? undefined : eq(payments.paidTable, f.table),
      f.rowId === undefined ? undefined : eq(payments.paidId, f.rowId),
      f.status === undefined ? undefined : eq(payments.status, f.status),
    )
    const rows = await db.select().from(payments).where(where).orderBy(desc(payments.id)).limit(f.limit).offset(f.offset)
    const [{ total }] = await db.select({ total: count() }).from(payments).where(where)
    return c.json({ rows: await markGone(rows), total })
  })
  // Which provider takes payments now, for the buttons on the pages.
  .get('/setup', (c) => {
    const p = activeProvider()
    return c.json({ provider: p.name, online: p.name !== 'manual', subscriptions: !!p.createSubscription })
  })
  .get('/:id', async (c) => c.json(await visiblePayment(c.get('user'), Number(c.req.param('id')))))
  // The charge of a row (made with the row's amount if there is none); a subscription row: this month's.
  .post('/charge', body(rowInput), async (c) => {
    const { table, id } = c.req.valid('json')
    return c.json(await chargeFor(table, await rowFor(c.get('user'), table, id)))
  })
  // Pay a charge online now (at the desk, or for the payer); answers where to send the browser.
  .post('/:id/pay', async (c) => {
    const payment = await livePayment(c.get('user'), Number(c.req.param('id')))
    return c.json(await startPayment(payment, returnUrl(`/${payment.paidTable}/${payment.paidId}`)))
  })
  // A card subscription at the provider for a subscription row: it pays each month's charge by itself.
  .post('/subscribe', body(rowInput), async (c) => {
    const { table, id } = c.req.valid('json')
    const payment = await chargeFor(table, await rowFor(c.get('user'), table, id))
    return c.json(await startPayment(payment, returnUrl(`/${table}/${id}`), { subscription: true }))
  })
  // A secret link anyone can pay by (an invoice sent by e-mail); a new one replaces the old.
  .post('/:id/link', async (c) => {
    const payment = await livePayment(c.get('user'), Number(c.req.param('id')))
    if (payment.status === 'paid' || payment.status === 'refunded') throw new HTTPException(409, { message: 'this is paid already' })
    return c.json({ link: returnUrl(await newPayLink(payment.id)) })
  })
  .post('/:id/mark-paid', async (c) => {
    const user = c.get('user')
    const payment = await livePayment(user, Number(c.req.param('id')))
    const done = await markPaid(payment, user.id)
    if (!done) throw new HTTPException(409, { message: 'this is paid already' })
    await logEvent(user, 'payment', done.id, 'updated', paidLine(done))
    return c.json(done)
  })
  .post('/:id/mark-refunded', async (c) => {
    const user = c.get('user')
    const payment = await visiblePayment(user, Number(c.req.param('id')))
    const done = await markRefunded(payment, user.id)
    if (!done) throw new HTTPException(409, { message: 'only a paid payment can be refunded' })
    await logEvent(user, 'payment', done.id, 'updated', paidLine(done, true))
    return c.json(done)
  })
