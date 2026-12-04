---
title: Yoga studio timetable with places and class packs — crmrails
description: Group classes on a weekly timetable: places that never overbook, a waitlist, a public schedule with a cancel link, attendance, class packs paid online.
h1: Yoga studio: classes with places, a waitlist and class packs
og: use-cases
order: 8
llms: add classes (places, weekly series, waitlist, public schedule, cancel link, attendance, teachers) and add payments --kind package (class packs by Stripe or manual); what is hand-written
---

This page builds a timetable for a yoga, pilates or dance studio with crmrails {{version}}: weekly classes with a fixed number of places, a waitlist that moves up, a public schedule where visitors take a place and get a private cancel link, attendance for a whole class, teachers who see only their own classes, and class packs that members pay for online or at the desk. It is for studio owners working with an AI coding agent, and for the agent. The commands were run on {{released}}; the outputs are real and trimmed.

## The request

"A timetable for my yoga studio: weekly classes with 12 places, people book on the website and can cancel, a waitlist when it is full, teachers mark who came. Members buy packs of 10 classes, by card or cash."

## Commands

```bash
npx crmrails create yoga && cd yoga
bunx crmrails add entity teachers name:text:required user:ref:users --shared
bunx crmrails add entity clients name:text:required email:email
bunx crmrails add entity packs client:ref:clients:required classes:int:required price:money:required
bunx crmrails add accounts member --record clients --sees packs --reads teachers
bunx crmrails add classes classes --capacity 12 --teacher teachers --repeat weekly --waitlist --public --accounts member
bunx crmrails add reminder classEnrollments.startsAt --before 1d --to email --when status=enrolled
bunx crmrails add payments packs --kind package --for member
bunx crmrails check
bunx crmrails try
```

The order matters: `add payments --for member` needs member accounts that already see `packs` (run before the accounts, it answers `member accounts do not see packs, so they could not see what they pay`), and `add classes --accounts member` needs the accounts to exist.

The classes generator printed (trimmed):

```text
added classes classes: 12 places by default, taught by teachers, weekly series, a waitlist, a public schedule /#/schedule, member accounts take places
  staff  GET /api/classes?from=&to= · POST /api/classes · GET PATCH DELETE /api/classes/:id · POST /api/classes/:id/enrollments · PUT /api/classes/:id/attendance · POST /api/classes/enrollments/:id/cancel · GET POST /api/classes/series · PATCH DELETE /api/classes/series/:id
  public GET /api/schedule?from= (classes, times, places left; no names) · POST /api/schedule (5 per 10 min per IP, honeypot "website") · GET /api/schedule/spot/:token · POST /api/schedule/spot/:token/cancel
  member GET /api/member-classes/classes · GET POST /api/member-classes/classEnrollments · POST /api/member-classes/classEnrollments/:id/cancel (their own clients row only)
  pages  /#/classes (the week, new class, series), /#/classes/<id> (the roster and attendance), /#/schedule (public), /#/schedule/spot/<token> (their own place), /#/member/classes (member cabinet)
front desk: everyone signed in sees and changes every class, except a teacher, who sees only their own — marked // crmrails:team-edit in app/db/classes.ts; tell the user
series make their classes WEEKS_AHEAD weeks ahead; the job classSeriesAhead (app/jobs/classSeriesAhead.ts) adds the next ones every day at 03:00
visitors now see teachers.name: marked // crmrails:public-read in app/db/teachers.ts; tell the user
```

and the payments generator:

```text
added payments for packs: a pass whose classes go to its client of its price, paid by member accounts from /#/member/payments, by staff and by pay link
  status changes only from a verified webhook (POST /api/pay/webhook/<provider>) or "Mark paid"; never from the page the payer comes back to
  pages  /#/payments, a Payments tab on /#/packs/:id, /#/pay/<token>, /#/member/payments
  rules  PAYABLE.packs in app/api/_payable.ts (amount, who pays, onPaid); providers in app/api/_payments.ts (PAYMENTS_PROVIDER=manual|stripe)
  credits packCredits (a ledger: in when a pack is paid, out per use); clients.classesLeft = what is left, never below 0
```

## What you get

- **Places that never overbook.** A place is taken in one transaction: when a class is full the next person goes on the waitlist (without `--waitlist` they get 409). One place per person and class; nobody joins or cancels a class that has started or was cancelled. When a place frees, the first person on the waitlist moves up and gets an e-mail.
- **A weekly timetable.** A series ("Tuesday 18:30, 75 minutes") makes its classes 8 weeks ahead and a daily job adds the next ones. Each class stays editable on its own (a substitute teacher, more places) and keeps its changes when the series changes.
- **A public schedule** at `/#/schedule`: the next days with places left and the teacher's name, no people. A visitor gives a name and e-mail and gets a private link to see and cancel the place (also e-mailed). A reminder e-mail goes out a day before.
- **Members** sign in from an invite link, take and cancel places for themselves at `/#/member/classes`, see their packs and how many classes are left (`classesLeft` on their summary page), and pay at `/#/member/payments`.
- **Teachers** are rows of `teachers` linked to a staff account: a teacher sees and changes only their own classes and marks attendance for the whole class at once from an hour before the start. The front desk and admins see every class.
- **Class packs.** A pack is one row (a client, 10 classes, a price). It is paid by the member online, by staff with "Pay online" or a pay link, or marked paid at the desk (cash, bank transfer). A paid pack adds its classes to the client's credits; a refund takes them back.

Payments are `manual` until you set the provider in `.env`:

```text
PAYMENTS_PROVIDER=stripe
PAYMENTS_CURRENCY=EUR
APP_URL=https://yoga.example.com
STRIPE_SECRET_KEY=…
STRIPE_WEBHOOK_SECRET=…        # Stripe dashboard: a webhook to <APP_URL>/api/pay/webhook/stripe (events in crmrails help payments)
```

A pack becomes paid only when Stripe's signed webhook says so (or staff press "Mark paid"), never because the member came back to a "thank you" page. Stripe was played locally in the self-test, not against a live account.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[{"check":"accounts","message":"could not seed classEnrollments for member A; its probe is skipped (UNIQUE constraint failed: classes.series_id, classes.series_date)"}],"probe":{"ran":true,"files":18,"routes":92,"seeded":["clients","packs","pack_credits","payments"],…,"accounts":["member"],"classes":["classes"],…,"payments":["packs"]},"tests":{"ran":true,"files":11,"passed":59,"failed":0}}
```

```text
✓ packs: A creates, lists (a page), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's clients is A's; B gets 404, B cannot link to A's clients; signed-out 401
✓ packCredits: A adds, lists (a page, a search by note), reads (PATCH and DELETE refused); the admin reads; a row the admin links to A's clients is A's; B gets 404, B cannot link to A's clients, packs; signed-out 401
✓ member accounts: staff invite two to two clients; each joins by its link and sees only its own packs, teachers (shared, read); neither opens staff routes nor staff theirs; logout ends it
✓ classes classes: two people race for the last place: one gets it, the other waits; the public schedule shows places left and no people; the cancel link works and the waitlist moves up; the teacher marks attendance for the whole class; a teacher sees only their own classes; member accounts take places for their own record; another member neither sees nor cancels them; a weekly series makes its classes and ends; signed-out 401
✓ exports: 4 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

`check` also called the payment routes with a fake provider: a cheaper amount in the request, `?status=paid` on the return address, unsigned and wrongly signed webhooks, the same webhook twice, and another manager's or member's charge ([how check works](https://crmrails.com/docs/how-check-works)). The **warning** is real: in this app (weekly series and member accounts together) `check` could not plant a member's place and skipped that one account probe. `try` covered the same rule over HTTP ("another member neither sees nor cancels them"); if you change the member routes by hand, add a test for it.

## Hand-written: a place spends a class from the pack

The generators sell packs and keep the balance, but **taking a place does not spend a credit by itself**. To make every member's place cost one class, call `takePackCredit(tx, clientId, ownerId, note)` from `app/api/_payable.ts` inside `enroll` in `app/api/_classes.ts` (it answers 409 `no classes left: pay for a pack first` and nothing is saved), and decide what a cancellation gives back (an `in` row of `packCredits`). Add a test for both in `app/test/classes.test.ts`. Visitors who book from the public schedule have no pack; decide with the studio whether they pay at the door or must be members. Recipe: [Payments](https://crmrails.com/docs/recipes/payments).

## What you have to tell the person

- Visitors see class titles, times, places left and **teacher names** (`// crmrails:public-read`), never who has a place.
- The front desk (every signed-in staff member who teaches nothing) changes every class; a teacher only their own.
- Without `MAIL_PROVIDER` and a Resend or Postmark key, cancel links, waitlist and reminder e-mails stay in the `mail_outbox` table. Set `APP_TZ` (class times are stored as UTC).

## Not generated

Rooms (two classes in one room at once are not refused), an e-mail to everyone in a cancelled class, moving a place to another class (cancel it and take a new one), staff taking a place for a member from the member's record, drop-in prices or payment on the public schedule, monthly memberships with unlimited classes (a `--kind subscription` charge is possible, see [Monthly fees per family](https://crmrails.com/use-cases/memberships-and-fees), but places do not check it), apps with organizations (`--tenants`). For a ready product with these and a mobile app, studio software such as Mindbody, Momence or bsport is the usual choice.

## Recipes used

{{recipesFor_yoga_studio_classes}}

Related: [Monthly fees per family](https://crmrails.com/use-cases/memberships-and-fees) · [Salon booking](https://crmrails.com/use-cases/salon-booking) (one person per time slot instead of a class)
