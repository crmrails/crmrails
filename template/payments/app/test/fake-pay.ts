// A payment provider for tests (crmrails add payments): no network. It keeps what it was asked to charge and signs
// webhooks with a test secret, so a test plays the provider's part:
//   const fake = useFakeProvider()   — PAYMENTS_PROVIDER=fake in this test file
//   await fake.deliver({ ref: String(payment.id), paymentId: 'p1', status: 'paid', amountCents, currency })
//   await fake.deliver(sameEvent, { signature: 'forged' })   — a delivery the provider did not send: 400
//   fake.checkouts.get(paymentId)   — a checkout it opened: open, paid or closed (Pay again gives the open one back)
import { createHmac } from 'node:crypto'
import { api } from '../api'
import { providers, type Charge, type PaymentProvider, type WebhookResult } from '../api/_payments'

const SECRET = 'fake-provider-test-secret'
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex')
let deliveries = 0

export function useFakeProvider() {
  const charges: Charge[] = []
  // Each checkout it opened: open until paid (fake.payCheckout) or closed.
  const checkouts = new Map<string, { charge: Charge; redirectUrl: string; subscription: boolean; state: 'open' | 'paid' | 'closed' }>()
  const provider: PaymentProvider = {
    name: 'fake',
    async createPayment(charge, returnUrl) {
      charges.push(charge)
      const paymentId = `fake_${crypto.randomUUID()}`
      // What a provider appends when it sends the payer back; the app must not believe it.
      const redirectUrl = `${returnUrl}?status=paid&payment_id=${paymentId}`
      checkouts.set(paymentId, { charge, redirectUrl, subscription: false, state: 'open' })
      return { paymentId, redirectUrl }
    },
    async createSubscription(charge, returnUrl) {
      charges.push(charge)
      const paymentId = `fake_sub_${crypto.randomUUID()}`
      checkouts.set(paymentId, { charge, redirectUrl: returnUrl, subscription: true, state: 'open' })
      return { paymentId, redirectUrl: returnUrl }
    },
    async checkout(paymentId) {
      const c = checkouts.get(paymentId)
      if (c?.state !== 'open') return { state: c?.state ?? 'closed' }
      return { state: 'open', redirectUrl: c.redirectUrl, amountCents: c.charge.amountCents, currency: c.charge.currency, subscription: c.subscription }
    },
    async closeCheckout(paymentId) {
      const c = checkouts.get(paymentId)
      if (c?.state === 'paid') return false
      if (c) c.state = 'closed'
      return true
    },
    async verifyWebhook(req, rawBody) {
      if (req.headers.get('x-fake-signature') !== sign(rawBody)) return null
      return JSON.parse(rawBody) as WebhookResult
    },
  }
  providers.fake = provider
  process.env.PAYMENTS_PROVIDER = 'fake'
  return {
    charges,
    checkouts,
    /** POST /api/pay/webhook/fake, signed unless `signature` says otherwise. */
    async deliver(event: WebhookResult, { signature }: { signature?: string } = {}) {
      const body = JSON.stringify(event)
      const res = await api.request('/api/pay/webhook/fake', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fake-signature': signature ?? sign(body) }, body }, { ip: `fake-provider-${++deliveries}` })
      return { status: res.status, body: await res.text() }
    },
  }
}
