// crmrails:public — the storefront API for visitors: catalog, checkout, order status by secret link, payment webhooks.
// Returns only what a stranger may see: explicit catalog columns, and an order only by its secret token.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, desc, eq, inArray } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, orderItems, orders, productImages, products } from '../db/schema'
import { rateLimit } from './_guard'
import { body } from './_validate'
import { sendStored } from './_files'
import { cancelOrder, expireUnpaid, hashToken, markPaid, placeOrder, shopCurrency, siteUrl } from './_shop'
import { activeProvider, paymentProviders } from './_payments'

/** Catalog columns a visitor may see. */
export const publicProduct = { id: products.id, slug: products.slug, name: products.name, description: products.description, priceCents: products.priceCents, stock: products.stock }

/** Image names (the file part of the stored path) of these products, in display order. */
export async function imagesOf(productIds: number[]) {
  const rows = productIds.length
    ? await db
        .select({ productId: productImages.productId, path: productImages.path })
        .from(productImages)
        .where(inArray(productImages.productId, productIds))
        .orderBy(asc(productImages.position), asc(productImages.id))
    : []
  return (id: number) => rows.filter((r) => r.productId === id).map((r) => r.path.split('/').pop()!)
}

export async function activeProducts() {
  const rows = await db.select(publicProduct).from(products).where(eq(products.active, true)).orderBy(desc(products.id))
  const images = await imagesOf(rows.map((r) => r.id))
  return rows.map(({ stock, ...p }) => ({ ...p, inStock: stock > 0, images: images(p.id) }))
}

export async function activeProduct(slug: string) {
  return (await activeProducts()).find((p) => p.slug === slug)
}

const checkout = z.object({
  items: z.array(z.object({ productId: z.number().int().positive(), qty: z.number().int().min(1).max(99) })).min(1).max(50),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(200),
  phone: z.string().trim().min(3).max(50),
  address: z.string().trim().min(3).max(1000),
  comment: z.string().trim().max(2000).optional(),
  website: z.string().optional(), // honeypot: hidden in the form, only bots fill it
})

export const shopRoutes = new Hono()
  .use('*', async (_c, next) => {
    await expireUnpaid()
    await next()
  })
  .get('/config', async (c) => c.json({ currency: shopCurrency() }))
  .get('/products', async (c) => c.json(await activeProducts()))
  .get('/products/:slug', rateLimit({ max: 120, windowSec: 60 }), async (c) => {
    const p = await activeProduct(c.req.param('slug'))
    if (!p) throw new HTTPException(404, { message: 'product not found' })
    return c.json(p)
  })
  // Only images of active products; never a path, only a stored file name.
  .get('/images/:name', rateLimit({ max: 600, windowSec: 60 }), async (c) => {
    const name = c.req.param('name')
    if (!/^[\w-]+\.(jpg|png|webp)$/.test(name)) throw new HTTPException(404, { message: 'not found' })
    const [row] = await db
      .select({ path: productImages.path })
      .from(productImages)
      .innerJoin(products, eq(products.id, productImages.productId))
      .where(and(eq(productImages.path, `products/${name}`), eq(products.active, true)))
    if (!row) throw new HTTPException(404, { message: 'not found' })
    const mime = name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg'
    return sendStored(c, row.path, { name, mime, inline: true, cache: 'public, max-age=86400' })
  })
  .post('/checkout', rateLimit({ max: 10, windowSec: 600 }), body(checkout), async (c) => {
    const { website, items, ...customer } = c.req.valid('json')
    if (website) return c.json({ orderUrl: '/shop', redirectUrl: null }) // bot: pretend success, store nothing
    const { order, token } = await placeOrder(items, customer)
    const orderUrl = `/shop/order/${token}`
    try {
      const payment = await activeProvider().createPayment(order, `${siteUrl()}${orderUrl}`)
      await db.update(orders).set({ paymentId: payment.paymentId }).where(eq(orders.id, order.id))
      return c.json({ orderUrl, redirectUrl: payment.redirectUrl })
    } catch (e) {
      console.error(e)
      await cancelOrder(order, null, 'payment could not start')
      throw new HTTPException(502, { message: 'payment could not start; nothing was charged, please try again' })
    }
  })
  // The customer's order page reads this: status and items, never the e-mail, phone or address.
  .get('/orders/:token', rateLimit({ max: 30, windowSec: 60 }), async (c) => {
    const [order] = await db.select().from(orders).where(eq(orders.tokenHash, hashToken(c.req.param('token'))))
    if (!order) throw new HTTPException(404, { message: 'order not found' })
    const items = await db.select({ name: orderItems.name, priceCents: orderItems.priceCents, qty: orderItems.qty }).from(orderItems).where(eq(orderItems.orderId, order.id))
    const [contact] = await db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, order.contactId))
    return c.json({ number: order.id, status: order.status, items, totalCents: order.totalCents, currency: order.currency, firstName: (contact?.name ?? '').split(' ')[0], createdAt: order.createdAt })
  })
  // Payment providers call this. The body is checked by the provider (signature, or asking the provider back).
  .post('/webhook/:provider', rateLimit({ max: 300, windowSec: 60 }), async (c) => {
    const provider = paymentProviders[c.req.param('provider')]
    if (!provider || provider.name === 'manual') throw new HTTPException(404, { message: 'unknown provider' })
    const raw = await c.req.text()
    const result = await provider.verifyWebhook(c.req.raw, raw)
    if (!result) throw new HTTPException(400, { message: 'webhook not verified' })
    if (result === 'ignored' || result.status !== 'paid') return c.json({ ok: true })
    const [order] = await db.select().from(orders).where(eq(orders.id, result.orderId))
    if (!order) throw new HTTPException(404, { message: 'order not found' })
    await markPaid(order, result)
    return c.json({ ok: true })
  })
