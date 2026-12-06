// Invoices, quotes and credit notes for staff (crmrails add invoices). Every query keeps visibleTo(user, invoices.ownerId)
// (its lines: visibleTo(user, invoiceLines.ownerId)); crmrails check calls these routes as another manager and as each
// role. The rules (numbers, sums, statuses, payments, e-mail) are in ./_invoices; amounts never come from a request.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, count, eq, inArray, like, lt, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { invoiceLines, invoices, __CUSTOMERS__, INVOICE_STATUS } from '../db/schema'
import { requireUser, type Env, type SessionUser } from './_guard'
import { body, query } from './_validate'
import { notFound, visibleTo } from './_owned'
import { allow, can, handsOver, hiddenFields, rightOf, strip } from './_rights'
import { logActivity } from './_activity'
import { amount, logEvent, onlyFor } from './_events'
import { t } from '../i18n'
import {
  addLine,
  changeLine,
  createDocument,
  creditInvoice,
  invoiceFromQuote,
  invoiceFromRecords,
  listOrder,
  loadView,
  move,
  nameShown,
  owedOf,
  payLinkFor,
  pdfView,
  printView,
  recordPayment,
  removeLine,
  sendDocument,
  voidDocument,
  type Hidden,
} from './_invoices'

const line = z.object({
  description: z.string().trim().min(1).max(500),
  quantity: z.number().min(-1_000_000).max(1_000_000),
  unitCents: z.number().int().min(-1_000_000_000).max(1_000_000_000),
  discountPercent: z.number().min(0).max(100).optional(),
  taxRateId: z.number().int().nullable().optional(),
})
const input = z.object({
  kind: z.enum(['invoice', 'quote']).default('invoice'),
  customerId: z.number().int(),
  issuedOn: z.coerce.date().optional(),
  dueOn: z.coerce.date().nullable().optional(),
  note: z.string().trim().max(2000).nullable().optional(),
  lines: z.array(line).max(200).optional(),
})
const change = z.object({ issuedOn: z.coerce.date().optional(), dueOn: z.coerce.date().nullable().optional(), note: z.string().trim().max(2000).nullable().optional() })
const listQuery = z.object({
  kind: z.enum(['invoice', 'quote', 'credit']).optional(),
  status: z.enum(INVOICE_STATUS).optional(),
  customerId: z.coerce.number().int().optional(),
  // A part of the number: INV-2026-00
  q: z.string().trim().max(60).optional(),
  // Invoices past their due day with something owed.
  overdue: z.enum(['1']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
})
const credit = z.object({ lines: z.array(z.object({ lineId: z.number().int(), quantity: z.number().positive().optional() })).max(200).optional() })
const payment = z.object({ amountCents: z.number().int().min(1).max(1_000_000_000_000) })
const fromRecords = z.object({ customerId: z.number().int(), until: z.coerce.date().optional() })

const OPEN = ['sent', 'partly_paid'] as const
/** Columns app/rights.ts hides from this person: on documents, on their lines, and on the __CUSTOMER__ (its name). */
const hiddenOf = (user: SessionUser): Hidden => ({ doc: rightOf(user.role, 'invoices')?.hide ?? [], line: rightOf(user.role, 'invoiceLines')?.hide ?? [], customer: rightOf(user.role, '__CUSTOMERS__')?.hide ?? [] })
const visibleDoc = (user: SessionUser, id: number) => and(eq(invoices.id, id), visibleTo(user, invoices.ownerId))

/** The document `id` if this person may see it; else 404. */
async function docFor(user: SessionUser, id: number) {
  const [row] = await db.select().from(invoices).where(visibleDoc(user, id))
  if (!row) notFound('invoice')
  return row
}

/** A document with its lines and its __CUSTOMER__'s name, as this person may see them. */
async function viewFor(user: SessionUser, id: number) {
  const view = await loadView(visibleDoc(user, id), visibleTo(user, invoiceLines.ownerId), visibleTo(user, __CUSTOMERS__.ownerId), hiddenOf(user))
  if (!view) notFound('invoice')
  return view
}

/**
 * The __CUSTOMER__ `id` if this person may see it; its owner becomes the owner of the document. A document for someone
 * else's __CUSTOMER__ hands it to that person: it needs reassign on invoices in app/rights.ts (403 otherwise).
 */
async function customerFor(user: SessionUser, id: number) {
  const [row] = await db.select({ id: __CUSTOMERS__.id, ownerId: __CUSTOMERS__.ownerId }).from(__CUSTOMERS__).where(and(eq(__CUSTOMERS__.id, id), visibleTo(user, __CUSTOMERS__.ownerId)))
  if (!row) notFound('__CUSTOMER_WORD__')
  if (handsOver(user, 'invoices', { ownerId: row.ownerId }) && !can(user, 'invoices', 'reassign')) throw new HTTPException(403, { message: 'your role may not hand rows to another person' })
  return row
}

/** Lines are written with the role's own right on invoiceLines too (app/rights.ts), besides update on the document. */
function lineRight(user: SessionUser, action: 'create' | 'update' | 'delete') {
  const right = rightOf(user.role, 'invoiceLines')
  if (!right || right.rows === 'none' || !right.can.includes(action)) throw new HTTPException(403, { message: action === 'create' ? 'your role may not add this' : action === 'update' ? 'your role may not change this' : 'your role may not delete this' })
}

export const invoiceRoutes = new Hono<Env>()
  .use('*', requireUser, allow('invoices'))
  .get('/', query(listQuery), async (c) => {
    const user = c.get('user')
    const f = c.req.valid('query')
    const where = and(
      visibleTo(user, invoices.ownerId),
      f.kind === undefined ? undefined : eq(invoices.kind, f.kind),
      f.status === undefined ? undefined : eq(invoices.status, f.status),
      f.customerId === undefined ? undefined : eq(invoices.customerId, f.customerId),
      f.q ? like(invoices.number, `%${f.q}%`) : undefined,
      f.overdue ? and(inArray(invoices.status, [...OPEN]), lt(invoices.dueOn, new Date())) : undefined,
    )
    const named = nameShown(hiddenOf(user).customer)
    const rows = await db
      .select({ id: invoices.id, kind: invoices.kind, number: invoices.number, status: invoices.status, customerId: invoices.customerId, customerName: named ? __CUSTOMERS__.__NAME__ : sql<null>`null`, issuedOn: invoices.issuedOn, dueOn: invoices.dueOn, totalCents: invoices.totalCents, paidCents: invoices.paidCents, creditedCents: invoices.creditedCents })
      .from(invoices)
      .leftJoin(__CUSTOMERS__, and(eq(__CUSTOMERS__.id, invoices.customerId), visibleTo(user, __CUSTOMERS__.ownerId)))
      .where(where)
      .orderBy(...listOrder)
      .limit(f.limit)
      .offset(f.offset)
    const [{ total }] = await db.select({ total: count() }).from(invoices).where(where)
    return c.json({ rows, total })
  })
  // For a dashboard: what is owed on sent invoices, and on overdue ones. Sums over columns hidden from the role are null.
  .get('/summary', async (c) => {
    const user = c.get('user')
    const hidden = hiddenFields(c.req.raw)
    const sums = !['totalCents', 'paidCents', 'creditedCents'].some((k) => hidden.includes(k))
    const owed = sql<number>`coalesce(sum(${invoices.totalCents} - ${invoices.paidCents} - ${invoices.creditedCents}), 0)`.mapWith(Number)
    const open = and(visibleTo(user, invoices.ownerId), eq(invoices.kind, 'invoice'), inArray(invoices.status, [...OPEN]))
    const [all] = await db.select({ n: count(), owed }).from(invoices).where(open)
    const [late] = await db.select({ n: count(), owed }).from(invoices).where(and(open, lt(invoices.dueOn, new Date())))
    return c.json({ open: all.n, overdue: late.n, owedCents: sums ? all.owed : null, overdueCents: sums ? late.owed : null })
  })
  // A draft invoice of the __CUSTOMER__'s records not invoiced yet (crmrails add invoices --from <table>).
  .post('/from/:source', body(fromRecords), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
    const customer = await customerFor(user, data.customerId)
    const doc = await invoiceFromRecords(c.req.param('source'), customer, data.until ?? new Date(), (ownerColumn) => visibleTo(user, ownerColumn))
    await logActivity(user, 'invoice', doc!.id, 'created', doc!.number)
    return c.json(doc)
  })
  .get('/:id', async (c) => {
    const user = c.get('user')
    const view = await viewFor(user, Number(c.req.param('id')))
    return c.json({ ...view.doc, owedCents: view.doc.kind === 'invoice' && view.doc.totalCents != null ? owedOf(view.doc) : null, lines: strip(view.lines, hiddenOf(user).line) as typeof view.lines })
  })
  // The document for paper (HTML: the browser prints it or saves it as a PDF) and as a PDF file.
  .get('/:id/print', async (c) => c.html(printView(await viewFor(c.get('user'), Number(c.req.param('id'))))))
  .get('/:id/pdf', async (c) => {
    const view = await viewFor(c.get('user'), Number(c.req.param('id')))
    return c.body(pdfView(view).buffer as ArrayBuffer, 200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${view.doc.number}.pdf"` })
  })
  .post('/', body(input), async (c) => {
    const user = c.get('user')
    const { lines, ...data } = c.req.valid('json')
    const customer = await customerFor(user, data.customerId)
    const doc = await createDocument({ ...data, ownerId: customer.ownerId }, lines ?? [])
    await logActivity(user, 'invoice', doc!.id, 'created', doc!.number)
    return c.json(doc)
  })
  .patch('/:id', body(change), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
    if (!Object.keys(data).length) return c.json({ error: 'nothing to change: send at least one field' }, 400)
    const doc = await docFor(user, Number(c.req.param('id')))
    if (doc.status !== 'draft') return c.json({ error: 'only a draft can be changed; void it and make a new one' }, 409)
    const [row] = await db.update(invoices).set(data).where(visibleDoc(user, doc.id)).returning()
    return c.json(row)
  })
  .post('/:id/lines', body(line), async (c) => {
    lineRight(c.get('user'), 'create')
    return c.json(await addLine(await docFor(c.get('user'), Number(c.req.param('id'))), c.req.valid('json')))
  })
  .patch('/:id/lines/:lineId', body(line.partial()), async (c) => {
    lineRight(c.get('user'), 'update')
    const data = c.req.valid('json')
    if (!Object.keys(data).length) return c.json({ error: 'nothing to change: send at least one field' }, 400)
    const doc = await docFor(c.get('user'), Number(c.req.param('id')))
    const before = (await db.select({ unitCents: invoiceLines.unitCents }).from(invoiceLines).where(and(eq(invoiceLines.id, Number(c.req.param('lineId'))), eq(invoiceLines.invoiceId, doc.id))))[0]
    const line = await changeLine(doc, Number(c.req.param('lineId')), data)
    if (before && line.unitCents !== before.unitCents) {
      const what = doc.number || t('draft')
      // The prices only for readers app/rights.ts lets see them (onlyFor in ./_events), whoever changed them.
      await logEvent(c.get('user'), 'invoice', doc.id, 'updated', onlyFor('invoiceLines.unitCents', t('Price changed on {what}: {line}, {from} → {to}', { what, line: line.description, from: amount(before.unitCents), to: amount(line.unitCents) }), t('Price changed on {what}: {line}', { what, line: line.description })))
    }
    return c.json(line)
  })
  .delete('/:id/lines/:lineId', async (c) => {
    lineRight(c.get('user'), 'delete')
    await removeLine(await docFor(c.get('user'), Number(c.req.param('id'))), Number(c.req.param('lineId')))
    return c.json({ ok: true })
  })
  // Draft → sent, e-mailed to the __CUSTOMER__ (an invoice with a link to pay what is owed); a sent one is sent again.
  .post('/:id/send', async (c) => {
    const user = c.get('user')
    const sent = await sendDocument(await docFor(user, Number(c.req.param('id'))))
    await logActivity(user, 'invoice', sent.doc.id, 'updated', `${sent.doc.number}: ${sent.doc.status}`)
    return c.json(sent)
  })
  .post('/:id/void', async (c) => c.json(await voidDocument(await docFor(c.get('user'), Number(c.req.param('id'))))))
  .post('/:id/accept', async (c) => c.json(await move(await docFor(c.get('user'), Number(c.req.param('id'))), 'accepted')))
  .post('/:id/decline', async (c) => c.json(await move(await docFor(c.get('user'), Number(c.req.param('id'))), 'declined')))
  // A quote becomes a draft invoice with its lines.
  .post('/:id/invoice', async (c) => {
    const user = c.get('user')
    if (!can(user, 'invoices', 'create')) return c.json({ error: 'your role may not add this' }, 403)
    return c.json(await invoiceFromQuote(await docFor(user, Number(c.req.param('id')))))
  })
  // A credit note for a sent invoice: every line, or { lines: [{ lineId, quantity }] }.
  .post('/:id/credit', body(credit), async (c) => {
    const user = c.get('user')
    if (!can(user, 'invoices', 'create')) return c.json({ error: 'your role may not add this' }, 403)
    return c.json(await creditInvoice(await docFor(user, Number(c.req.param('id'))), c.req.valid('json').lines))
  })
  // Money that came outside the app (bank transfer, cash), maybe part of the invoice.
  .post('/:id/mark-paid', body(payment), async (c) => {
    const user = c.get('user')
    const doc = await docFor(user, Number(c.req.param('id')))
    const paid = await recordPayment(doc, c.req.valid('json').amountCents, user.id)
    // The amount only for readers who see what was paid (app/rights.ts hide), whoever recorded it.
    await logEvent(user, 'invoice', doc.id, 'updated', onlyFor('invoices.paidCents,payments.amountCents', t('Payment recorded: {amount} for {what}', { amount: amount(paid.amountCents, paid.currency), what: doc.number }), t('Payment recorded for {what}', { what: doc.number })))
    return c.json(paid)
  })
  // A secret link anyone can pay what is owed by (a new one replaces the old).
  .post('/:id/link', async (c) => c.json({ link: await payLinkFor(await docFor(c.get('user'), Number(c.req.param('id')))) }))
