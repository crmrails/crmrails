// Shop rules: prices and stock on the server, contacts by e-mail, verified payments, the storefront, who sees orders.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHmac } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { api } from '../api'
import { db } from '../db/client'
import { activities, contacts, mailOutbox, orders, products, stockMoves } from '../db/schema'
import { payHttp } from '../api/_payments'
import { shopSite } from '../site/shop'
import { anon, as } from './harness'

// Nothing may leave the machine during tests: any fetch fails the test that caused it.
const realFetch = globalThis.fetch
beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error('network call during tests')
  }) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = realFetch
})

const admin = as('admin')
let n = 0
/** A product on sale (admin creates it, then restocks). */
async function product(priceCents: number, stock: number, name = `Thing ${++n}`) {
  const p = (await admin.request('POST', '/products', { name, priceCents })).body
  if (stock) await admin.request('POST', `/products/${p.id}/stock`, { delta: stock, reason: 'restock' })
  return p as { id: number; slug: string; name: string }
}
const stockOf = (id: number) => db.select().from(products).where(eq(products.id, id)).get()!.stock
const customer = (email = `${crypto.randomUUID()}@example.test`) => ({ name: 'Ann Lee', email, phone: '+100000', address: '1 Main St' })
let ip = 0
const checkout = async (json: unknown) => {
  const r = await api.request('/api/shop/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) }, { ip: `buyer-${++ip}` })
  return { status: r.status, body: (await r.json()) as { orderUrl: string; redirectUrl: string | null; error?: string } }
}
const orderOf = (orderUrl: string) => {
  const token = orderUrl.split('/').pop()!
  return db.select().from(orders).where(eq(orders.tokenHash, new Bun.CryptoHasher('sha256').update(token).digest('hex'))).get()!
}
const webhook = (provider: string, raw: string, headers: Record<string, string> = {}) =>
  api.request(`/api/shop/webhook/${provider}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: raw }, { ip: 'provider' })

describe('shop', () => {
  test('stock: never sold beyond what is there; the price comes from the database', async () => {
    const p = await product(1500, 1)
    const tooMany = await checkout({ ...customer(), items: [{ productId: p.id, qty: 2 }] })
    expect(tooMany.status).toBe(409)
    expect(tooMany.body.error).toContain(`only 1 left of ${p.name}`)
    expect(stockOf(p.id)).toBe(1)
    const first = await checkout({ ...customer(), items: [{ productId: p.id, qty: 1, priceCents: 1 }], totalCents: 1 })
    const second = await checkout({ ...customer(), items: [{ productId: p.id, qty: 1 }] })
    expect([first.status, second.status].sort()).toEqual([200, 409])
    expect(stockOf(p.id)).toBe(0)
    expect(orderOf(first.body.orderUrl).totalCents).toBe(1500)
    const two = await product(250, 5)
    const multi = await checkout({ ...customer(), items: [{ productId: two.id, qty: 3 }] })
    expect(orderOf(multi.body.orderUrl).totalCents).toBe(750)
    await admin.request('PATCH', `/products/${two.id}`, { active: false })
    expect((await checkout({ ...customer(), items: [{ productId: two.id, qty: 1 }] })).status).toBe(400)
  })

  test('customers land in contacts by e-mail, whatever the letter case', async () => {
    const p = await product(100, 10)
    const email = `Mixed.${crypto.randomUUID()}@Example.test`
    const a = orderOf((await checkout({ ...customer(email), items: [{ productId: p.id, qty: 1 }] })).body.orderUrl)
    const b = orderOf((await checkout({ ...customer(email.toUpperCase()), items: [{ productId: p.id, qty: 1 }] })).body.orderUrl)
    expect(a.contactId).toBe(b.contactId)
    expect(db.select().from(contacts).where(eq(contacts.id, a.contactId)).all().length).toBe(1)
    const tab = (await admin.request('GET', `/orders?contactId=${a.contactId}`)).body
    expect(tab.map((o: { id: number }) => o.id).sort()).toEqual([a.id, b.id].sort())
  })

  test('stripe: a signed webhook pays once; bad or stale signatures and wrong amounts do not', async () => {
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
    const p = await product(4200, 5)
    const order = orderOf((await checkout({ ...customer(), items: [{ productId: p.id, qty: 1 }] })).body.orderUrl)
    const event = (amount: number) => JSON.stringify({ type: 'checkout.session.completed', data: { object: { id: `cs_${order.id}`, client_reference_id: String(order.id), payment_status: 'paid', amount_total: amount, currency: order.currency.toLowerCase() } } })
    const sign = (raw: string, t = Math.floor(Date.now() / 1000), secret = 'whsec_test') => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`
    const wrongAmount = event(1)
    expect((await webhook('stripe', wrongAmount, { 'stripe-signature': sign(wrongAmount) })).status).toBe(200)
    expect(db.select().from(orders).where(eq(orders.id, order.id)).get()!.status).toBe('pending_payment')
    expect(db.select().from(activities).where(eq(activities.entityId, order.contactId)).all().some((a) => a.summary.includes('payment mismatch'))).toBe(true)
    const raw = event(4200)
    expect((await webhook('stripe', raw, { 'stripe-signature': sign(raw, undefined, 'whsec_other') })).status).toBe(400)
    expect((await webhook('stripe', raw, { 'stripe-signature': sign(raw, Math.floor(Date.now() / 1000) - 600) })).status).toBe(400)
    expect((await webhook('stripe', raw, { 'stripe-signature': sign(raw) })).status).toBe(200)
    const paid = db.select().from(orders).where(eq(orders.id, order.id)).get()!
    expect(paid.status).toBe('paid')
    expect((await webhook('stripe', raw, { 'stripe-signature': sign(raw) })).status).toBe(200)
    expect(db.select().from(orders).where(eq(orders.id, order.id)).get()!.paidAt?.getTime()).toBe(paid.paidAt!.getTime())
    // Paying sends a confirmation e-mail (logged, not sent, in tests).
    const email = db.select({ email: contacts.email }).from(contacts).where(eq(contacts.id, order.contactId)).get()!.email!
    const mails = db.select().from(mailOutbox).where(eq(mailOutbox.to, email)).all()
    expect(mails.length).toBe(1)
    expect(mails[0].status).toBe('logged')
  })

  test('yookassa: the webhook body is not trusted; only the payment fetched back counts', async () => {
    process.env.YOOKASSA_SHOP_ID = 'test-shop'
    process.env.YOOKASSA_SECRET_KEY = 'test-key'
    const p = await product(999, 5)
    const order = orderOf((await checkout({ ...customer(), items: [{ productId: p.id, qty: 1 }] })).body.orderUrl)
    const realHttp = payHttp.fetch
    let status = 'pending'
    payHttp.fetch = async (url: string) => {
      expect(url).toBe('https://api.yookassa.ru/v3/payments/pay-1')
      return Response.json({ id: 'pay-1', status, amount: { value: '9.99', currency: order.currency }, metadata: { orderId: String(order.id) } })
    }
    try {
      const claim = JSON.stringify({ event: 'payment.succeeded', object: { id: 'pay-1', status: 'succeeded', amount: { value: '9.99', currency: order.currency }, metadata: { orderId: String(order.id) } } })
      expect((await webhook('yookassa', claim)).status).toBe(200)
      expect(db.select().from(orders).where(eq(orders.id, order.id)).get()!.status).toBe('pending_payment')
      status = 'succeeded'
      expect((await webhook('yookassa', claim)).status).toBe(200)
      expect(db.select().from(orders).where(eq(orders.id, order.id)).get()!.status).toBe('paid')
    } finally {
      payHttp.fetch = realHttp
    }
  })

  test('cancel returns stock; unpaid orders expire on the next shop request', async () => {
    const p = await product(100, 3)
    const order = orderOf((await checkout({ ...customer(), items: [{ productId: p.id, qty: 2 }] })).body.orderUrl)
    expect(stockOf(p.id)).toBe(1)
    expect((await admin.request('PATCH', `/orders/${order.id}/status`, { status: 'cancelled' })).body.status).toBe('cancelled')
    expect(stockOf(p.id)).toBe(3)
    expect(db.select().from(stockMoves).where(and(eq(stockMoves.orderId, order.id), eq(stockMoves.reason, 'cancel'))).get()?.delta).toBe(2)
    const late = orderOf((await checkout({ ...customer(), items: [{ productId: p.id, qty: 3 }] })).body.orderUrl)
    db.update(orders).set({ createdAt: new Date(Date.now() - 31 * 60_000) }).where(eq(orders.id, late.id)).run()
    await anon().request('GET', '/shop/products')
    expect(db.select().from(orders).where(eq(orders.id, late.id)).get()!.status).toBe('cancelled')
    expect(stockOf(p.id)).toBe(3)
  })

  test('storefront pages: title, description, canonical, JSON-LD, sitemap, escaping', async () => {
    const p = await product(1234, 2, '<script>alert(1)</script> Lamp')
    await admin.request('PATCH', `/products/${p.id}`, { description: 'A lamp that "glows" & warms' })
    const res = await shopSite.request(`/shop/p/${p.slug}`)
    const page = await res.text()
    expect(res.status).toBe(200)
    expect(page).toContain('<title>&lt;script&gt;alert(1)&lt;/script&gt; Lamp')
    expect(page).toContain('<meta name="description" content="A lamp that &quot;glows&quot; &amp; warms"')
    expect(page).toContain(`<link rel="canonical" href="http://localhost:3000/shop/p/${p.slug}"`)
    expect(page).toContain('"@type":"Product"')
    expect(page).not.toContain('<script>alert(1)</script>')
    const hidden = await product(1, 1, 'Hidden thing')
    await admin.request('PATCH', `/products/${hidden.id}`, { active: false })
    const sitemap = await (await shopSite.request('/sitemap.xml')).text()
    expect(sitemap).toContain(`/shop/p/${p.slug}`)
    expect(sitemap).not.toContain(hidden.slug)
    expect((await shopSite.request(`/shop/p/${hidden.slug}`)).status).toBe(404)
  })

  test('the order link shows status, never contact details', async () => {
    const p = await product(500, 2)
    const email = `${crypto.randomUUID()}@example.test`
    const placed = (await checkout({ ...customer(email), items: [{ productId: p.id, qty: 1 }] })).body
    expect((await anon().request('GET', '/shop/orders/not-a-real-token')).status).toBe(404)
    const view = await anon().request('GET', `/api${placed.orderUrl}`.replace('/api/shop/order/', '/shop/orders/'))
    expect(view.status).toBe(200)
    expect(view.body.status).toBe('pending_payment')
    const text = JSON.stringify(view.body)
    expect(text).not.toContain(email)
    expect(text).not.toContain('+100000')
    expect(text).not.toContain('1 Main St')
    expect((await shopSite.request(placed.orderUrl)).status).toBe(200)
  })

  test('managers see only the orders they handle; only admins edit the catalog', async () => {
    const a = as('manager')
    const b = as('manager')
    const email = `${crypto.randomUUID()}@example.test`
    await a.request('POST', '/contacts', { name: 'Regular', email })
    const p = await product(700, 2)
    process.env.SHOP_ASSIGN = 'contact-owner'
    try {
      const order = orderOf((await checkout({ ...customer(email), items: [{ productId: p.id, qty: 1 }] })).body.orderUrl)
      expect(order.ownerId).toBe(a.user.id)
      expect((await a.request('GET', `/orders/${order.id}`)).status).toBe(200)
      expect((await b.request('GET', `/orders/${order.id}`)).status).toBe(404)
      expect((await b.request('POST', `/orders/${order.id}/mark-paid`)).status).toBe(404)
      expect((await a.request('POST', `/orders/${order.id}/mark-paid`)).body.status).toBe('paid')
    } finally {
      delete process.env.SHOP_ASSIGN
    }
    expect((await a.request('PATCH', `/products/${p.id}`, { name: 'Mine' })).status).toBe(403)
    expect((await a.request('POST', '/products', { name: 'New', priceCents: 1 })).status).toBe(403)
    expect((await admin.request('PATCH', `/products/${p.id}`, { name: 'Renamed' })).status).toBe(200)
    expect((await anon().request('GET', '/products')).status).toBe(401)
  })
})
