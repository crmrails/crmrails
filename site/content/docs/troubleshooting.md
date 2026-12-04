---
title: Troubleshooting crmrails: check errors and how to fix them
description: Real crmrails check, db and try failures with their fixes: missing sign-in guard, owner filter, secrets in code, data-deleting migrations, Bun.
h1: Troubleshooting
order: 13
llms: real error outputs and their fixes
---

This page collects real failures from crmrails {{version}} apps and what fixes them, for developers and AI agents whose `check`, `db` or `try` is not green. Every output below was produced on {{released}} by breaking a fresh app on purpose; the app was restored with `bunx crmrails undo --code` afterwards.

## The general rule

`check` answers one line of JSON. For each item in `errors`, open `file` at `line` and apply `fix` (or the compiler's `message`), then run `check` again until `"ok":true`. `bunx crmrails check --pretty` prints the same for people. Do not silence a check with `any`, `@ts-ignore` or by deleting a generated test.

## A route answers without sign-in

A hand-written `app/api/stats.ts`, mounted in `app/api/index.ts`, with no guard and no owner filter:

```text
✗ [access] app/api/stats.ts:6 GET /stats answers 200 without sign-in
    fix: register the route after .use("*", requireUser), or add requireUser/requireRole to it; if the user wants it open to anyone, put // crmrails:public on the first line of the file
✗ [ownership] app/api/stats.ts:6 GET /stats returned a row owned by another manager
    fix: add visibleTo(c.get("user"), clients.ownerId) to the query (or join) that reads clients
✗ [ownership] app/api/stats.ts:6 report GET /stats changed for manager B when manager A added rows to clients: it counts rows they may not see
    fix: filter the query that reads clients with visibleTo(c.get('user'), clients.ownerId) from ./_owned, as the list of clients does (bunx crmrails help reports)
```

Fix: start the router with `new Hono<Env>().use('*', requireUser)` and filter every query with `visibleTo(user, table.ownerId)` (see [owners](https://crmrails.com/docs/recipes/owners) and [reports](https://crmrails.com/docs/recipes/reports)). Make a route public only when the person asked for it, with `// crmrails:public` on the first line; see [public](https://crmrails.com/docs/recipes/public).

## Another manager sees or changes a row

The owner filter removed from `visibleRow` in a generated router:

```text
✗ [ownership] app/api/clients.ts:76 GET /clients/:id returned a row owned by another manager
    fix: add visibleTo(c.get("user"), clients.ownerId) to the query (or join) that reads clients
✗ [ownership] app/api/clients.ts:92 PATCH /clients/:id changed a row owned by another manager (answered 200)
✗ [ownership] app/api/clients.ts:104 DELETE /clients/:id changed a row owned by another manager (answered 200)
✗ [tests] app/test/clients.test.ts:18 test "a manager adds a client; another manager gets 404 on it" failed: expect(received).toBe(expected) (Expected: 404, Received: 200)
```

Fix: put `visibleTo(c.get('user'), clients.ownerId)` back in the query. If the table should be visible to the whole team, it should have been generated with `--shared`; ask the person before making customer data visible to everyone.

## A secret in code

```json
{"check":"secrets","file":"app/api/stats.ts","line":10,"message":"Stripe live secret key written in code","fix":"move it to .env and read it on the server with process.env.NAME"}
```

Fix: move it to `.env` (and `.env.production` on the server) and read `process.env.NAME` on the server. Never in `app/ui`: `check` also fails on `process.env` in browser code.

## A migration would delete data

A column removed from `app/db/clients.ts`, then `bunx crmrails db`:

```text
NOT created: this schema change deletes data (DROP COLUMN clients.phone). Ask the user in plain words, e.g. "this removes the field X and everything stored in it — ok?". If they agree: bunx crmrails db --allow-data-loss. If not: change app/db back.
```

The command exits with status 1. Ask the person; only after a yes run `bunx crmrails db --allow-data-loss`.

## Booking a table of user accounts

```text
crmrails: --resource users: accounts are private (e-mails, roles), so visitors book a table whose rows link to them. Make one and book it:
  crmrails add entity masters name:text:required user:ref:users --shared
  crmrails add booking appointments --resource masters
```

Fix: as printed. See [booking](https://crmrails.com/docs/recipes/booking) and [Clinic booking](https://crmrails.com/use-cases/clinic-booking).

## Outside an app

```text
crmrails: no crmrails.json found — run this inside a crmrails app (or "crmrails create <dir>")
```

`cd` into the app (the folder with `crmrails.json`) first.

## Bun is missing

- `crmrails try`: `bun is not installed; crmrails try runs the app with bun (https://bun.sh)`.
- `crmrails try` in an app without `node_modules`: `run bun install first`.
- `crmrails check` without Bun does not run the probe or the tests; it falls back to a text search and says so in `warnings`. Install Bun (`npm i -g bun`) and run it again: a green check without the probe proves little.

## `try` prints ✗

`try` prints one line per area and, on failure, the server's error lines, then `N failed` (exit 1). Fix the route or page named in the line, run `check`, then `try` again. `try` uses a temporary database; it never touches `data.db`. It does not post to embeds or webhooks: their generated tests and `check` cover them.

## Undo

Every generator and every real import takes a snapshot first. `bunx crmrails undo` restores code and the local database; `bunx crmrails undo --code` restores code and keeps the data.

## Still stuck

Read the [framework reference](https://crmrails.com/docs/reference), the [recipes](https://crmrails.com/docs/recipes), or open an issue on [GitHub](https://github.com/crmrails/crmrails/issues).
