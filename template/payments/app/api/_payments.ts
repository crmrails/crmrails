// Payment providers (crmrails add payments). A provider starts a payment on its own page and tells the app, by a signed
// webhook, what happened to it. The ledger (app/api/_billing.ts) does the rest the same way for every provider.
//   PAYMENTS_PROVIDER=manual (default) | stripe | <a name in `providers`>
//   stripe: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET; webhook URL <APP_URL>/api/pay/webhook/stripe with the events
//           checkout.session.completed, checkout.session.async_payment_succeeded, checkout.session.async_payment_failed,
//           checkout.session.expired, invoice.paid, charge.refunded
// Another provider (PayPal, Mollie, Paddle, a bank): one file app/api/_pay-<name>.ts with an object that implements
// PaymentProvider, added to `providers` below. Recipe: bunx crmrails help payments. No SDKs needed: plain fetch.
import { createHmac, timingSafeEqual } from 'node:crypto'

/** What to charge: built by the server from the paid row, never from a request. */
export type Charge = {
  /** The app's reference: the payment id, or "<table>:<row id>" for a subscription. Send it to the provider; it comes back in the webhook. */
  ref: string
  amountCents: number
  /** ISO code, upper case: USD, EUR. */
  currency: string
  /** What the payer sees on the provider's page. */
  title: string
}

/** A verified webhook about one payment. amountCents of a refund is the total refunded so far. */
export type WebhookResult = {
  /** The provider's id of the payment (a session, a payment intent, an invoice). */
  paymentId: string
  /** The Charge.ref sent when the payment started; null when the event carries none (refunds: found by paymentId). */
  ref: string | null
  status: 'paid' | 'failed' | 'refunded'
  amountCents: number
  currency: string
  /** The provider's id of this event: a second delivery of it changes nothing. Without one, paymentId + status + amount is used. */
  eventId?: string
}

/** What became of a checkout a payment was started with (PaymentProvider.checkout). */
export type Checkout = { state: 'open'; redirectUrl: string; amountCents: number; currency: string; subscription: boolean } | { state: 'paid' | 'closed' }

export interface PaymentProvider {
  name: string
  /** Start a payment; the payer goes to redirectUrl and comes back to returnUrl. redirectUrl null: nothing online (manual). */
  createPayment(charge: Charge, returnUrl: string): Promise<{ paymentId: string; redirectUrl: string | null }>
  /** A monthly charge kept by the provider (card on file); webhooks then report each month as paid. Optional. */
  createSubscription?(charge: Charge, returnUrl: string): Promise<{ paymentId: string; redirectUrl: string | null }>
  /**
   * An earlier checkout of this payment (its paymentId): still open (its page, amount, currency, whether it is a
   * subscription), paid (the webhook may still be on its way) or closed. Optional: without it every Pay opens a new one.
   */
  checkout?(paymentId: string): Promise<Checkout>
  /** Close an open checkout so it can no longer be paid; false when it could not (paid meanwhile). Optional. */
  closeCheckout?(paymentId: string): Promise<boolean>
  /**
   * Check the request really comes from the provider (a signature, or by asking the provider back) and read it.
   * null: not genuine (answered 400, nothing changes). 'ignored': genuine, but nothing to record.
   */
  verifyWebhook(req: Request, rawBody: string): Promise<WebhookResult | 'ignored' | null>
}

/** fetch used to talk to providers; tests replace it. */
export const payHttp = { fetch: (input: string, init?: RequestInit) => fetch(input, init) }

function env(name: string) {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set in .env`)
  return v
}

/** Bank transfer or cash: nothing happens online; staff press "Mark paid" when the money is there. */
export const manual: PaymentProvider = {
  name: 'manual',
  createPayment: async (charge) => ({ paymentId: `manual-${charge.ref}`, redirectUrl: null }),
  verifyWebhook: async () => null,
}

/** Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body" with the webhook secret>; 5 minutes tolerance. */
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

/** A request to the Stripe API: a form POSTed, or a GET without one. */
async function stripeApi(path: string, form?: URLSearchParams) {
  // STRIPE_API_URL: another address of the same API (stripe-mock, a test double); unset in production.
  const res = await payHttp.fetch(`${process.env.STRIPE_API_URL ?? 'https://api.stripe.com'}/v1/${path}`, {
    method: form ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${env('STRIPE_SECRET_KEY')}`, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: form,
  })
  return { ok: res.ok, status: res.status, body: (await res.json()) as StripeObject & { id?: string; url?: string; error?: { message?: string } } }
}

async function stripeCall(path: string, form: URLSearchParams) {
  const { ok, status, body } = await stripeApi(path, form)
  if (!ok || !body.id) throw new Error(`stripe: ${body.error?.message ?? status}`)
  return { paymentId: body.id, redirectUrl: body.url ?? null }
}

function checkoutForm(charge: Charge, returnUrl: string, mode: 'payment' | 'subscription') {
  const form = new URLSearchParams({
    mode,
    success_url: returnUrl,
    cancel_url: returnUrl,
    client_reference_id: charge.ref,
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': charge.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(charge.amountCents),
    'line_items[0][price_data][product_data][name]': charge.title,
  })
  if (mode === 'subscription') {
    form.set('line_items[0][price_data][recurring][interval]', 'month')
    form.set('subscription_data[metadata][crmrails_ref]', charge.ref)
  }
  return form
}

type StripeObject = Record<string, unknown> & { metadata?: Record<string, string> }
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

/** Stripe Checkout Sessions; one-time payments and monthly subscriptions. */
export const stripe: PaymentProvider = {
  name: 'stripe',
  createPayment: (charge, returnUrl) => stripeCall('checkout/sessions', checkoutForm(charge, returnUrl, 'payment')),
  createSubscription: (charge, returnUrl) => stripeCall('checkout/sessions', checkoutForm(charge, returnUrl, 'subscription')),
  async checkout(paymentId) {
    // Only a Checkout Session (cs_…) can be given again; a payment intent (pi_…) means it was paid.
    if (!paymentId.startsWith('cs_')) return { state: 'paid' }
    const { ok, status, body: s } = await stripeApi(`checkout/sessions/${encodeURIComponent(paymentId)}`)
    if (status === 404) return { state: 'closed' }
    if (!ok) throw new Error(`stripe: ${s.error?.message ?? status}`)
    if (s.status === 'open' && typeof s.url === 'string') return { state: 'open', redirectUrl: s.url, amountCents: Number(s.amount_total), currency: String(s.currency ?? ''), subscription: s.mode === 'subscription' }
    return { state: s.status === 'complete' ? 'paid' : 'closed' }
  },
  async closeCheckout(paymentId) {
    if (!paymentId.startsWith('cs_')) return false
    const { ok } = await stripeApi(`checkout/sessions/${encodeURIComponent(paymentId)}/expire`, new URLSearchParams())
    // Expired already counts as closed; a session paid meanwhile cannot be expired.
    return ok || (await stripe.checkout!(paymentId)).state === 'closed'
  },
  async verifyWebhook(req, rawBody) {
    if (!verifyStripeSignature(req.headers.get('stripe-signature') ?? '', rawBody, env('STRIPE_WEBHOOK_SECRET'))) return null
    const event = JSON.parse(rawBody) as { id?: string; type?: string; data?: { object?: StripeObject } }
    const o = event.data?.object ?? {}
    const eventId = str(event.id) ?? undefined
    const currency = String(o.currency ?? '').toUpperCase()
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        // Subscriptions are recorded from invoice.paid, once per month; their checkout session is not a payment of its own.
        if (o.mode !== 'payment' || o.payment_status !== 'paid') return 'ignored'
        return { paymentId: str(o.payment_intent) ?? String(o.id), ref: str(o.client_reference_id), status: 'paid', amountCents: Number(o.amount_total), currency, eventId }
      case 'checkout.session.async_payment_failed':
      case 'checkout.session.expired':
        return { paymentId: String(o.id), ref: str(o.client_reference_id), status: 'failed', amountCents: Number(o.amount_total ?? 0), currency, eventId }
      case 'invoice.paid': {
        const parent = o.parent as { subscription_details?: { metadata?: Record<string, string> } } | undefined
        const details = o.subscription_details as { metadata?: Record<string, string> } | undefined
        const ref = parent?.subscription_details?.metadata?.crmrails_ref ?? details?.metadata?.crmrails_ref ?? null
        if (!ref) return 'ignored'
        return { paymentId: str(o.payment_intent) ?? String(o.id), ref, status: 'paid', amountCents: Number(o.amount_paid), currency, eventId }
      }
      case 'charge.refunded':
        return { paymentId: str(o.payment_intent) ?? String(o.id), ref: null, status: 'refunded', amountCents: Number(o.amount_refunded), currency, eventId }
      default:
        return 'ignored'
    }
  },
}

/** Every provider the webhook route accepts (/api/pay/webhook/<name>). Add yours here. */
export const providers: Record<string, PaymentProvider> = { manual, stripe }

/** The provider new payments start with: PAYMENTS_PROVIDER in .env, read on every call. */
export function activeProvider(): PaymentProvider {
  const name = process.env.PAYMENTS_PROVIDER ?? 'manual'
  const provider = providers[name]
  if (!provider) throw new Error(`PAYMENTS_PROVIDER=${name}: no such provider in app/api/_payments.ts (${Object.keys(providers).join(', ')})`)
  return provider
}
