// Payment providers. A provider creates a payment for an order and verifies the provider's webhook.
// Payment status changes ONLY through verifyWebhook (or staff "Mark paid" for manual) — never from a redirect URL.
//   SHOP_PAYMENTS = manual (default) | stripe | yookassa. NODE_ENV=test always uses manual.
//   stripe:   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET; webhook URL /api/shop/webhook/stripe (event checkout.session.completed)
//   yookassa: YOOKASSA_SHOP_ID, YOOKASSA_SECRET_KEY; webhook URL /api/shop/webhook/yookassa (event payment.succeeded)
// A new provider = one object implementing PaymentProvider, added to `paymentProviders`. No SDKs: plain fetch.
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { orders } from '../db/schema'

type Order = typeof orders.$inferSelect
export type WebhookResult = { paymentId: string; orderId: number; status: 'paid' | 'failed'; amountCents: number; currency: string }

export interface PaymentProvider {
  name: string
  /** Start a payment; redirectUrl is where the customer pays (null: nothing to pay online). */
  createPayment(order: Order, returnUrl: string): Promise<{ paymentId: string; redirectUrl: string | null }>
  /** null: not genuine (answer 400). 'ignored': genuine, but not an event that changes an order. */
  verifyWebhook(req: Request, rawBody: string): Promise<WebhookResult | 'ignored' | null>
}

/** fetch used to talk to providers; tests replace it. */
export const payHttp = { fetch: (input: string, init?: RequestInit) => fetch(input, init) }

const env = (name: string) => {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set in .env`)
  return v
}

export const manual: PaymentProvider = {
  name: 'manual',
  createPayment: async (order) => ({ paymentId: `manual-${order.id}`, redirectUrl: null }),
  verifyWebhook: async () => null,
}

/** Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body" with the webhook secret>. 5 minutes tolerance. */
export function verifyStripeSignature(header: string, rawBody: string, secret: string, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = header.split(',').map((p) => p.trim().split('='))
  const t = Number(parts.find(([k]) => k === 't')?.[1])
  const signatures = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '')
  if (!Number.isFinite(t) || !signatures.length || Math.abs(nowSec - t) > 300) return false
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest()
  return signatures.some((s) => {
    const given = Buffer.from(s, 'hex')
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}

export const stripe: PaymentProvider = {
  name: 'stripe',
  async createPayment(order, returnUrl) {
    const form = new URLSearchParams({
      mode: 'payment',
      success_url: returnUrl,
      cancel_url: returnUrl,
      client_reference_id: String(order.id),
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': order.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(order.totalCents),
      'line_items[0][price_data][product_data][name]': `Order #${order.id}`,
    })
    const res = await payHttp.fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { authorization: `Bearer ${env('STRIPE_SECRET_KEY')}`, 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': `order-${order.id}` },
      body: form,
    })
    const body = (await res.json()) as { id?: string; url?: string; error?: { message?: string } }
    if (!res.ok || !body.id) throw new Error(`stripe: ${body.error?.message ?? res.status}`)
    return { paymentId: body.id, redirectUrl: body.url ?? null }
  },
  async verifyWebhook(req, rawBody) {
    if (!verifyStripeSignature(req.headers.get('stripe-signature') ?? '', rawBody, env('STRIPE_WEBHOOK_SECRET'))) return null
    const event = JSON.parse(rawBody) as { type?: string; data?: { object?: Record<string, unknown> } }
    const s = event.data?.object ?? {}
    if (event.type !== 'checkout.session.completed' || s.payment_status !== 'paid') return 'ignored'
    return { paymentId: String(s.id), orderId: Number(s.client_reference_id), status: 'paid', amountCents: Number(s.amount_total), currency: String(s.currency ?? '').toUpperCase() }
  },
}

const yookassaAuth = () => 'Basic ' + Buffer.from(`${env('YOOKASSA_SHOP_ID')}:${env('YOOKASSA_SECRET_KEY')}`).toString('base64')

export const yookassa: PaymentProvider = {
  name: 'yookassa',
  async createPayment(order, returnUrl) {
    const res = await payHttp.fetch('https://api.yookassa.ru/v3/payments', {
      method: 'POST',
      headers: { authorization: yookassaAuth(), 'idempotence-key': `order-${order.id}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        amount: { value: (order.totalCents / 100).toFixed(2), currency: order.currency },
        capture: true,
        confirmation: { type: 'redirect', return_url: returnUrl },
        description: `Order #${order.id}`,
        metadata: { orderId: String(order.id) },
      }),
    })
    const body = (await res.json()) as { id?: string; confirmation?: { confirmation_url?: string }; description?: string }
    if (!res.ok || !body.id) throw new Error(`yookassa: ${body.description ?? res.status}`)
    return { paymentId: body.id, redirectUrl: body.confirmation?.confirmation_url ?? null }
  },
  // The webhook body is never trusted: the payment is fetched again from YooKassa and only its answer counts.
  async verifyWebhook(_req, rawBody) {
    let id: unknown
    try {
      id = (JSON.parse(rawBody) as { object?: { id?: unknown } }).object?.id
    } catch {
      return null
    }
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) return null
    const res = await payHttp.fetch(`https://api.yookassa.ru/v3/payments/${id}`, { headers: { authorization: yookassaAuth() } })
    if (!res.ok) return null
    const p = (await res.json()) as { id: string; status: string; amount?: { value?: string; currency?: string }; metadata?: { orderId?: string } }
    if (p.status !== 'succeeded' && p.status !== 'canceled') return 'ignored'
    return {
      paymentId: p.id,
      orderId: Number(p.metadata?.orderId),
      status: p.status === 'succeeded' ? 'paid' : 'failed',
      amountCents: Math.round(Number(p.amount?.value ?? 0) * 100),
      currency: String(p.amount?.currency ?? ''),
    }
  },
}

export const paymentProviders: Record<string, PaymentProvider> = { manual, stripe, yookassa }

/** The provider new orders use. */
export function activeProvider(): PaymentProvider {
  if (process.env.NODE_ENV === 'test') return manual
  return paymentProviders[process.env.SHOP_PAYMENTS ?? 'manual'] ?? manual
}
