// Invoices, quotes and credit notes: tests written by `crmrails add invoices`. crmrails check runs them.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { invoices, taxRates, __CUSTOMERS__ } from '../db/schema'
import { documentTotals, lineAmounts } from '../api/_invoice-math'
import { as, seed } from './harness'

const vat = (rateBp: number, inclusive = false) => seed(taxRates, { name: `VAT ${rateBp / 100}`, rateBp, inclusive, active: true })

test('sums: several rates, inclusive and exclusive, discounts; tax rounded per line or per document', () => {
  // 3 × 3.33 = 9.99, less 10 % = 8.99 (0.999 rounds to 1.00); 20 % on top = 1.80
  expect(lineAmounts({ qtyMilli: 3000, unitCents: 333, discountBp: 1000, rateBp: 2000, inclusive: false })).toEqual({ discountCents: 100, netCents: 899, taxCents: 180, grossCents: 1079 })
  // 10.00 with 7 % inside: 9.35 without tax, 0.65 tax
  expect(lineAmounts({ qtyMilli: 1000, unitCents: 1000, discountBp: 0, rateBp: 700, inclusive: true })).toEqual({ discountCents: 0, netCents: 935, taxCents: 65, grossCents: 1000 })
  // 1.5 hours at 33.33 = 49.995 → 50.00 (halves away from zero)
  expect(lineAmounts({ qtyMilli: 1500, unitCents: 3333, discountBp: 0, rateBp: 0, inclusive: false }).netCents).toBe(5000)
  const lines = [0, 1, 2].map(() => ({ qtyMilli: 1000, unitCents: 102, discountBp: 0, rateBp: 1900, inclusive: false, taxName: 'VAT' }))
  // 1.02 × 19 % = 0.1938: per line 0.19 three times = 0.57; per document 3.06 × 19 % = 0.5814 → 0.58
  expect(documentTotals(lines, 'line')).toMatchObject({ subtotalCents: 306, taxCents: 57, totalCents: 363 })
  expect(documentTotals(lines, 'document')).toMatchObject({ subtotalCents: 306, taxCents: 58, totalCents: 364 })
  // Inclusive per document: 3 × 10.70 with 7 % inside = 32.10 → 30.00 + 2.10; per line 10.00 + 0.70 each, the same
  const gross = [0, 1, 2].map(() => ({ qtyMilli: 1000, unitCents: 1070, discountBp: 0, rateBp: 700, inclusive: true, taxName: 'Reduced' }))
  expect(documentTotals(gross, 'document')).toMatchObject({ subtotalCents: 3000, taxCents: 210, totalCents: 3210 })
  expect(documentTotals(gross, 'line')).toMatchObject({ subtotalCents: 3000, taxCents: 210, totalCents: 3210 })
  const mixed = documentTotals([
    { qtyMilli: 2000, unitCents: 5000, discountBp: 500, rateBp: 2000, inclusive: false, taxName: 'VAT' },
    { qtyMilli: 1000, unitCents: 1070, discountBp: 0, rateBp: 700, inclusive: true, taxName: 'Reduced' },
  ])
  expect(mixed.taxes.map((x) => [x.name, x.netCents, x.taxCents])).toEqual([['Reduced', 1000, 70], ['VAT', 9500, 1900]])
  expect(mixed).toMatchObject({ discountCents: 500, subtotalCents: 10500, taxCents: 1970, totalCents: 12470 })
})

test('numbers: per kind and year, one after another, none shared when made at once', async () => {
  const a = await as('manager')
  const customer = await seed(__CUSTOMERS__, { ownerId: a.user.id })
  const made = await Promise.all(Array.from({ length: 8 }, () => a.request('POST', '/invoices', { customerId: customer.id })))
  const numbers = made.map((r) => r.body.number as string).sort()
  const year = new Date().getUTCFullYear()
  expect(new Set(numbers).size).toBe(8)
  const seqs = made.map((r) => r.body.seq as number).sort((x, y) => x - y)
  expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i))
  expect(numbers[0]).toMatch(new RegExp(`^[A-Z]+-(${year}|${year - 1}|${year + 1})-\\d{4}$`))
  const quote = await a.request('POST', '/invoices', { kind: 'quote', customerId: customer.id })
  expect(quote.body.number).toMatch(/^Q-\d{4}-\d{4}$/)
})

test('an invoice: lines in a draft, sent, paid in two parts, then paid; manager B sees nothing of it', async () => {
  const a = await as('manager')
  const b = await as('manager')
  const customer = await seed(__CUSTOMERS__, { ownerId: a.user.id })
  const rate = await vat(2000)
  const inv = (await a.request('POST', '/invoices', { customerId: customer.id, totalCents: 1, lines: [{ description: 'Design', quantity: 2, unitCents: 5000, taxRateId: rate.id }] })).body
  expect(inv.totalCents).toBe(12000)
  expect((await a.request('POST', `/invoices/${inv.id}/lines`, { description: 'Hosting', quantity: 1, unitCents: 1000, discountPercent: 50 })).status).toBe(200)
  expect((await a.request('GET', `/invoices/${inv.id}`)).body.totalCents).toBe(12500)
  expect((await a.request('POST', `/invoices/${inv.id}/mark-paid`, { amountCents: 100 })).status).toBe(409)
  const sent = await a.request('POST', `/invoices/${inv.id}/send`)
  expect(sent.body.doc.status).toBe('sent')
  expect((await a.request('POST', `/invoices/${inv.id}/lines`, { description: 'Late', quantity: 1, unitCents: 1 })).status).toBe(409)
  expect((await a.request('PATCH', `/invoices/${inv.id}`, { note: 'changed' })).status).toBe(409)
  expect((await a.request('POST', `/invoices/${inv.id}/mark-paid`, { amountCents: 5000 })).status).toBe(200)
  expect((await a.request('GET', `/invoices/${inv.id}`)).body).toMatchObject({ status: 'partly_paid', paidCents: 5000, owedCents: 7500 })
  expect((await a.request('POST', `/invoices/${inv.id}/mark-paid`, { amountCents: 7501 })).status).toBe(409)
  expect((await a.request('POST', `/invoices/${inv.id}/mark-paid`, { amountCents: 7500 })).status).toBe(200)
  expect((await a.request('GET', `/invoices/${inv.id}`)).body).toMatchObject({ status: 'paid', owedCents: 0 })
  expect((await a.request('POST', `/invoices/${inv.id}/void`)).status).toBe(409)
  for (const path of [`/invoices/${inv.id}`, `/invoices/${inv.id}/pdf`, `/invoices/${inv.id}/print`]) expect((await b.request('GET', path)).status).toBe(404)
  expect((await b.request('GET', '/invoices')).body.rows).toHaveLength(0)
  expect((await b.request('POST', `/invoices/${inv.id}/mark-paid`, { amountCents: 1 })).status).toBe(404)
  expect((await b.request('POST', '/invoices', { customerId: customer.id })).status).toBe(404)
})

test('a credit note lowers what is owed, never past the invoice; a quote becomes an invoice once', async () => {
  const a = await as('manager')
  const customer = await seed(__CUSTOMERS__, { ownerId: a.user.id })
  const inv = (await a.request('POST', '/invoices', { customerId: customer.id, lines: [{ description: 'Rent', quantity: 1, unitCents: 80000 }] })).body
  await a.request('POST', `/invoices/${inv.id}/send`)
  const note = await a.request('POST', `/invoices/${inv.id}/credit`, {})
  expect(note.body).toMatchObject({ kind: 'credit', status: 'sent', totalCents: 80000, creditFor: inv.id })
  expect(note.body.number).toMatch(/^CN-/)
  expect((await a.request('GET', `/invoices/${inv.id}`)).body).toMatchObject({ status: 'paid', creditedCents: 80000, owedCents: 0 })
  expect((await a.request('POST', `/invoices/${inv.id}/credit`, {})).status).toBe(409)
  const quote = (await a.request('POST', '/invoices', { kind: 'quote', customerId: customer.id, lines: [{ description: 'Kitchen', quantity: 1, unitCents: 250000 }] })).body
  expect((await a.request('POST', `/invoices/${quote.id}/invoice`)).status).toBe(409)
  await a.request('POST', `/invoices/${quote.id}/send`)
  const made = await a.request('POST', `/invoices/${quote.id}/invoice`)
  expect(made.body).toMatchObject({ kind: 'invoice', status: 'draft', totalCents: 250000, quoteId: quote.id })
  expect((await a.request('GET', `/invoices/${quote.id}`)).body.status).toBe('accepted')
  expect((await a.request('POST', `/invoices/${quote.id}/invoice`)).status).toBe(409)
  expect((await db.select().from(invoices).where(eq(invoices.quoteId, quote.id)))).toHaveLength(1)
})
