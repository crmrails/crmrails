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
export function payableRow(table: string, id: number, where: SQL | undefined): PayableRow {
  const p = payableOf(table)
  const row = p.rows(and(eq(p.id, id), where))[0]
  if (!row) throw new HTTPException(404, { message: 'not found' })
  return row
}

function insertCharge(tx: Tx | typeof db, table: string, row: PayableRow, period: string) {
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
  return tx.insert(payments).values(values).onConflictDoNothing().returning().get()
}

/**
 * The charge to pay for a row: its latest one unless refunded (a failed one is tried again), or a new one with the row's
 * amount. A subscription row is charged per month: this month's charge.
 */
export function chargeFor(table: string, row: PayableRow): Payment {
  const p = payableOf(table)
  const period = p.kind === 'subscription' ? monthOf() : ''
  const where = and(eq(payments.paidTable, table), eq(payments.paidId, row.id), eq(payments.period, period), ne(payments.status, 'refunded'))
  const found = db.select().from(payments).where(where).orderBy(desc(payments.id)).get()
  return found ?? insertCharge(db, table, row, period) ?? db.select().from(payments).where(where).orderBy(desc(payments.id)).get()!
}

/** A due charge for every active row of a subscription table for `period` (the monthly job); rows charged already are skipped. */
export function chargeMonth(table: string, period: string) {
  const p = payableOf(table)
  let added = 0
  db.transaction((tx) => {
    for (const row of p.rows(p.active)) if (insertCharge(tx, table, row, period)) added++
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
    db.update(payments)
      .set({ status: 'pending', provider: provider.name, providerId: started.paymentId, problem: null })
      .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))
      .run()
  }
  return { provider: provider.name, redirectUrl: started.redirectUrl }
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** A new secret pay link for a charge (an older link stops working). Returns the path; appLink() makes it absolute. */
export function newPayLink(paymentId: number) {
  const token = randomBytes(24).toString('base64url')
  db.update(payments).set({ linkHash: hashToken(token) }).where(eq(payments.id, paymentId)).run()
  return `/pay/${token}`
}

export function paymentByLink(token: string) {
  const row = token.length >= 20 ? db.select().from(payments).where(eq(payments.linkHash, hashToken(token))).get() : undefined
  if (!row) throw new HTTPException(404, { message: 'this pay link does not exist' })
  return row
}

/** What a payer sees of a charge: no row text, no ids of other records. */
export function publicCharge(p: Payment) {
  return { id: p.id, title: `${payableOf(p.paidTable).title} #${p.paidId}`, period: p.period, amountCents: p.amountCents, currency: p.currency, status: p.status, refundedCents: p.refundedCents }
}

export const returnUrl = (path: string) => appLink(path)

function setPaid(tx: Tx, payment: Payment, set: Partial<Payment>) {
  const done = tx
    .update(payments)
    .set({ ...set, status: 'paid', paidAt: new Date(), problem: null })
    .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))
    .returning()
    .get()
  if (done) payableOf(done.paidTable).onPaid?.(tx, done)
  return done
}

function setRefunded(tx: Tx, payment: Payment, refundedCents: number, set: Partial<Payment> = {}) {
  const full = refundedCents >= payment.amountCents
  const done = tx
    .update(payments)
    .set({ ...set, refundedCents, ...(full ? { status: 'refunded' as const } : {}) })
    .where(and(eq(payments.id, payment.id), eq(payments.status, 'paid')))
    .returning()
    .get()
  if (done && full) payableOf(done.paidTable).onRefunded?.(tx, done)
  return done
}

/** Staff "Mark paid" for money that came outside the app (bank transfer, cash). */
export function markPaid(payment: Payment, userId: number) {
  return db.transaction((tx) => setPaid(tx, payment, { provider: 'manual', markedBy: userId }), { behavior: 'immediate' })
}

/** Staff "Mark refunded" for a manual payment given back. Refunds of online payments come from the provider's webhook. */
export function markRefunded(payment: Payment, userId: number) {
  if (payment.provider !== 'manual') throw new HTTPException(409, { message: `refund it at ${payment.provider}; its webhook records the refund` })
  return db.transaction((tx) => setRefunded(tx, payment, payment.amountCents, { markedBy: userId }), { behavior: 'immediate' })
}

/** The charge a webhook is about: by its ref (a payment id, or "<table>:<id>" of a subscription), else by the provider's id. */
function paymentOf(tx: Tx, provider: string, r: WebhookResult): Payment | undefined {
  const sub = r.ref?.match(/^(\w+):(\d+)$/)
  if (sub && r.status === 'paid') {
    const [, table, id] = sub
    const p = Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined
    if (p?.kind !== 'subscription') return undefined
    // This month of the subscription: its oldest open charge, or a new one for the first month without a charge.
    const open = tx
      .select()
      .from(payments)
      .where(and(eq(payments.paidTable, table), eq(payments.paidId, Number(id)), ne(payments.period, ''), inArray(payments.status, [...OPEN])))
      .orderBy(payments.period)
      .get()
    if (open) return open
    const row = p.rows(eq(p.id, Number(id)))[0]
    if (!row) return undefined
    for (let period = monthOf(), i = 0; i < 24; period = nextMonth(period), i++) {
      const made = insertCharge(tx, table, row, period)
      if (made) return made
    }
    return undefined
  }
  if (r.ref && /^\d+$/.test(r.ref)) return tx.select().from(payments).where(eq(payments.id, Number(r.ref))).get()
  return tx.select().from(payments).where(and(eq(payments.provider, provider), eq(payments.providerId, r.paymentId))).get()
}

/**
 * Record a verified webhook. Each event counts once (payment_events); a paid event must carry the charge's own amount and
 * currency, or the charge stays unpaid with a note in `problem`. Returns what happened, for the log.
 */
export function applyWebhook(provider: string, r: WebhookResult): string {
  return db.transaction(
    (tx) => {
      const key = r.eventId ?? `${r.paymentId}:${r.status}:${r.amountCents}`
      const event = tx.insert(paymentEvents).values({ provider, key, outcome: 'received' }).onConflictDoNothing().returning().get()
      if (!event) return 'duplicate'
      const payment = paymentOf(tx, provider, r)
      let outcome = 'unknown payment'
      if (payment && r.status === 'paid') {
        if (payment.status === 'paid' || payment.status === 'refunded') outcome = 'paid already'
        else if (r.amountCents !== payment.amountCents || r.currency.toUpperCase() !== payment.currency) {
          const problem = `${provider} reported ${r.amountCents / 100} ${r.currency}, the charge is ${payment.amountCents / 100} ${payment.currency}`
          tx.update(payments).set({ problem }).where(eq(payments.id, payment.id)).run()
          outcome = 'amount differs'
        } else outcome = setPaid(tx, payment, { provider, providerId: r.paymentId }) ? 'paid' : 'not open'
      } else if (payment && r.status === 'failed') {
        // Only the attempt that is still current: an old session expiring does not undo a newer one.
        const done = tx
          .update(payments)
          .set({ status: 'failed' })
          .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending'), eq(payments.providerId, r.paymentId)))
          .returning()
          .get()
        outcome = done ? 'failed' : 'not current'
      } else if (payment && r.status === 'refunded') {
        outcome = setRefunded(tx, payment, Math.max(payment.refundedCents, r.amountCents)) ? 'refunded' : 'not paid'
      }
      tx.update(paymentEvents).set({ outcome, paymentId: payment?.id ?? null }).where(eq(paymentEvents.id, event.id)).run()
      return outcome
    },
    { behavior: 'immediate' },
  )
}
