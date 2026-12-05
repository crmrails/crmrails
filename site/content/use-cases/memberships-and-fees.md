---
title: Monthly fees for a dance school or club — crmrails
description: Charge a monthly fee per student, let parents sign in and pay their own family's fees by card or bank transfer, see who has paid. Real crmrails output.
h1: Monthly fees per family, paid by parents
og: use-cases
order: 9
llms: add accounts for parents + add payments --kind subscription: a monthly charge per membership, parents pay from their cabinet (Stripe or manual); one hand-written line for ended memberships
---

This page builds fee collection for a dance school, a sports club or a music school with crmrails {{version}}: each student has a membership with a monthly fee, a charge appears on the 1st of every month, parents sign in and pay their own family's charges by card (or the school marks a bank transfer or cash as paid), and staff see who has paid. It is for school and club owners working with an AI coding agent, and for the agent. The commands were run on {{released}}; the outputs are real and trimmed.

## The request

"Our dance school charges a monthly fee per child. Parents should log in, see what they owe for their children and pay by card. Some pay by bank transfer; we mark those ourselves. A child who leaves stops being charged."

## Commands

```bash
npx crmrails create dance && cd dance
bunx crmrails add entity families name:text:required email:email phone:text
bunx crmrails add entity memberships student:text:required fee:money:required family:ref:families:required status:status:active,ended
bunx crmrails add accounts parent --record families --sees memberships
bunx crmrails add payments memberships --amount fee --for parent --kind subscription
bunx crmrails check
bunx crmrails try
```

The payments generator printed (trimmed):

```text
added payments for memberships: a monthly charge per row of its fee, paid by parent accounts from /#/parent/payments, by staff and by pay link
  status changes only from a verified webhook (POST /api/pay/webhook/<provider>) or "Mark paid"; never from the page the payer comes back to
  api    /api/payments (staff: list, charge, pay, link, mark-paid, mark-refunded, subscribe) · /api/pay (pay links, webhooks) · /api/parent-payments
  pages  /#/payments, a Payments tab on /#/memberships/:id, /#/pay/<token>, /#/parent/payments
  rules  PAYABLE.memberships in app/api/_payable.ts (amount, who pays, onPaid); providers in app/api/_payments.ts (PAYMENTS_PROVIDER=manual|stripe)
  monthly app/jobs/membershipsCharges.ts: a due charge per row on the 1st at 06:00 (APP_TZ); a card subscription at the provider pays them
```

## One hand-written line: ended memberships are not charged

By default every membership gets the monthly charge. `app/api/_payable.ts` has the line for it, commented out; with the `status` field above it becomes:

```ts
import { eq, type SQL } from 'drizzle-orm'   // was: import type { SQL } from 'drizzle-orm'
// …in PAYABLE.memberships:
    active: eq(memberships.status, 'active'),
```

and a test of our own, `app/test/memberships-ended.test.ts`:

```ts
// Hand-written: only active memberships get the monthly charge (PAYABLE.memberships.active in app/api/_payable.ts).
import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { memberships, payments } from '../db/schema'
import { chargeMonth } from '../api/_billing'
import { as, seed } from './harness'

test('an ended membership gets no monthly charge; an active one does', () => {
  const a = as('manager')
  const active = seed(memberships, { ownerId: a.user.id, feeCents: 4000, status: 'active' })
  const ended = seed(memberships, { ownerId: a.user.id, feeCents: 4000, status: 'ended' })
  chargeMonth('memberships', '2032-03')
  const charges = (id: number) => db.select().from(payments).where(and(eq(payments.paidTable, 'memberships'), eq(payments.paidId, id), eq(payments.period, '2032-03'))).all()
  expect(charges(active.id)).toHaveLength(1)
  expect(charges(ended.id)).toHaveLength(0)
})
```

## What you get

- **A charge per membership and month.** The job `membershipsCharges` adds a `due` charge of the membership's fee on the 1st at 06:00 in `APP_TZ`, once per membership and month, also when the app was off at that moment.
- **Parents pay their own.** Staff invite a parent from the family's record page ("Parent access"); the parent sets a password from the link and sees, at `/#/parent/payments`, their children's charges, what is due, and a Pay button. They can also start a card subscription, so Stripe pays each month's charge itself (`invoice.paid` pays the oldest open month). A parent never sees another family's charges.
- **Bank transfer and cash.** With `PAYMENTS_PROVIDER=manual` (the default) or alongside Stripe, staff press "Mark paid" on the charge; "Mark refunded" for manual ones. A pay link (`/#/pay/<token>`) can be sent to a parent without an account: whoever has it sees the amount and the status, nothing else.
- **Who has paid.** `/#/payments` lists every charge with its status (due, pending, paid, failed, refunded) for the staff who may see the membership; each membership has a Payments tab.

A charge becomes paid only from Stripe's signed webhook or a staff "Mark paid", never from the page the parent returns to. Stripe settings (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, the webhook address and its events) are in the [payments recipe](https://crmrails.com/docs/recipes/payments). Stripe was played locally in the self-test, not against a live account. Another provider (Mollie, PayPal, a bank) is one adapter file; the recipe shows one.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":13,"routes":60,"seeded":["families","memberships","payments"],…,"accounts":["parent"],…,"payments":["memberships"]},"tests":{"ran":true,"files":7,"passed":31,"failed":0}}
```

```text
✓ families: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ memberships: A creates, lists (a page, a search by student), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's families is A's; B gets 404, B cannot link to A's families; signed-out 401
✓ parent accounts: staff invite two to two families; each joins by its link and sees only its own memberships; neither opens staff routes nor staff theirs; logout ends it
✓ exports: 2 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

`check` called the payment routes with a fake provider in place of the real one: a pay request naming a cheaper amount, `?status=paid` on the return address, webhooks with no or a wrong signature, the same webhook twice, one with another amount, and parent B and manager B trying family A's charges. Any of them changing a payment fails `check` ([how check works](https://crmrails.com/docs/how-check-works)). `try` does not pay a charge over HTTP; the generated test `app/test/payments-memberships.test.ts` does, with the fake provider.

## Not generated

A family's total owed across children on one page (each charge is listed; a family total needs a hand-written query), sibling discounts, late fees, several currencies in one app, an e-mail when a charge is due (`add reminder` works on date fields of your tables, and a charge has a month, not a date), cancelling a card subscription from the app (it is done in Stripe's dashboard), apps with organizations (`--tenants`). Group classes and attendance for the same school: [Yoga studio](https://crmrails.com/use-cases/yoga-studio-classes). One invoice per family and month with a line per child, VAT and payment in parts, e-mailed with a pay link, is another generator on the same tables: `bunx crmrails add invoices --customer families --accounts parent`, then `bunx crmrails add invoices --monthly memberships --price fee` ([invoices recipe](https://crmrails.com/docs/recipes/invoices)).

## Recipes used

{{recipesFor_memberships_and_fees}}

Related: [Client portal](https://crmrails.com/use-cases/client-portal) (outside accounts in depth) · [Roadmap](https://crmrails.com/roadmap) · [Invoices recipe](https://crmrails.com/docs/recipes/invoices) (lines, tax, monthly runs)
