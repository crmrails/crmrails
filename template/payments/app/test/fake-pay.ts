// A payment provider for tests (crmrails add payments): no network. It keeps what it was asked to charge and signs
// webhooks with a test secret, so a test plays the provider's part:
//   const fake = useFakeProvider()   — PAYMENTS_PROVIDER=fake in this test file
//   await fake.deliver({ ref: String(payment.id), paymentId: 'p1', status: 'paid', amountCents, currency })
//   await fake.deliver(sameEvent, { signature: 'forged' })   — a delivery the provider did not send: 400
import { createHmac } from 'node:crypto'
import { api } from '../api'
import { providers, type Charge, type PaymentProvider, type WebhookResult } from '../api/_payments'

const SECRET = 'fake-provider-test-secret'
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex')
let deliveries = 0

export function useFakeProvider() {
  const charges: Charge[] = []
  const provider: PaymentProvider = {
    name: 'fake',
    async createPayment(charge, returnUrl) {
      charges.push(charge)
      const paymentId = `fake_${crypto.randomUUID()}`
      // What a provider appends when it sends the payer back; the app must not believe it.
      return { paymentId, redirectUrl: `${returnUrl}?status=paid&payment_id=${paymentId}` }
    },
    async createSubscription(charge, returnUrl) {
      charges.push(charge)
      return { paymentId: `fake_sub_${crypto.randomUUID()}`, redirectUrl: returnUrl }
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
    /** POST /api/pay/webhook/fake, signed unless `signature` says otherwise. */
    async deliver(event: WebhookResult, { signature }: { signature?: string } = {}) {
      const body = JSON.stringify(event)
      const res = await api.request('/api/pay/webhook/fake', { method: 'POST', headers: { 'content-type': 'application/json', 'x-fake-signature': signature ?? sign(body) }, body }, { ip: `fake-provider-${++deliveries}` })
      return { status: res.status, body: await res.text() }
    },
  }
}
