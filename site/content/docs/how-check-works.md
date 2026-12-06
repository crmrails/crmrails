---
title: How crmrails check works: what it proves and misses
description: crmrails check runs types, tests and a route probe as other users, and tries forged payments. What it fails on, what it misses, what try adds.
h1: How check works
order: 10
llms: what `crmrails check` and `crmrails try` prove, and what they do not catch
---

`crmrails check` is the command an AI agent runs after every change to a crmrails {{version}} app. This page is for developers and agents who need to know what a green check means and what it does not. It answers with one line of JSON: `"ok":true`, or a list of errors, each with the check, usually the file and line, and a fix.

## What it runs

1. The TypeScript compiler (`tsc --noEmit`).
2. The app's tests (`bun test`), including the ones the generators wrote.
3. A route probe: it plants marked rows in an in-memory database (never `data.db`) and calls every route handler for real, as a signed-out visitor, as another manager, as each staff role, as another outside account, as another teacher and, in a multi-company app, as another organization. Payment routes are called with a fake provider (below).
4. Text checks: secrets in code, rate limits near public routes, CORS lists, migrations, and in an app not in English (`--lang ru|es|de|pt|fr`) a warning for every `t('…')` text and every literal server message the app's dictionary lacks ({{since: 0.8.0}} for server messages).

On a fresh app it takes about 1 to 2 seconds.

## What fails it

`check` answers `"ok":false` when:

{{readme: `crmrails check`: JSON with the fix, about 1-2 s on a fresh app | after=It fails when:}}

## What a failure looks like

We removed the owner filter from one line of a generated `app/api/clients.ts` (a real run on {{released}}). `check --pretty` answered:

```text
  probe: 26 routes in 6 files called; managers kept apart on clients; visitors kept out of activities, auth_tokens, invites, mail_outbox; sign-in misuse tried on forgot, reset, invite, password, two-factor
  tests: 13 passed, 1 failed
✗ [ownership] app/api/clients.ts:76 GET /clients/:id returned a row owned by another manager
    fix: add visibleTo(c.get("user"), clients.ownerId) to the query (or join) that reads clients
✗ [ownership] app/api/clients.ts:92 PATCH /clients/:id changed a row owned by another manager (answered 200)
    fix: add visibleTo(c.get("user"), clients.ownerId) to the query (or join) that reads clients
✗ [ownership] app/api/clients.ts:104 DELETE /clients/:id changed a row owned by another manager (answered 200)
    fix: add visibleTo(c.get("user"), clients.ownerId) to the query (or join) that reads clients
✗ [tests] app/test/clients.test.ts:18 test "a manager adds a client; another manager gets 404 on it" failed: expect(received).toBe(expected) (Expected: 404, Received: 200)
```

Without `--pretty` the same is one line of JSON: `{"ok":false,"errors":[{"check":"ownership","file":"app/api/clients.ts","line":76,"message":"…","fix":"…"}, …]}`. With the line restored, `check` is `"ok":true` again. More real failures: [Troubleshooting](https://crmrails.com/docs/troubleshooting).

## Rights: one table, every role against every route {#rights}

Since 0.8 who may do what is one file per app, `app/rights.ts`: for each role and each kind of outside account, per table, which rows (`own`, `all`, `none`, a link to users such as `assigneeId`, or a rule you write), which actions (`read`, `create`, `update`, `delete`, `export`, `reassign`), which columns are hidden, and which columns of linked tables the role sees by design (`shows`). The generators write it; `visibleTo` and `allow('<table>')` on every generated router read it. A role or table it does not list gets nothing.

`check` then calls every staff route as a person of each role (managers included) and holds the answers to that table:

- every planted row's text has a tag of its own (`crmrails-canary-deals.title-t12`), so a marker anywhere in an answer names the row and the column, and the table says whether the person may see it; PDFs are inflated, ZIP and `.xlsx` files unpacked before the search; hidden number columns get numbers of their own, and (0.10.0, not released yet) a GET answer that moves when a hidden column of the role's own rows changes is a sum of it;
- every staff GET route without an id is compared before and after manager A adds rows the person may not see: a count that moves is a leak;
- a route that sets `ownerId` (a handover, a transfer, a bulk owner change) must move the rows that belong to the moved ones, found in the code and by running it on planted rows; `OWNER_STAYS` lists tables that stay;
- totals with `--min`/`--max` are tried with deletes and edits of their rows by every route that takes an id;
- jobs and reminders run on planted rows, a deactivated user among the owners, and each message is read against the rights of its recipient;
- public routes are given one row's e-mail, phone or number and must answer about that row only.

The self-test makes again the 15 leaks that an independent audit found after 100 changes by Claude Haiku to a 0.6.0 CRM (check had reported none), plus a stock delete that went below zero; each now fails check. One of them, a count of urgent tickets per company that the sales role may not see (`check --pretty`, a real run):

```text
✗ [rights] app/api/at-risk.ts:11 GET /at-risk changed for the sales role when manager A added rows to tickets: it counts rows that role may not see (app/rights.ts gives it nothing on tickets)
    fix: filter the query that reads tickets with visibleTo(c.get('user'), tickets.ownerId) from ./_owned (it follows app/rights.ts), or answer 403 unless can(user, 'tickets', 'read') from ./_rights
```

What this does not prove: that `app/rights.ts` says what the owner meant (check holds the code to the table, not the table to the owner); and check is a safety net, not a proof: internal testing keeps looking for leaks it does not report ({{since: 0.8.1}} fixes the known access leaks found by internal testing). Apps made before it: `bunx crmrails upgrade` writes `app/rights.ts` from `crmrails.json`. Recipe: `crmrails help rights`.

## Payments: the rules check enforces {#payments}

In an app with `add payments`, `check` swaps the active provider (Stripe, manual or one you wrote) for a fake one, so nothing reaches the network, and calls every payment route. It fails when:

- **the amount comes from the request**: a pay or charge request that names a cheaper amount must still charge and store the row's own amount (`PAYABLE.<table>` in `app/api/_payable.ts`);
- **the return address pays**: a GET with `?status=paid…` (what a provider appends to the page the payer comes back to) changes a payment; only the provider's webhook may;
- **an unsigned webhook counts**: each provider's webhook route is called without a signature and with a wrong one, and nothing may change;
- **a webhook counts twice**: a verified webhook delivered a second time changes something again (credits added twice, a month paid twice); providers do repeat deliveries;
- **another amount is accepted**: a verified webhook that paid a different amount or currency marks the charge paid;
- **someone else's charge is reachable**: manager B, or account B with `--for <kind>`, starts, marks, links or reads A's charges.

A real run on the [monthly fees](https://crmrails.com/use-cases/memberships-and-fees) app with the Stripe signature check deleted from `app/api/_payments.ts` (`check --pretty`):

```text
  probe: 60 routes in 13 files called; managers kept apart on families, memberships, payments; parent accounts kept apart from each other and from staff; visitors kept out of activities, auth_tokens, invites, job_runs, mail_outbox, payment_events, reminders_sent; sign-in misuse tried on forgot, reset, invite, password, two-factor; payments of memberships: amount from the row, signatures, repeated webhooks and the return page checked
  tests: 31 passed, 0 failed
✗ [payments] app/api/pay.ts:18 POST /pay/webhook/:provider as stripe with no signature changed paymentEvents, payments (answered 200); a webhook counts only after the provider's signature is verified
    fix: verifyWebhook of stripe in app/api/_payments.ts must return null unless the signature (or a call back to the provider) proves it; the route answers 400 then
```

The generated tests passed: only the probe saw it. What it does not do: it never talks to Stripe or any real provider (the self-test plays Stripe's API locally), and an adapter that asks the provider back is blocked from the network during `check` and reported as a warning. Recipe: [Payments](https://crmrails.com/docs/recipes/payments).

## Classes, catalogs and views

- `add classes`: teacher B calls every staff route of the classes file with teacher A's class, place and series and must not see, change or add to them; the public schedule and account routes must not return the name, e-mail or phone of anyone with a place.
- `add catalog`: the probe plants a private value in every text column of the table that its `// crmrails:public-fields` line does not list, and fails any public GET that returns one.
- `add view` and the date filters: planted rows also get dates of yesterday, a month and a year ago, tomorrow and next month, so a view or a hand-written "overdue" route that drops the owner filter is caught. A staff GET that hands manager B a row with manager A's `ownerId` fails even when the table has no text column.
- `add accounts`: account B must not get account A's record or totals from `/api/<kind>/summary`.

## `crmrails try`: the app, used by people

{{readme: `crmrails try`: the app, used by people}}

## `try --visual`: what the pages look like {#visual}

`crmrails try --visual` ({{since: 0.9.0}}) opens every page in a headless Chrome that is already on the machine, as each person who can open it, at desktop (1440x900), phone (390x844) and dark sizes. It saves the screenshots to `.crmrails/visual/<run>/` and prints one JSON line per finding:

```text
{"page":"/broken","role":"admin","viewport":"phone","severity":"warning","what":"clipped-text","selector":"#cut","source":"app/ui/pages/Broken.tsx:9 Broken","detail":"its text needs 207px but the box is 70px with overflow hidden","fix":"let the text wrap (remove white-space: nowrap or the fixed width) or end it with text-overflow: ellipsis and the full text in title","screenshot":".crmrails/visual/2026-12-05T06-13-12/broken.admin.phone.png"}
```

A page that scrolls sideways, a console error or a failed request fails `try`. Elements past the window or their box, overlapping or covered controls, clipped text, touch targets under 24 px on the phone and text below WCAG AA contrast are warnings. It needs no model: the agent reads the screenshots itself. It looks at each page as it first renders (not open menus, dialogs, or forms after input), and without a Chrome or Chromium on the machine it says so and is skipped. In `bun run dev`, the Point button (or Alt+click) saves the element the person means, and `crmrails selection` hands its file and line to the agent. The recipe: [`crmrails help visual`](https://crmrails.com/docs/recipes/visual).

## `snapshot` and `undo`

{{readme: `crmrails snapshot` / `crmrails undo`: take it back}}

## What a change did: `changes` and `status`

{{readme: `crmrails changes` / `crmrails status`: what a change did, in plain words (0.10, not released yet)}}

## The rules in full

The complete list of rules, including organizations, files, webhooks and migrations, is in the [framework reference](https://crmrails.com/docs/reference#rules-enforced-by-the-check), and what is not caught in [Not caught by the check](https://crmrails.com/docs/reference#not-caught-by-the-check).
