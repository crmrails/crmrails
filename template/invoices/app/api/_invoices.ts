// Invoices, quotes and credit notes (crmrails add invoices): the business rules in one place. Routes: invoices.ts (staff),
// tax-rates.ts, and the cabinet of outside accounts when they pay their own. Edit the constants freely.
//   createDocument  a number per kind and year (INV-2026-0001) taken inside the write transaction: never two alike, no gaps
//   recompute       the sums of a document from its lines (app/api/_invoice-math.ts), after every change of a line
//   settle          paid and credited amounts from the payments ledger and the credit notes, and the status that follows
//   MOVES           the only status changes there are; anything else answers 409
//   sendDocument    marks it sent and e-mails it through notify(), with a pay link for what is still owed
import { and, asc, desc, eq, inArray, isNotNull, max, ne, sql, type SQL } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { invoiceLines, invoices, payments, taxRates, __CUSTOMERS__, type InvoiceKind, type InvoiceStatus } from '../db/schema'
import { documentTotals, lineAmounts, toBp, toMilli, type TaxSum } from './_invoice-math'
import { Pdf, PAGE, fit } from './_pdf'
import { printDate, printMoney, printPage } from './_print'
import { notify, type Recipient } from './_notify'
import { chargeFor, followOwed, newPayLink, returnUrl } from './_billing'
import { CURRENCY, type Tx } from './_payable'
import { LOCALE, t } from '../i18n'
// crmrails:invoice-imports

/** Before the year and the number: INV-2026-0001, Q-2026-0001, CN-2026-0001. Unique in the app (GLOBAL_UNIQUE in app/rights.ts). */
export const PREFIX: Record<InvoiceKind, string> = { invoice: '__PREFIX__', quote: 'Q', credit: 'CN' }
export const NUMBER_DIGITS = 4
/** An invoice is due this many days after it is issued; a quote is valid as long. */
export const DUE_DAYS = 14
export const QUOTE_DAYS = 30
/** Who issues the documents, at the top of the printable page and the PDF: put the real name and details here. */
export const ISSUER = { name: t('Your company name'), details: [t('Address · tax number · bank details')] }

/** The status changes people make (send, void, accept, decline); paid and partly paid follow from payments (settle). */
export const MOVES: Record<InvoiceKind, Partial<Record<InvoiceStatus, InvoiceStatus[]>>> = {
  invoice: { draft: ['sent', 'void'], sent: ['void'] },
  quote: { draft: ['sent', 'void'], sent: ['accepted', 'declined', 'void'] },
  credit: { sent: ['void'] },
}
/** What people read for a status (partly_paid → partly paid). */
export const STATUS_LABEL: Record<InvoiceStatus, string> = { draft: 'draft', sent: 'sent', partly_paid: 'partly paid', paid: 'paid', void: 'void', accepted: 'accepted', declined: 'declined' }
export const TITLE: Record<InvoiceKind, string> = { invoice: 'Invoice', quote: 'Quote', credit: 'Credit note' }

export type Doc = typeof invoices.$inferSelect
export type Line = typeof invoiceLines.$inferSelect
export type LineInput = { description: string; quantity: number; unitCents: number; discountPercent?: number; taxRateId?: number | null }

export function assertMove(doc: Pick<Doc, 'kind' | 'status'>, to: InvoiceStatus) {
  if (!MOVES[doc.kind][doc.status]?.includes(to)) throw new HTTPException(409, { message: 'this document cannot move to that status' })
}
export function assertDraft(doc: Pick<Doc, 'status'>) {
  if (doc.status !== 'draft') throw new HTTPException(409, { message: 'only a draft can be changed; void it and make a new one' })
}

/** The lines of a document: they carry its owner (a line of another owner is never counted, shown or changed with it). */
export const linesOf = (doc: Pick<Doc, 'id' | 'ownerId'>) => and(eq(invoiceLines.invoiceId, doc.id), eq(invoiceLines.ownerId, doc.ownerId))

/** What is still owed on an invoice (negative when more came in than it is for). */
export const owedOf = (d: Pick<Doc, 'totalCents' | 'paidCents' | 'creditedCents'>) => d.totalCents - d.paidCents - d.creditedCents

const zone = () => process.env.APP_TZ || 'UTC'
export const yearOf = (d: Date) => Number(new Intl.DateTimeFormat('en-CA', { timeZone: zone(), year: 'numeric' }).format(d))
export const addDays = (d: Date, days: number) => new Date(d.getTime() + days * 86_400_000)

/** The next number of a kind in the year of `issuedOn`. Call it inside the transaction that inserts the document. */
async function nextNumber(tx: Tx, kind: InvoiceKind, issuedOn: Date) {
  const year = yearOf(issuedOn)
  const [top] = await tx
    .select({ seq: max(invoices.seq) })
    .from(invoices)
    .where(and(eq(invoices.kind, kind), eq(invoices.year, year)))
  const seq = Number(top?.seq ?? 0) + 1
  return { year, seq, number: `${PREFIX[kind]}-${year}-${String(seq).padStart(NUMBER_DIGITS, '0')}` }
}

/** A tax rate a line may take: an active one, or none. */
async function rateOf(tx: Tx, taxRateId: number | null | undefined) {
  if (taxRateId == null) return null
  const [rate] = await tx.select().from(taxRates).where(and(eq(taxRates.id, taxRateId), eq(taxRates.active, true)))
  if (!rate) throw new HTTPException(400, { message: 'no such tax rate' })
  return rate
}

/** The default tax rate (taxRates.isDefault), for lines made from records. */
export async function defaultRateId(tx: Tx | typeof db = db) {
  const [rate] = await tx.select({ id: taxRates.id }).from(taxRates).where(and(eq(taxRates.isDefault, true), eq(taxRates.active, true))).orderBy(asc(taxRates.id)).limit(1)
  return rate?.id ?? null
}

type LineCore = Pick<Line, 'description' | 'qtyMilli' | 'unitCents' | 'discountBp' | 'taxRateId' | 'taxName' | 'rateBp' | 'inclusive'>

/** A line's columns with its amounts computed. */
const withAmounts = (v: LineCore) => ({ ...v, ...lineAmounts(v) })

/** The columns of a line from what people entered: the tax rate copied onto it. */
async function lineValues(tx: Tx, input: LineInput) {
  const rate = await rateOf(tx, input.taxRateId)
  return withAmounts({
    description: input.description,
    qtyMilli: toMilli(input.quantity),
    unitCents: input.unitCents,
    discountBp: toBp(input.discountPercent ?? 0),
    taxRateId: rate?.id ?? null,
    taxName: rate?.name ?? '',
    rateBp: rate?.rateBp ?? 0,
    inclusive: rate?.inclusive ?? false,
  })
}

/** A copy of a line as it is (its tax rate as copied then), maybe with another quantity: quotes to invoices, credit notes. */
const copyOf = (l: Line, qtyMilli = l.qtyMilli) => withAmounts({ description: l.description, qtyMilli, unitCents: l.unitCents, discountBp: l.discountBp, taxRateId: l.taxRateId, taxName: l.taxName, rateBp: l.rateBp, inclusive: l.inclusive })

/** The sums of a document from its lines, written on it. */
export async function recompute(tx: Tx, id: number) {
  const [doc] = await tx.select({ id: invoices.id, ownerId: invoices.ownerId }).from(invoices).where(eq(invoices.id, id))
  const lines = doc ? await tx.select().from(invoiceLines).where(linesOf(doc)) : []
  const totals = documentTotals(lines)
  await tx
    .update(invoices)
    .set({ subtotalCents: totals.subtotalCents, discountCents: totals.discountCents, taxCents: totals.taxCents, totalCents: totals.totalCents, taxes: totals.taxes })
    .where(eq(invoices.id, id))
  return totals
}

type NewDoc = { kind: InvoiceKind; customerId: number; ownerId: number; issuedOn?: Date; dueOn?: Date | null; note?: string | null; status?: InvoiceStatus; quoteId?: number; creditFor?: number; source?: string; period?: string }
/** A line people entered (a tax rate by id), or a copy of another document's line (LineCore). */
type NewLine = (LineInput | (LineCore & { quantity?: undefined })) & { source?: string | null }

/**
 * A new document with its number and lines, in one transaction: the number is taken inside it, so two documents made
 * at once never share one and a failed write leaves no gap. A monthly run (source and period set) that made this
 * document already returns null and changes nothing. `check(tx, doc)` may refuse it (409) before it is kept.
 */
export async function createDocument(d: NewDoc, lines: NewLine[] = [], check?: (tx: Tx, doc: Doc) => Promise<void>) {
  return db.transaction(async (tx) => {
    const issuedOn = d.issuedOn ?? new Date()
    const n = await nextNumber(tx, d.kind, issuedOn)
    const dueOn = d.dueOn !== undefined ? d.dueOn : d.kind === 'credit' ? null : addDays(issuedOn, d.kind === 'quote' ? QUOTE_DAYS : DUE_DAYS)
    const [made] = await tx
      .insert(invoices)
      .values({ ...d, ...n, issuedOn, dueOn, status: d.status ?? 'draft', sentAt: d.status === 'sent' ? new Date() : null })
      .onConflictDoNothing()
      .returning()
    // Only a monthly run's document of a period that has one already is skipped (null); any other clash is a 409.
    if (!made && d.period) return null
    if (!made) throw new HTTPException(409, { message: 'another document has this number already' })
    let position = 0
    for (const l of lines) {
      const values = 'quantity' in l && l.quantity !== undefined ? await lineValues(tx, l as LineInput) : withAmounts(l as LineCore)
      await tx.insert(invoiceLines).values({ ...values, source: l.source ?? null, invoiceId: made.id, customerId: made.customerId, ownerId: made.ownerId, position: ++position })
    }
    await recompute(tx, made.id)
    const [doc] = await tx.select().from(invoices).where(eq(invoices.id, made.id))
    await check?.(tx, doc)
    return doc
  })
}

/** Add a line to a draft (and recompute it). */
export async function addLine(doc: Doc, input: LineInput) {
  assertDraft(doc)
  return db.transaction(async (tx) => {
    const [last] = await tx.select({ position: max(invoiceLines.position) }).from(invoiceLines).where(linesOf(doc))
    const [line] = await tx
      .insert(invoiceLines)
      .values({ ...(await lineValues(tx, input)), invoiceId: doc.id, customerId: doc.customerId, ownerId: doc.ownerId, position: Number(last?.position ?? 0) + 1 })
      .returning()
    await recompute(tx, doc.id)
    return line
  })
}

export async function changeLine(doc: Doc, lineId: number, input: Partial<LineInput>) {
  assertDraft(doc)
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(invoiceLines).where(and(eq(invoiceLines.id, lineId), linesOf(doc)))
    if (!before) throw new HTTPException(404, { message: 'line not found' })
    // The rate is copied again only when the change names one; otherwise the line keeps its copy.
    const rate = input.taxRateId !== undefined ? await rateOf(tx, input.taxRateId) : undefined
    const values = withAmounts({
      description: input.description ?? before.description,
      qtyMilli: input.quantity !== undefined ? toMilli(input.quantity) : before.qtyMilli,
      unitCents: input.unitCents ?? before.unitCents,
      discountBp: input.discountPercent !== undefined ? toBp(input.discountPercent) : before.discountBp,
      taxRateId: rate === undefined ? before.taxRateId : (rate?.id ?? null),
      taxName: rate === undefined ? before.taxName : (rate?.name ?? ''),
      rateBp: rate === undefined ? before.rateBp : (rate?.rateBp ?? 0),
      inclusive: rate === undefined ? before.inclusive : (rate?.inclusive ?? false),
    })
    const [line] = await tx.update(invoiceLines).set(values).where(eq(invoiceLines.id, lineId)).returning()
    await recompute(tx, doc.id)
    return line
  })
}

export async function removeLine(doc: Doc, lineId: number) {
  assertDraft(doc)
  return db.transaction(async (tx) => {
    const [gone] = await tx
      .delete(invoiceLines)
      .where(and(eq(invoiceLines.id, lineId), linesOf(doc)))
      .returning()
    if (!gone) throw new HTTPException(404, { message: 'line not found' })
    await recompute(tx, doc.id)
  })
}

/**
 * Paid (payments of the invoice less refunds) and credited (its credit notes that are not void), and the status that
 * follows: paid, partly paid, or sent. Open charges of the invoice follow what is still owed (followOwed in
 * app/api/_billing.ts: one already with a provider for another amount is set aside, never paid by hand or started again).
 * Runs in the transaction of the change (PAYABLE.invoices.onPaid / onRefunded in app/api/_payable.ts, a credit note, a void).
 */
export async function settle(tx: Tx, id: number) {
  const [doc] = await tx.select().from(invoices).where(eq(invoices.id, id))
  if (!doc || doc.kind !== 'invoice') return
  const [p] = await tx
    .select({ cents: sql<number>`coalesce(sum(${payments.amountCents} - ${payments.refundedCents}), 0)`.mapWith(Number) })
    .from(payments)
    .where(and(eq(payments.paidTable, 'invoices'), eq(payments.paidId, id), inArray(payments.status, ['paid', 'refunded'])))
  const [c] = await tx
    .select({ cents: sql<number>`coalesce(sum(${invoices.totalCents}), 0)`.mapWith(Number) })
    .from(invoices)
    .where(and(eq(invoices.kind, 'credit'), eq(invoices.creditFor, id), ne(invoices.status, 'void')))
  const paidCents = p?.cents ?? 0
  const creditedCents = c?.cents ?? 0
  const settled = doc.totalCents > 0 && paidCents + creditedCents >= doc.totalCents
  const status: InvoiceStatus = !['sent', 'partly_paid', 'paid'].includes(doc.status) ? doc.status : settled ? 'paid' : paidCents + creditedCents > 0 ? 'partly_paid' : 'sent'
  await tx.update(invoices).set({ paidCents, creditedCents, status }).where(eq(invoices.id, id))
  // Charges ask for what is owed now; with nothing owed the waiting ones go (their pay links with them).
  const owed = status === 'void' ? 0 : doc.totalCents - paidCents - creditedCents
  await followOwed(tx, 'invoices', { id, ownerId: doc.ownerId, amountCents: owed })
}

/** Draft → sent (or any move of MOVES). Sending gives the document its day of issue if it is a draft from earlier. */
export async function move(doc: Doc, to: InvoiceStatus) {
  assertMove(doc, to)
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(invoices)
      .set({ status: to, ...(to === 'sent' ? { sentAt: new Date() } : {}) })
      .where(and(eq(invoices.id, doc.id), eq(invoices.status, doc.status)))
      .returning()
    if (!row) throw new HTTPException(409, { message: 'this document cannot move to that status' })
    if (to === 'void') {
      // Records invoiced on it may be invoiced again; its open charges (and pay links) go; a void credit note gives the
      // invoice its amount back.
      await tx.update(invoiceLines).set({ source: null }).where(linesOf(doc))
      if (doc.kind === 'invoice') await settle(tx, doc.id)
      if (doc.kind === 'credit' && doc.creditFor) await settle(tx, doc.creditFor)
    }
    return row
  })
}

export async function voidDocument(doc: Doc) {
  if (doc.paidCents !== 0 || doc.creditedCents !== 0) throw new HTTPException(409, { message: 'a document with payments or credit notes cannot be voided; credit it instead' })
  // A payment already with a provider may still come in: wait until it is paid or has failed.
  const [busy] = await db.select({ id: payments.id }).from(payments).where(and(eq(payments.paidTable, 'invoices'), eq(payments.paidId, doc.id), eq(payments.status, 'pending'))).limit(1)
  if (busy) throw new HTTPException(409, { message: 'a payment of this invoice is in progress; void it once it is paid or has failed' })
  return move(doc, 'void')
}

/** A quote (sent or accepted) becomes a draft invoice with the same lines; the quote is accepted. Once per quote. */
export async function invoiceFromQuote(quote: Doc) {
  if (quote.kind !== 'quote') throw new HTTPException(409, { message: 'only a quote can become an invoice' })
  if (quote.status === 'sent') await move(quote, 'accepted')
  else if (quote.status !== 'accepted') throw new HTTPException(409, { message: 'send the quote first' })
  const [made] = await db.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.quoteId, quote.id), ne(invoices.status, 'void')))
  if (made) throw new HTTPException(409, { message: 'this quote has an invoice already' })
  const lines = await db.select().from(invoiceLines).where(linesOf(quote)).orderBy(asc(invoiceLines.position))
  // Asked again inside the write: of two requests at once, the second finds the first one's invoice and keeps nothing.
  return createDocument({ kind: 'invoice', customerId: quote.customerId, ownerId: quote.ownerId, quoteId: quote.id, note: quote.note }, lines.map((l) => copyOf(l)), async (tx, doc) => {
    const [other] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.quoteId, quote.id), ne(invoices.status, 'void'), ne(invoices.id, doc.id)))
    if (other) throw new HTTPException(409, { message: 'this quote has an invoice already' })
  })
}

/**
 * A credit note for a sent invoice: all its lines, or some of them ({ lineId, quantity }). It is issued at once and
 * lowers what is owed; together the credit notes never come to more than the invoice.
 */
export async function creditInvoice(invoice: Doc, pick?: { lineId: number; quantity?: number }[]) {
  if (invoice.kind !== 'invoice' || !['sent', 'partly_paid', 'paid'].includes(invoice.status)) throw new HTTPException(409, { message: 'a credit note is for a sent invoice' })
  const lines = await db.select().from(invoiceLines).where(linesOf(invoice)).orderBy(asc(invoiceLines.position))
  const chosen = pick?.length
    ? pick.map((p) => {
        const l = lines.find((x) => x.id === p.lineId)
        if (!l) throw new HTTPException(404, { message: 'line not found' })
        if (p.quantity !== undefined && (p.quantity <= 0 || toMilli(p.quantity) > l.qtyMilli)) throw new HTTPException(400, { message: 'credit at most the quantity of the line' })
        return { l, qtyMilli: p.quantity === undefined ? l.qtyMilli : toMilli(p.quantity) }
      })
    : lines.map((l) => ({ l, qtyMilli: l.qtyMilli }))
  if (!chosen.length) throw new HTTPException(409, { message: 'add a line first' })
  return createDocument(
    { kind: 'credit', status: 'sent', customerId: invoice.customerId, ownerId: invoice.ownerId, creditFor: invoice.id, note: invoice.number, dueOn: null },
    chosen.map(({ l, qtyMilli }) => copyOf(l, qtyMilli)),
    async (tx, note) => {
      const [{ credited }] = await tx
        .select({ credited: sql<number>`coalesce(sum(${invoices.totalCents}), 0)`.mapWith(Number) })
        .from(invoices)
        .where(and(eq(invoices.kind, 'credit'), eq(invoices.creditFor, invoice.id), ne(invoices.status, 'void')))
      if (credited > invoice.totalCents) throw new HTTPException(409, { message: 'credit notes would come to more than the invoice' })
      if (note.totalCents <= 0) throw new HTTPException(409, { message: 'add a line first' })
      await settle(tx, invoice.id)
    },
  )
}

/** A payment that came outside the app (a bank transfer, cash), maybe part of the invoice: recorded as paid and settled. */
export async function recordPayment(invoice: Doc, amountCents: number, userId: number) {
  if (invoice.kind !== 'invoice' || !['sent', 'partly_paid'].includes(invoice.status)) throw new HTTPException(409, { message: 'only a sent invoice can be paid' })
  if (amountCents > owedOf(invoice)) throw new HTTPException(409, { message: 'that is more than is owed' })
  return db.transaction(async (tx) => {
    // What is owed as this transaction sees it: a payment that came in meanwhile counts.
    const [now] = await tx.select().from(invoices).where(eq(invoices.id, invoice.id))
    if (!now || amountCents > owedOf(now)) throw new HTTPException(409, { message: 'that is more than is owed' })
    const [payment] = await tx
      .insert(payments)
      .values({ paidTable: 'invoices', paidId: invoice.id, amountCents, currency: CURRENCY, status: 'paid', provider: 'manual', markedBy: userId, ownerId: invoice.ownerId, paidAt: new Date() })
      .returning()
    await settle(tx, invoice.id)
    return payment
  })
}

/** A secret pay link for what is still owed on an invoice (a new link replaces the old one). */
export async function payLinkFor(invoice: Doc) {
  if (invoice.kind !== 'invoice' || !['sent', 'partly_paid'].includes(invoice.status)) throw new HTTPException(409, { message: 'only a sent invoice can be paid' })
  if (owedOf(invoice) <= 0) throw new HTTPException(409, { message: 'this is paid already' })
  const charge = await chargeFor('invoices', { id: invoice.id, ownerId: invoice.ownerId, amountCents: owedOf(invoice) })
  return returnUrl(await newPayLink(charge.id))
}

// ---------------------------------------------------------------------------- reading and showing a document

export type View = { doc: Doc & { customerName: string | null }; lines: Line[] }
/** Columns app/rights.ts hides from the reader, on documents, on lines, and on the __CUSTOMER__ (its __NAME__: customerName). */
export type Hidden = { doc: readonly string[]; line: readonly string[]; customer?: readonly string[] }
/** The __CUSTOMER__'s name as this reader may see it: null when app/rights.ts hides __NAME__ of __CUSTOMERS__. */
export const nameShown = (hidden: readonly string[] | undefined) => !hidden?.includes('__NAME__')

/**
 * A document and its lines as one reader may see them: `where` finds the document (visibleTo for staff, the account's own
 * for an account), `lines` filters the lines, `customer` the __CUSTOMER__ whose name is shown; hidden columns are null.
 */
export async function loadView(where: SQL | undefined, lines: SQL | undefined, customer: SQL | undefined, hidden: Hidden = { doc: [], line: [] }): Promise<View | null> {
  const [row] = await db
    .select({ doc: invoices, customerName: __CUSTOMERS__.__NAME__ })
    .from(invoices)
    .leftJoin(__CUSTOMERS__, and(eq(__CUSTOMERS__.id, invoices.customerId), customer))
    .where(where)
  if (!row) return null
  const list = await db
    .select()
    .from(invoiceLines)
    .where(and(linesOf(row.doc), lines))
    .orderBy(asc(invoiceLines.position), asc(invoiceLines.id))
  const blank = <T extends Record<string, unknown>>(r: T, keys: readonly string[]) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, keys.includes(k) ? null : v])) as T
  const customerName = nameShown(hidden.customer) ? (row.customerName ?? null) : null
  return { doc: blank({ ...row.doc, customerName }, hidden.doc), lines: list.map((l) => blank(l, hidden.line)) }
}

const money = (cents: number | null | undefined) => (cents == null ? '' : printMoney(cents))
const qty = (milli: number | null | undefined) => (milli == null ? '' : new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 3 }).format(milli / 1000))
const percent = (bp: number | null | undefined) => (bp == null || bp === 0 ? '' : `${new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 2 }).format(bp / 100)} %`)
const taxOf = (x: Pick<TaxSum, 'name' | 'rateBp' | 'inclusive'>) => `${x.name || t('Tax')} ${percent(x.rateBp)}${x.inclusive ? ` (${t('included')})` : ''}`.trim()
const taxesOf = (doc: View['doc']) => (Array.isArray(doc.taxes) ? (doc.taxes as TaxSum[]) : [])

/** The lines under the table: discounts, subtotal, tax per rate, total; on an invoice also paid, credited and still owed. */
function summary(v: View) {
  const d = v.doc
  const out: { label: string; value: string; strong?: boolean }[] = []
  if (d.discountCents) out.push({ label: t('Discounts'), value: money(-d.discountCents) })
  out.push({ label: t('Subtotal'), value: money(d.subtotalCents) })
  for (const x of taxesOf(d)) out.push({ label: taxOf(x), value: money(x.taxCents) })
  out.push({ label: t('Total'), value: money(d.totalCents), strong: true })
  if (d.kind === 'invoice' && d.totalCents != null && d.paidCents != null && d.creditedCents != null) {
    if (d.paidCents) out.push({ label: t('Paid'), value: money(-d.paidCents) })
    if (d.creditedCents) out.push({ label: t('Credited'), value: money(-d.creditedCents) })
    if (d.paidCents || d.creditedCents) out.push({ label: t('Amount due'), value: money(owedOf(d as Doc)), strong: true })
  }
  return out
}

const heading = (d: View['doc']) => `${t(TITLE[d.kind])} ${d.number ?? ''}`.trim()
const facts = (d: View['doc']) => [
  { label: t('Date'), value: d.issuedOn ? printDate(d.issuedOn) : '' },
  ...(d.dueOn ? [{ label: d.kind === 'quote' ? t('Valid until') : t('Due'), value: printDate(d.dueOn) }] : []),
  { label: t('Bill to'), value: d.customerName ?? '' },
  { label: t('Status'), value: d.status ? t(STATUS_LABEL[d.status]) : '' },
]

/** The printable page (HTML for paper; the browser prints it or saves it as a PDF), on printPage of app/api/_print.ts. */
export function printView(v: View) {
  const d = v.doc
  const rows = v.lines.map((l) => [l.description, qty(l.qtyMilli), money(l.unitCents), percent(l.discountBp), l.taxName || l.rateBp ? `${l.taxName} ${percent(l.rateBp)}`.trim() : '', money(l.inclusive ? l.grossCents : l.netCents)])
  const sums = summary(v)
  const total = sums.find((s) => s.label === t('Total'))!
  for (const s of sums.filter((x) => x !== total)) rows.push(['', '', '', '', s.label, s.value])
  return printPage({
    title: heading(d),
    issuer: ISSUER,
    date: d.issuedOn ?? new Date(0),
    fields: [...facts(d), ...(d.note ? [{ label: t('Note'), value: d.note }] : [])],
    table: {
      columns: [{ title: t('Description') }, { title: t('Qty'), right: true }, { title: t('Unit price'), right: true }, { title: t('Discount'), right: true }, { title: t('Tax') }, { title: t('Amount'), right: true }],
      rows,
      total: { label: total.label, value: total.value },
    },
  })
}

/** The document as a PDF file (A4; app/api/_pdf.ts). */
export function pdfView(v: View): Uint8Array {
  const d = v.doc
  const pdf = new Pdf()
  const L = 50
  const R = PAGE.width - 50
  pdf.text(L, 790, ISSUER.name, { size: 13, bold: true })
  ISSUER.details.forEach((line, i) => pdf.text(L, 774 - i * 12, line, { size: 9 }))
  pdf.text(R, 790, heading(d), { size: 16, bold: true, align: 'right' })
  let y = 770
  for (const f of facts(d)) {
    pdf.text(R - 150, y, f.label, { size: 9, align: 'right' })
    pdf.text(R, y, fit(f.value, 140, 9), { size: 9, align: 'right' })
    y -= 12
  }
  y = Math.min(y, 730) - 20
  const cols = [
    { title: t('Description'), x: L, right: false },
    { title: t('Qty'), x: 320, right: true },
    { title: t('Unit price'), x: 395, right: true },
    { title: t('Discount'), x: 445, right: true },
    { title: t('Tax'), x: 490, right: true },
    { title: t('Amount'), x: R, right: true },
  ]
  const header = () => {
    for (const c of cols) pdf.text(c.x, y, c.title, { size: 9, bold: true, align: c.right ? 'right' : 'left' })
    pdf.line(L, y - 4, R, y - 4, 0.8)
    y -= 18
  }
  header()
  for (const l of v.lines) {
    if (y < 140) {
      pdf.newPage()
      y = 790
      header()
    }
    const cells = [fit(l.description ?? '', 230, 9), qty(l.qtyMilli), money(l.unitCents), percent(l.discountBp), percent(l.rateBp), money(l.inclusive ? l.grossCents : l.netCents)]
    cells.forEach((text, i) => pdf.text(cols[i].x, y, text, { size: 9, align: cols[i].right ? 'right' : 'left' }))
    y -= 14
  }
  pdf.line(L, y + 6, R, y + 6)
  y -= 8
  for (const s of summary(v)) {
    if (y < 60) {
      pdf.newPage()
      y = 790
    }
    pdf.text(R - 110, y, s.label, { size: s.strong ? 11 : 9, bold: s.strong, align: 'right' })
    pdf.text(R, y, s.value, { size: s.strong ? 11 : 9, bold: s.strong, align: 'right' })
    y -= s.strong ? 16 : 13
  }
  if (d.note) pdf.text(L, Math.max(y - 16, 40), fit(d.note, R - L, 9), { size: 9 })
  return pdf.bytes()
}

/** The e-mail: the document in short (its lines and sums) and, for an invoice, the link to pay what is owed. */
export function mailOf(v: View, payLink: string | null) {
  const d = v.doc
  const lines = v.lines.map((l) => `- ${l.description}: ${qty(l.qtyMilli)} × ${money(l.unitCents)} = ${money(l.inclusive ? l.grossCents : l.netCents)}`)
  const sums = summary(v).map((s) => `${s.label}: ${s.value}`)
  const text = [heading(d), ...facts(d).filter((f) => f.value).map((f) => `${f.label}: ${f.value}`), '', ...lines, '', ...sums, ...(d.note ? ['', d.note] : []), ...(payLink ? ['', t('Pay online: {link}', { link: payLink })] : [])].join('\n')
  return { subject: `${heading(d)} — ${ISSUER.name}`, text }
}

/** Who gets the document by e-mail. */
export async function recipientsOf(customerId: number): Promise<Recipient[]> {
  const out: Recipient[] = []
  // crmrails:invoice-recipients
  return out
}

/**
 * Send a draft (or send a sent one again): it becomes sent and goes by e-mail to the __CUSTOMER__, an invoice with a pay
 * link for what is owed. Answers how many people it went to and the link.
 */
export async function sendDocument(doc: Doc) {
  if (doc.status === 'draft') {
    const [line] = await db.select({ id: invoiceLines.id }).from(invoiceLines).where(linesOf(doc)).limit(1)
    if (!line) throw new HTTPException(409, { message: 'add a line first' })
    await move(doc, 'sent')
  } else if (!['sent', 'partly_paid'].includes(doc.status)) throw new HTTPException(409, { message: 'this document cannot move to that status' })
  const view = (await loadView(eq(invoices.id, doc.id), undefined, undefined))!
  const link = view.doc.kind === 'invoice' && owedOf(view.doc) > 0 ? await payLinkFor(view.doc) : null
  const mail = mailOf(view, link)
  let mailed = 0
  for (const to of await recipientsOf(view.doc.customerId)) if (await notify(to, { kind: 'invoice', subject: mail.subject, text: mail.text })) mailed++
  return { doc: (await db.select().from(invoices).where(eq(invoices.id, doc.id)))[0], mailed, link }
}

// ---------------------------------------------------------------------------- invoices made from records

/** A record to invoice: its id, the text of its line, how many (thousandths) and at what price. */
export type SourceRow = { id: number; description: string; qtyMilli: number; unitCents: number }
/** The caller's filter on a table with an owner: (ownerColumn) => visibleTo(user, ownerColumn). */
export type Visible = (ownerColumn: SQLiteColumn) => SQL | undefined

/**
 * Tables invoices are made from (crmrails add invoices --from <table>): POST /api/invoices/from/<table>. Each gives the
 * rows of one __CUSTOMER__ up to a day that the caller may see; the ones on a document already are left out below.
 */
export const SOURCES: Record<string, (customerId: number, until: Date, visible: Visible) => Promise<SourceRow[]>> = {
  // crmrails:invoice-sources
}

/** Which rows of a source are on a document already (not void): 'visits:12'. */
export async function invoicedKeys(table: string, ids: number[]) {
  if (!ids.length) return new Set<string>()
  const keys = ids.map((id) => `${table}:${id}`)
  const rows = await db.select({ source: invoiceLines.source }).from(invoiceLines).where(and(isNotNull(invoiceLines.source), inArray(invoiceLines.source, keys)))
  return new Set(rows.map((r) => r.source))
}

/** A draft invoice of the rows of `table` for one __CUSTOMER__ that are not invoiced yet; 409 when there are none. */
export async function invoiceFromRecords(table: string, customer: { id: number; ownerId: number }, until: Date, visible: Visible) {
  const source = Object.hasOwn(SOURCES, table) ? SOURCES[table] : undefined
  if (!source) throw new HTTPException(404, { message: 'no such source' })
  const rows = await source(customer.id, until, visible)
  const taken = await invoicedKeys(table, rows.map((r) => r.id))
  const fresh = rows.filter((r) => !taken.has(`${table}:${r.id}`))
  if (!fresh.length) throw new HTTPException(409, { message: 'nothing to invoice' })
  const taxRateId = await defaultRateId()
  return createDocument(
    { kind: 'invoice', customerId: customer.id, ownerId: customer.ownerId },
    fresh.map((r) => ({ description: r.description, quantity: r.qtyMilli / 1000, unitCents: r.unitCents, taxRateId, source: `${table}:${r.id}` })),
  )
}

// ---------------------------------------------------------------------------- monthly runs

/** The fees of each __CUSTOMER__ that a monthly run invoices (crmrails add invoices --monthly <table>), by table. */
export const MONTHLY: Record<string, () => Promise<{ customerId: number; description: string; unitCents: number }[]>> = {
  // crmrails:invoice-monthly
}

/** '2026-12' of a moment in APP_TZ. */
export const monthOf = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: zone(), year: 'numeric', month: '2-digit' }).format(d).slice(0, 7)

/**
 * One invoice per __CUSTOMER__ with fees in `table`, for the month: made, sent and e-mailed once; a second run of the same
 * month makes and sends nothing. Answers how many were made.
 */
export async function monthlyRun(table: string, period: string, now = new Date()) {
  const fees = Object.hasOwn(MONTHLY, table) ? await MONTHLY[table]() : []
  const byCustomer = new Map<number, typeof fees>()
  for (const f of fees) byCustomer.set(f.customerId, [...(byCustomer.get(f.customerId) ?? []), f])
  const taxRateId = await defaultRateId()
  let made = 0
  for (const [customerId, list] of byCustomer) {
    const [customer] = await db.select({ ownerId: __CUSTOMERS__.ownerId }).from(__CUSTOMERS__).where(eq(__CUSTOMERS__.id, customerId))
    if (!customer) continue
    const doc = await createDocument(
      { kind: 'invoice', customerId, ownerId: customer.ownerId, source: table, period, issuedOn: now },
      list.map((f) => ({ description: `${f.description} (${period})`, quantity: 1, unitCents: f.unitCents, taxRateId })),
    )
    if (!doc) continue
    made++
    await sendDocument(doc)
  }
  return made
}

/** The documents of the list, newest first; `where` is the caller's filter. */
export const listOrder = [desc(invoices.issuedOn), desc(invoices.id)]
