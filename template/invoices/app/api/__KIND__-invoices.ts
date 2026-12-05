// crmrails:account __KIND__
// The invoices and quotes of __KIND__ accounts (crmrails add invoices --accounts __KIND__): those of their own __CUSTOMER__,
// once sent (never drafts), with lines, the PDF, and paying what is still owed online. Every query keeps
// mine(c.get('account'), invoices.customerId); the amount comes from the invoice, never from the request.
// crmrails check calls these routes as another __KIND__ and as staff, and fails on a leak.
import { Hono } from 'hono'
import { z } from 'zod'
import { and, count, eq, ne } from 'drizzle-orm'
import { db } from '../db/client'
import { invoiceLines, invoices, __CUSTOMERS__ } from '../db/schema'
import { query } from './_validate'
import { notFound } from './_owned'
import { allowAccount, mine, requireAccount, type AccountEnv } from './___KIND__'
import { ACCOUNT_RIGHTS } from '../rights'
import { chargeFor, returnUrl, startPayment } from './_billing'
import { listOrder, loadView, owedOf, pdfView, type Hidden } from './_invoices'

const page = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50), offset: z.coerce.number().int().min(0).default(0) })
/** What they see of a document in the list: no owner, no internal links. */
const fields = { id: invoices.id, kind: invoices.kind, number: invoices.number, status: invoices.status, issuedOn: invoices.issuedOn, dueOn: invoices.dueOn, totalCents: invoices.totalCents, paidCents: invoices.paidCents, creditedCents: invoices.creditedCents }
const rights = ACCOUNT_RIGHTS['__KIND__']?.rights ?? {}
const hidden: Hidden = { doc: rights.invoices?.hide ?? [], line: rights.invoiceLines?.hide ?? [], customer: rights.__CUSTOMERS__?.hide ?? [] }
/** Their documents: of their own __CUSTOMER__, and sent (a draft is still being written). */
const theirs = (account: AccountEnv['Variables']['account']) => and(mine(account, invoices.customerId), ne(invoices.status, 'draft'))

async function viewOf(account: AccountEnv['Variables']['account'], id: number) {
  const view = await loadView(and(eq(invoices.id, id), theirs(account)), mine(account, invoiceLines.customerId), mine(account, __CUSTOMERS__.id), hidden)
  if (!view) notFound('invoice')
  return view
}

export const __KIND__InvoiceRoutes = new Hono<AccountEnv>()
  .use('*', requireAccount)
  // What app/rights.ts ACCOUNT_RIGHTS.__KIND__ gives them on invoices (403 otherwise), without the columns it hides.
  .get('/', allowAccount('invoices'), query(page), async (c) => {
    const f = c.req.valid('query')
    const where = theirs(c.get('account'))
    const rows = await db.select(fields).from(invoices).where(where).orderBy(...listOrder).limit(f.limit).offset(f.offset)
    const [{ total }] = await db.select({ total: count() }).from(invoices).where(where)
    return c.json({ rows, total })
  })
  .get('/:id', allowAccount('invoices'), async (c) => {
    const { doc, lines } = await viewOf(c.get('account'), Number(c.req.param('id')))
    const { ownerId: _owner, ...shown } = doc
    return c.json({ ...shown, owedCents: doc.kind === 'invoice' ? owedOf(doc) : null, lines: lines.map(({ ownerId: _o, source: _s, ...l }) => l) })
  })
  .get('/:id/pdf', allowAccount('invoices'), async (c) => {
    const view = await viewOf(c.get('account'), Number(c.req.param('id')))
    return c.body(pdfView(view).buffer as ArrayBuffer, 200, { 'content-type': 'application/pdf', 'content-disposition': `inline; filename="${view.doc.number}.pdf"` })
  })
  // Pay what is still owed: the provider's page gets the invoice's own amount; they come back to their invoices.
  .post('/:id/pay', async (c) => {
    if (!rights.invoices?.can.includes('read')) return c.json({ error: 'your role has no access to this' }, 403)
    const { doc } = await viewOf(c.get('account'), Number(c.req.param('id')))
    if (doc.kind !== 'invoice' || !['sent', 'partly_paid'].includes(doc.status) || owedOf(doc) <= 0) return c.json({ error: 'nothing is owed on this' }, 409)
    const charge = await chargeFor('invoices', { id: doc.id, ownerId: doc.ownerId, amountCents: owedOf(doc) })
    return c.json(await startPayment(charge, returnUrl('/__KIND__/invoices')))
  })
