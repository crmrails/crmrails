// The payments ledger (crmrails add payments): charges for payable rows, starting a payment with the active provider,
// pay links, and the one place a status changes from a provider (applyWebhook). Routes: payments.ts (staff),
// pay.ts (pay links, webhooks), <kind>-payments.ts (accounts). crmrails check calls them with a fake provider.
//   The amount always comes from the row (PAYABLE[table].rows), never from a request.
//   A payment becomes paid only in applyWebhook (a verified webhook) or markPaid (staff, manual payments).
import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, inArray, ne, type SQL } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { payments, paymentEvents } from '../db/schema'
import { activeProvider, type WebhookResult } from './_payments'
import { CURRENCY, PAYABLE, type Payable, type PayableRow, type Payment, type Tx } from './_payable'
import { appLink } from './_signin'

const OPEN = ['due', 'pending', 'failed'] as const

/** "2026-12": the month of `now` in APP_TZ, the period of a subscription charge. */
export function monthOf(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: process.env.APP_TZ || 'UTC', year: 'numeric', month: '2-digit' }).format(now).slice(0, 7)
}

const nextMonth = (period: string) => {
  const [y, m] = period.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

export function payableOf(table: string): Payable {
  const p = Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined
  if (!p) throw new HTTPException(400, { message: `${table} cannot be paid for (app/api/_payable.ts)` })
  return p
}

/** Row `id` of a payable table, if `where` (the caller's filter: visibleTo, or an account's link) lets it through; else 404. */
export async function payableRow(table: string, id: number, where: SQL | undefined): Promise<PayableRow> {
  const p = payableOf(table)
  const [row] = await p.rows(and(eq(p.id, id), where))
  if (!row) throw new HTTPException(404, { message: 'not found' })
  return row
}

async function insertCharge(tx: Tx | typeof db, table: string, row: PayableRow, period: string): Promise<Payment | undefined> {
  const p = payableOf(table)
  const values = {
    paidTable: table,
    paidId: row.id,
    period,
    amountCents: row.amountCents,
    currency: CURRENCY,
    ownerId: row.ownerId,
    ...(p.payer && row.payerId != null ? { [p.payer.key]: row.payerId } : {}),
  } as typeof payments.$inferInsert
  const [made] = await tx.insert(payments).values(values).onConflictDoNothing().returning()
  return made
}

/**
 * The charge to pay for a row: its latest one unless refunded (a failed one is tried again), or a new one with the row's
 * amount. A subscription row is charged per month: this month's charge.
 */
export async function chargeFor(table: string, row: PayableRow): Promise<Payment> {
  const p = payableOf(table)
  const period = p.kind === 'subscription' ? monthOf() : ''
  const where = and(eq(payments.paidTable, table), eq(payments.paidId, row.id), eq(payments.period, period), ne(payments.status, 'refunded'))
  const latest = async () => (await db.select().from(payments).where(where).orderBy(desc(payments.id)).limit(1))[0]
  return (await latest()) ?? (await insertCharge(db, table, row, period)) ?? (await latest())!
}

/** A due charge for every active row of a subscription table for `period` (the monthly job); rows charged already are skipped. */
export async function chargeMonth(table: string, period: string) {
  const p = payableOf(table)
  let added = 0
  await db.transaction(async (tx) => {
    for (const row of await p.rows(p.active)) if (await insertCharge(tx, table, row, period)) added++
  })
  return added
}

/** Start paying a charge with the active provider. The payer comes back to returnUrl; that page changes nothing. */
export async function startPayment(payment: Payment, returnUrl: string, { subscription = false } = {}) {
  if (payment.status === 'paid' || payment.status === 'refunded') throw new HTTPException(409, { message: 'this is paid already' })
  const provider = activeProvider()
  const p = payableOf(payment.paidTable)
  const charge = {
    ref: subscription ? `${payment.paidTable}:${payment.paidId}` : String(payment.id),
    amountCents: payment.amountCents,
    currency: payment.currency,
    title: `${p.title} #${payment.paidId}${payment.period ? ` (${payment.period})` : ''}`,
  }
  if (subscription && (p.kind !== 'subscription' || !provider.createSubscription)) {
    throw new HTTPException(409, { message: `${provider.name} keeps no subscriptions here; pay each month instead` })
  }
  const started = subscription ? await provider.createSubscription!(charge, returnUrl) : await provider.createPayment(charge, returnUrl)
  if (provider.name !== 'manual') {
    await db
      .update(payments)
      .set({ status: 'pending', provider: provider.name, providerId: started.paymentId, problem: null })
      .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))
  }
  return { provider: provider.name, redirectUrl: started.redirectUrl }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** A new secret pay link for a charge (an older link stops working). Returns the path; appLink() makes it absolute. */
export async function newPayLink(paymentId: number) {
  const token = randomBytes(24).toString('base64url')
  await db.update(payments).set({ linkHash: hashToken(token) }).where(eq(payments.id, paymentId))
  return `/pay/${token}`
}

export async function paymentByLink(token: string) {
  const [row] = token.length >= 20 ? await db.select().from(payments).where(eq(payments.linkHash, hashToken(token))) : []
  if (!row) throw new HTTPException(404, { message: 'this pay link does not exist' })
  return row
}

/** What a payer sees of a charge: no row text, no ids of other records. */
export function publicCharge(p: Payment) {
  return { id: p.id, title: `${payableOf(p.paidTable).title} #${p.paidId}`, period: p.period, amountCents: p.amountCents, currency: p.currency, status: p.status, refundedCents: p.refundedCents }
}

export const returnUrl = (path: string) => appLink(path)

async function setPaid(tx: Tx, payment: Payment, set: Partial<Payment>) {
  const [done] = await tx
    .update(payments)
    .set({ ...set, status: 'paid', paidAt: new Date(), problem: null })
    .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))
    .returning()
  if (done) await payableOf(done.paidTable).onPaid?.(tx, done)
  return done
}

async function setRefunded(tx: Tx, payment: Payment, refundedCents: number, set: Partial<Payment> = {}) {
  const full = refundedCents >= payment.amountCents
  const [done] = await tx
    .update(payments)
    .set({ ...set, refundedCents, ...(full ? { status: 'refunded' as const } : {}) })
    .where(and(eq(payments.id, payment.id), eq(payments.status, 'paid')))
    .returning()
  if (done && full) await payableOf(done.paidTable).onRefunded?.(tx, done)
  return done
}

/** Staff "Mark paid" for money that came outside the app (bank transfer, cash). */
export async function markPaid(payment: Payment, userId: number) {
  return db.transaction((tx) => setPaid(tx, payment, { provider: 'manual', markedBy: userId }))
}

/** Staff "Mark refunded" for a manual payment given back. Refunds of online payments come from the provider's webhook. */
export async function markRefunded(payment: Payment, userId: number) {
  if (payment.provider !== 'manual') throw new HTTPException(409, { message: `refund it at ${payment.provider}; its webhook records the refund` })
  return db.transaction((tx) => setRefunded(tx, payment, payment.amountCents, { markedBy: userId }))
}

/** The charge a webhook is about: by its ref (a payment id, or "<table>:<id>" of a subscription), else by the provider's id. */
async function paymentOf(tx: Tx, provider: string, r: WebhookResult): Promise<Payment | undefined> {
  const sub = r.ref?.match(/^(\w+):(\d+)$/)
  if (sub && r.status === 'paid') {
    const [, table, id] = sub
    const p = Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined
    if (p?.kind !== 'subscription') return undefined
    // This month of the subscription: its oldest open charge, or a new one for the first month without a charge.
    const [open] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.paidTable, table), eq(payments.paidId, Number(id)), ne(payments.period, ''), inArray(payments.status, [...OPEN])))
      .orderBy(payments.period)
      .limit(1)
    if (open) return open
    const [row] = await p.rows(eq(p.id, Number(id)))
    if (!row) return undefined
    for (let period = monthOf(), i = 0; i < 24; period = nextMonth(period), i++) {
      const made = await insertCharge(tx, table, row, period)
      if (made) return made
    }
    return undefined
  }
  if (r.ref && /^\d+$/.test(r.ref)) return (await tx.select().from(payments).where(eq(payments.id, Number(r.ref))))[0]
  return (await tx.select().from(payments).where(and(eq(payments.provider, provider), eq(payments.providerId, r.paymentId))))[0]
}

/**
 * Record a verified webhook. Each event counts once (payment_events); a paid event must carry the charge's own amount and
 * currency, or the charge stays unpaid with a note in `problem`. Returns what happened, for the log.
 */
export async function applyWebhook(provider: string, r: WebhookResult): Promise<string> {
  return db.transaction(async (tx) => {
    const key = r.eventId ?? `${r.paymentId}:${r.status}:${r.amountCents}`
    const [event] = await tx.insert(paymentEvents).values({ provider, key, outcome: 'received' }).onConflictDoNothing().returning()
    if (!event) return 'duplicate'
    const payment = await paymentOf(tx, provider, r)
    let outcome = 'unknown payment'
    if (payment && r.status === 'paid') {
      if (payment.status === 'paid' || payment.status === 'refunded') outcome = 'paid already'
      else if (r.amountCents !== payment.amountCents || r.currency.toUpperCase() !== payment.currency) {
        const problem = `${provider} reported ${r.amountCents / 100} ${r.currency}, the charge is ${payment.amountCents / 100} ${payment.currency}`
        await tx.update(payments).set({ problem }).where(eq(payments.id, payment.id))
        outcome = 'amount differs'
      } else outcome = (await setPaid(tx, payment, { provider, providerId: r.paymentId })) ? 'paid' : 'not open'
    } else if (payment && r.status === 'failed') {
      // Only the attempt that is still current: an old session expiring does not undo a newer one.
      const [done] = await tx
        .update(payments)
        .set({ status: 'failed' })
        .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending'), eq(payments.providerId, r.paymentId)))
        .returning()
      outcome = done ? 'failed' : 'not current'
    } else if (payment && r.status === 'refunded') {
      outcome = (await setRefunded(tx, payment, Math.max(payment.refundedCents, r.amountCents))) ? 'refunded' : 'not paid'
    }
    await tx.update(paymentEvents).set({ outcome, paymentId: payment?.id ?? null }).where(eq(paymentEvents.id, event.id))
    return outcome
  })
}
