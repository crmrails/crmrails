// The payments ledger (crmrails add payments): charges for payable rows, starting a payment with the active provider,
// pay links, and the one place a status changes from a provider (applyWebhook). Routes: payments.ts (staff),
// pay.ts (pay links, webhooks), <kind>-payments.ts (accounts). crmrails check calls them with a fake provider.
//   The amount always comes from the row (PAYABLE[table].rows), never from a request.
//   A payment becomes paid only in applyWebhook (a verified webhook) or markPaid (staff, manual payments).
import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, inArray, isNull, ne, or, type SQL } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { payments, paymentEvents } from '../db/schema'
import { activeProvider, providers, type PaymentProvider, type WebhookResult } from './_payments'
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

/** The PAYABLE entry of a table, or undefined once it is gone from PAYABLE: its old charges can still be refunded. */
export const entryOf = (table: string): Payable | undefined => (Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined)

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
  if (p.kind === 'balance') return balanceCharge(table, row)
  const period = p.kind === 'subscription' ? monthOf() : ''
  const where = and(eq(payments.paidTable, table), eq(payments.paidId, row.id), eq(payments.period, period), ne(payments.status, 'refunded'))
  const latest = async () => (await db.select().from(payments).where(where).orderBy(desc(payments.id)).limit(1))[0]
  return (await latest()) ?? (await insertCharge(db, table, row, period)) ?? (await latest())!
}

/**
 * A row paid in parts (kind 'balance': an invoice): its open charge, which asks for what the row still owes (row.amountCents
 * from PAYABLE.<table>.rows), or a new one. A charge already with a provider (pending) is kept while it asks for that much;
 * once what is owed changes, followOwed sets it aside (SUPERSEDED) and the next Pay gets a charge of what is owed now.
 */
async function balanceCharge(table: string, row: PayableRow): Promise<Payment> {
  if (row.amountCents <= 0) throw new HTTPException(409, { message: 'this is paid already' })
  return db.transaction(async (tx) => {
    const [open] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.paidTable, table), eq(payments.paidId, row.id), inArray(payments.status, [...OPEN]), live))
      .orderBy(desc(payments.id))
      .limit(1)
    if (open && open.amountCents === row.amountCents) return open
    if (open?.status === 'pending') await supersede(tx, open)
    else if (open) return (await tx.update(payments).set({ amountCents: row.amountCents }).where(eq(payments.id, open.id)).returning())[0]
    return (await insertCharge(tx, table, row, ''))!
  })
}

/**
 * The note on a charge set aside because what its row owes changed while it was with a provider. It is never started or
 * marked paid again and keeps its amount: if the provider still confirms it, the payment is recorded and the overpayment
 * is noted on it (overpaid), so staff refund the difference.
 */
export const SUPERSEDED = 'superseded: the amount owed changed'
const live = or(isNull(payments.problem), ne(payments.problem, SUPERSEDED))

async function supersede(tx: Tx, charge: Payment) {
  await tx.update(payments).set({ status: 'failed', problem: SUPERSEDED, linkHash: null }).where(and(eq(payments.id, charge.id), eq(payments.status, 'pending')))
}

/**
 * After what a balance row owes changed (a payment, a credit note, a void): its open charges follow. One with a provider
 * that asks for another amount is set aside; the waiting ones ask for what is owed now, or go when nothing is owed. A pay
 * link of a charge set aside moves to a charge of what is owed now. `row.amountCents`: owed now (0 or less: nothing).
 */
export async function followOwed(tx: Tx, table: string, row: PayableRow) {
  const mine = and(eq(payments.paidTable, table), eq(payments.paidId, row.id), live)
  let link: string | null = null
  for (const c of await tx.select().from(payments).where(and(mine, eq(payments.status, 'pending')))) {
    if (row.amountCents > 0 && c.amountCents === row.amountCents) continue
    await supersede(tx, c)
    link ??= c.linkHash
  }
  const waiting = and(mine, inArray(payments.status, ['due', 'failed']))
  if (row.amountCents <= 0) {
    await tx.delete(payments).where(waiting)
    return
  }
  await tx.update(payments).set({ amountCents: row.amountCents }).where(waiting)
  if (!link) return
  const [next] = await tx.select().from(payments).where(waiting).orderBy(desc(payments.id)).limit(1)
  const target = next ?? (await insertCharge(tx, table, row, ''))
  if (target) await tx.update(payments).set({ linkHash: link }).where(eq(payments.id, target.id))
}

/** What a balance row owes now (0 when nothing: paid, void). */
async function owedNow(table: string, id: number) {
  const p = payableOf(table)
  const [row] = await p.rows(eq(p.id, id))
  return { row, owed: Math.max(row?.amountCents ?? 0, 0) }
}

/** The charge to start for a balance row: this one while it asks for what is owed now, else one that does. */
async function currentCharge(payment: Payment): Promise<Payment> {
  const { row, owed } = await owedNow(payment.paidTable, payment.paidId)
  if (!row || owed <= 0) throw new HTTPException(409, { message: 'this is paid already' })
  if (payment.amountCents === owed && payment.problem !== SUPERSEDED) return payment
  return balanceCharge(payment.paidTable, row)
}

/** Staff "Mark paid" on a balance row's charge: for what is owed now, never a charge set aside. */
async function markedAmount(payment: Payment) {
  if (payment.problem === SUPERSEDED) throw new HTTPException(409, { message: 'the amount owed changed; this charge is no longer used' })
  const { owed } = await owedNow(payment.paidTable, payment.paidId)
  if (owed <= 0) throw new HTTPException(409, { message: 'this is paid already' })
  return { amountCents: owed }
}

/** A provider's payment of a balance row for more than it owed (a charge set aside, paid twice): recorded, and noted. */
async function overpaid(payment: Payment, provider: string) {
  const { owed } = await owedNow(payment.paidTable, payment.paidId)
  if (payment.amountCents <= owed) return {}
  return { problem: `overpaid by ${(payment.amountCents - owed) / 100} ${payment.currency}: more came in than was owed; refund the difference at ${provider}` }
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
  if (!(await rowExists(payment))) throw new HTTPException(409, { message: 'the row this charge was for is gone' })
  if (payableOf(payment.paidTable).kind === 'balance') payment = await currentCharge(payment)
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
  // One open checkout per charge: Pay pressed again gives the same page while it is open; the row's charges set aside
  // (what it owed changed) have theirs closed.
  await closeSetAside(payment, provider)
  const again = await earlierCheckout(payment, provider, charge.amountCents, subscription)
  if (again) return { provider: provider.name, redirectUrl: again }
  const started = subscription ? await provider.createSubscription!(charge, returnUrl) : await provider.createPayment(charge, returnUrl)
  if (provider.name !== 'manual') {
    // Only over the attempt read above: of two Pays at once, the second closes its own checkout and gives the first one's.
    const [kept] = await db
      .update(payments)
      .set({ status: 'pending', provider: provider.name, providerId: started.paymentId, problem: null })
      .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN]), payment.providerId ? eq(payments.providerId, payment.providerId) : isNull(payments.providerId)))
      .returning({ id: payments.id })
    if (!kept) {
      await provider.closeCheckout?.(started.paymentId).catch(() => false)
      const [now] = await db.select().from(payments).where(eq(payments.id, payment.id))
      const url = now && (await earlierCheckout(now, provider, charge.amountCents, subscription))
      if (!url) throw new HTTPException(409, { message: 'a payment of this is under way; try again in a few minutes' })
      return { provider: provider.name, redirectUrl: url }
    }
  }
  return { provider: provider.name, redirectUrl: started.redirectUrl }
}

/** Whether the row a charge is for is still there (and its table still payable), whatever its status. */
async function rowExists(payment: Payment) {
  const p = entryOf(payment.paidTable)
  return !!p && (await db.select({ id: p.id }).from(p.id.table).where(eq(p.id, payment.paidId))).length > 0
}

/**
 * The checkout a charge was started with, if it is still open for the same amount and kind: its page. One that asks for
 * something else is closed first; one paid meanwhile answers 409. Null: start a new one.
 */
async function earlierCheckout(payment: Payment, provider: PaymentProvider, amountCents: number, subscription: boolean) {
  if (payment.status !== 'pending' || payment.provider !== provider.name || !payment.providerId || !provider.checkout) return null
  const was = await provider.checkout(payment.providerId)
  if (was.state === 'paid') throw new HTTPException(409, { message: 'this is paid already; waiting for the provider to confirm it' })
  if (was.state !== 'open') return null
  if (was.amountCents === amountCents && was.currency.toUpperCase() === payment.currency && was.subscription === subscription) return was.redirectUrl
  if (provider.closeCheckout && !(await provider.closeCheckout(payment.providerId))) throw new HTTPException(409, { message: 'a payment of this is under way; try again in a few minutes' })
  return null
}

/** The checkouts still kept of the row's other failed charges (set aside: what it owed changed) are closed, so only this one can be paid. */
async function closeSetAside(payment: Payment, provider: PaymentProvider) {
  if (!provider.closeCheckout) return
  const aside = await db
    .select()
    .from(payments)
    .where(and(eq(payments.paidTable, payment.paidTable), eq(payments.paidId, payment.paidId), eq(payments.period, payment.period), ne(payments.id, payment.id), eq(payments.status, 'failed'), eq(payments.provider, provider.name)))
  for (const c of aside) {
    if (c.providerId && (await provider.closeCheckout(c.providerId).catch(() => false))) await db.update(payments).set({ providerId: null }).where(and(eq(payments.id, c.id), eq(payments.status, 'failed')))
  }
}

/**
 * A pending charge of a row that went to another payer: its checkout is closed and it is set back to failed, so the new
 * payer can take it over. Null when that cannot be done (paid meanwhile, or the provider cannot close a checkout).
 */
export async function releasePending(payment: Payment): Promise<Payment | null> {
  if (payment.status !== 'pending') return payment
  const provider = Object.hasOwn(providers, payment.provider) ? providers[payment.provider] : undefined
  if (payment.providerId && !(provider?.closeCheckout && (await provider.closeCheckout(payment.providerId).catch(() => false)))) return null
  const [released] = await db
    .update(payments)
    .set({ status: 'failed' })
    .where(and(eq(payments.id, payment.id), eq(payments.status, 'pending'), payment.providerId ? eq(payments.providerId, payment.providerId) : isNull(payments.providerId)))
    .returning()
  return released ?? null
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

/** A new secret pay link for a charge (an older link stops working). Returns the path; appLink() makes it absolute. */
export async function newPayLink(paymentId: number) {
  const token = randomBytes(24).toString('base64url')
  await db.update(payments).set({ linkHash: hashToken(token) }).where(eq(payments.id, paymentId))
  return `/pay/${token}`
}

/** The charge of a pay link; 404 also once the row it is for is deleted. */
export async function paymentByLink(token: string) {
  const [row] = token.length >= 20 ? await db.select().from(payments).where(eq(payments.linkHash, hashToken(token))) : []
  if (!row || !(await rowExists(row))) throw new HTTPException(404, { message: 'this pay link does not exist' })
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
  if (done) await entryOf(done.paidTable)?.onPaid?.(tx, done)
  return done
}

async function setRefunded(tx: Tx, payment: Payment, refundedCents: number, set: Partial<Payment> = {}) {
  const full = refundedCents >= payment.amountCents
  const [done] = await tx
    .update(payments)
    .set({ ...set, refundedCents, ...(full ? { status: 'refunded' as const } : {}) })
    .where(and(eq(payments.id, payment.id), eq(payments.status, 'paid')))
    .returning()
  if (done && full) await entryOf(done.paidTable)?.onRefunded?.(tx, done)
  return done
}

/** Staff "Mark paid" for money that came outside the app (bank transfer, cash). */
export async function markPaid(payment: Payment, userId: number) {
  const amount = payableOf(payment.paidTable).kind === 'balance' && payment.status !== 'paid' && payment.status !== 'refunded' ? await markedAmount(payment) : {}
  return db.transaction((tx) => setPaid(tx, payment, { provider: 'manual', markedBy: userId, ...amount }))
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

/** The note on a charge that was paid already when a provider confirmed another payment of it. */
function paidTwice(payment: Payment, provider: string, r: WebhookResult) {
  const before = payment.provider === 'manual' ? 'marked paid by hand' : `paid at ${payment.provider}`
  return `overpaid by ${r.amountCents / 100} ${r.currency.toUpperCase()}: ${before}, then paid at ${provider} too (${r.paymentId}); refund that payment at ${provider}`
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
      if ((payment.status === 'paid' || payment.status === 'refunded') && payment.provider === provider && payment.providerId === r.paymentId) outcome = 'paid already'
      else if (payment.status === 'paid' || payment.status === 'refunded') {
        // Paid twice (marked paid by hand, or paid at another checkout): the second payment is noted for a refund.
        await tx.update(payments).set({ problem: paidTwice(payment, provider, r) }).where(eq(payments.id, payment.id))
        outcome = 'paid twice'
      } else if (r.amountCents !== payment.amountCents || r.currency.toUpperCase() !== payment.currency) {
        const problem = `${provider} reported ${r.amountCents / 100} ${r.currency}, the charge is ${payment.amountCents / 100} ${payment.currency}`
        await tx.update(payments).set({ problem }).where(eq(payments.id, payment.id))
        outcome = 'amount differs'
      } else {
        const note = entryOf(payment.paidTable)?.kind === 'balance' ? await overpaid(payment, provider) : {}
        const done = await setPaid(tx, payment, { provider, providerId: r.paymentId })
        if (done && 'problem' in note) await tx.update(payments).set(note).where(eq(payments.id, done.id))
        outcome = done ? ('problem' in note ? 'paid, more than owed' : 'paid') : 'not open'
      }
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
