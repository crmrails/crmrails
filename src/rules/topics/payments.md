# Payments: invoices, class packs, monthly fees, any provider

    bunx crmrails add entity invoices title:text:required amount:money:required client:ref:clients
    bunx crmrails add payments invoices --amount amount

    bunx crmrails add entity packs client:ref:clients:required classes:int:required price:money:required
    bunx crmrails add entity visits day:date:required client:ref:clients:required
    bunx crmrails add payments packs --kind package --uses visits

    bunx crmrails add entity memberships student:text:required fee:money:required family:ref:families:required
    bunx crmrails add accounts parent --record families --sees memberships
    bunx crmrails add payments memberships --amount fee --for parent --kind subscription

- A `payments` row is one charge: the paid row (`paidTable`, `paidId`), `period` ('' or '2026-12'), `amountCents`, `currency`, `status`, `provider`, `providerId`, `ownerId` (the row's owner; a charge moves with its row to a new owner, and staff routes find a charge only while the caller also sees its row: `ofVisibleRows` in app/api/payments.ts, so a role with rights on `payments` but none on the paid table sees none of its charges). A role with `rows: 'all'` on `payments` (admins) also sees the charges whose row was deleted or whose table left PAYABLE, marked `rowGone`, to refund them; paying, linking or marking them paid answers 409. Statuses: `due` → `pending` (sent to the provider) → `paid` or `failed` (can be paid again) → `refunded`. One open checkout per charge: Pay pressed again (by staff, a pay link or an account) gives the checkout that is still open; one for another amount, and those of the row's charges set aside, are closed at the provider first. A pay link of a deleted row answers 404.
- A charge becomes paid only in `applyWebhook` (app/api/_billing.ts), after the provider's `verifyWebhook` accepted the request, or by staff "Mark paid" (bank transfer, cash). The page the payer comes back to only shows the status. Each event is applied once (`payment_events`, unique per provider and event id). A provider confirming another payment of a charge paid already (marked paid by hand, or a second checkout) keeps the charge paid and notes `overpaid by …; refund that payment at <provider>` in `problem` (outcome `paid twice`).
- The amount comes from the row: `PAYABLE.<table>.rows` in app/api/_payable.ts. Routes take a table and an id, never an amount. A webhook whose amount or currency differs from the charge leaves it unpaid and fills `problem`.
- Staff: a Payments tab on the record page (charge, "Pay online", "Pay link", "Mark paid", "Mark refunded" for manual ones), /#/payments. API: `/api/payments` (`GET /`, `/setup`, `POST /charge {table,id}`, `/:id/pay`, `/:id/link`, `/:id/mark-paid`, `/:id/mark-refunded`, `/subscribe {table,id}`).
- Pay link: shown once, a new one replaces it; whoever has it sees the amount and the status (`/#/pay/<token>`, `GET|POST /api/pay/link/:token`, rate-limited) and nothing of the row.
- `--for <kind>` (an account kind that `--sees` the table): /#/<kind>/payments lists their charges, what is due, and their rows with no charge yet, each with Pay. Routes: app/api/<kind>-payments.ts, every query `mine(c.get('account'), payments.<recordKey>)` and `ofTheirRows` (the row is still theirs); a PATCH that links the row to another record takes its due and failed charges to that record's accounts; one being paid (`pending`) stays with whoever started it, and the new payer's Pay closes its checkout first (`releasePending`, 409 if it was paid meanwhile). A payer keeps seeing the charges they paid of a row that went to someone else; a row paid by anyone is not listed as not billed.
- `--kind package`: the table needs a required link (who holds the credits) and an int field (`--count`). Paid: a row `in` of `<singular>Credits` with that count; refunded: an `out` row (the balance may go below 0). `<holder>.<count>Left` is a total with `--min 0` (`crmrails help totals`). `--uses visits`: each POST /api/visits takes one in its transaction, 409 and nothing saved when none is left; in routes you write call `take<Singular>Credit(tx, holderId, ownerId, note)` from _payable.ts. A deleted visit gives nothing back: add an `in` row on the credits page.
- `--kind subscription`: app/jobs/<table>Charges.ts adds a `due` charge per row on the 1st (once per row and month, APP_TZ); `PAYABLE.<table>.active` (an SQL filter) picks the rows. "Card subscription" starts one at the provider where it has them (Stripe); each `invoice.paid` pays the oldest open month of that row. Cancelling is done in the provider's dashboard.
- Business rules on payment: `onPaid(tx, payment)` / `onRefunded` in the PAYABLE entry, run in the same transaction, once.

Setup (.env): `PAYMENTS_PROVIDER=manual` (default) or `stripe`; `PAYMENTS_CURRENCY=USD`; `APP_URL` (return links). Stripe: `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, a webhook endpoint `<APP_URL>/api/pay/webhook/stripe` with the events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `invoice.paid`, `charge.refunded`. `STRIPE_API_URL` points the adapter at stripe-mock or a test double. A webhook that is not verified goes to the error log as a warning (anyone can post to the address); when it repeats for the provider in use (3 in an hour after one was verified, else 10), or its secret is missing from .env, it is an error and the owner is told once (`crmrails help problems`).

Tests: app/test/fake-pay.ts. `const fake = useFakeProvider()`; `fake.charges` is what it was asked to charge, `fake.checkouts` the checkouts it opened (open, paid or closed); `await fake.deliver({ ref, paymentId, status: 'paid', amountCents, currency, eventId })` posts a signed webhook, `{ signature: 'x' }` a forged one.

`crmrails check` puts a fake provider in place of the active one (no network) and calls the routes: a pay request that names a cheaper amount must charge and store the row's own; GET routes called with `?status=paid…` (what a provider appends to the return URL) change no payment; every provider in `providers` gets a webhook without and with a wrong signature (nothing may change); a verified webhook delivered twice changes nothing the second time (Stripe too, signed with `STRIPE_WEBHOOK_SECRET`); a verified one with another amount leaves the charge unpaid; manager B and account B can start, mark or link nothing of A's, nor read A's payments.

## Another provider (PayPal, Mollie, Paddle, Lemon Squeezy, a bank) from its docs, in one file

1. Find in its API docs: how to create a payment (or a checkout) that returns a page URL; which field carries your own reference (Mollie `metadata`, PayPal `custom_id`, Paddle `custom_data`, Lemon Squeezy `checkout_data.custom`); how webhooks are proven genuine (an HMAC of the raw body with a secret, or nothing, so you ask the provider back); which statuses mean paid, failed, refunded; the amount's unit.
2. Write app/api/_pay-<name>.ts that exports a `PaymentProvider` (app/api/_payments.ts): `createPayment(charge, returnUrl)` sends `charge.amountCents` (converted), `charge.currency`, `charge.title` and `charge.ref` as the reference, and returns `{ paymentId, redirectUrl }`; optionally `checkout(paymentId)` (an earlier checkout: `{ state: 'open', redirectUrl, amountCents, currency, subscription }`, `{ state: 'paid' }` or `{ state: 'closed' }`) and `closeCheckout(paymentId)` (false when it was paid meanwhile), so Pay pressed twice gives one checkout (without them every Pay opens a new one); `verifyWebhook(req, rawBody)` returns null unless the signature (compared with `timingSafeEqual`) or the provider's own answer proves the event, `'ignored'` for events that change nothing, else `{ paymentId, ref, status, amountCents, currency, eventId? }`. Talk with `payHttp.fetch`; read keys from `process.env`.
3. Add it to `providers` in app/api/_payments.ts, set `PAYMENTS_PROVIDER=<name>`, register `<APP_URL>/api/pay/webhook/<name>` at the provider, add its keys to .env.example.
4. Test it in app/test/pay-<name>.test.ts: replace `payHttp.fetch`, deliver a body signed as the docs say, and a forged one. Then `bunx crmrails check`.

```ts
// app/api/_pay-mollie.ts: Mollie signs nothing; its webhook posts id=tr_…, so the payment is read back from Mollie.
import { payHttp, type PaymentProvider } from './_payments'

const api = (path: string, init: RequestInit = {}) =>
  payHttp.fetch(`https://api.mollie.com/v2/${path}`, { ...init, headers: { authorization: `Bearer ${process.env.MOLLIE_API_KEY}`, 'content-type': 'application/json' } })

export const mollie: PaymentProvider = {
  name: 'mollie',
  async createPayment(charge, returnUrl) {
    const res = await api('payments', {
      method: 'POST',
      body: JSON.stringify({ amount: { currency: charge.currency, value: (charge.amountCents / 100).toFixed(2) }, description: charge.title, redirectUrl: returnUrl, webhookUrl: `${process.env.APP_URL}/api/pay/webhook/mollie`, metadata: { ref: charge.ref } }),
    })
    const p = (await res.json()) as { id?: string; _links?: { checkout?: { href: string } } }
    if (!res.ok || !p.id) throw new Error(`mollie: ${res.status}`)
    return { paymentId: p.id, redirectUrl: p._links?.checkout?.href ?? null }
  },
  async verifyWebhook(_req, rawBody) {
    const id = new URLSearchParams(rawBody).get('id')
    if (!id) return null
    const res = await api(`payments/${encodeURIComponent(id)}`)
    if (!res.ok) return null
    const p = (await res.json()) as { id: string; status: string; amount: { value: string; currency: string }; amountRefunded?: { value: string }; metadata?: { ref?: string } }
    const refunded = Math.round(Number(p.amountRefunded?.value ?? 0) * 100)
    const status = refunded > 0 ? 'refunded' : p.status === 'paid' ? 'paid' : ['failed', 'expired', 'canceled'].includes(p.status) ? 'failed' : null
    if (!status) return 'ignored'
    return { paymentId: p.id, ref: p.metadata?.ref ?? null, status, amountCents: status === 'refunded' ? refunded : Math.round(Number(p.amount.value) * 100), currency: p.amount.currency }
  },
}
```

An adapter that asks the provider back tries the network when `check` posts an unsigned delivery; the check blocks it and says so in a warning.

Not here: apps with organizations (`--tenants`), several currencies in one app, payouts. Invoices and quotes with lines, tax rates and payment in parts: `crmrails help invoices`; a printable page of any record: `crmrails add print <table> --template invoice`.
