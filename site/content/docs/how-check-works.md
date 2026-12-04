---
title: How crmrails check works: what it proves and misses
description: crmrails check runs types, tests and a route probe as other users. What it fails on, what it does not catch, and what crmrails try adds.
h1: How check works
order: 10
llms: what `crmrails check` and `crmrails try` prove, and what they do not catch
---

`crmrails check` is the command an AI agent runs after every change to a crmrails {{version}} app. This page is for developers and agents who need to know what a green check means and what it does not. It answers with one line of JSON: `"ok":true`, or a list of errors, each with the check, usually the file and line, and a fix.

## What it runs

1. The TypeScript compiler (`tsc --noEmit`).
2. The app's tests (`bun test`), including the ones the generators wrote.
3. A route probe: it plants marked rows in an in-memory database (never `data.db`) and calls every route handler for real, as a signed-out visitor, as another manager, as each staff role, as another outside account and, in a multi-company app, as another organization.
4. Text checks: secrets in code, rate limits near public routes, CORS lists, migrations.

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

## `crmrails try`: the app, used by people

{{readme: `crmrails try`: the app, used by people}}

## `snapshot` and `undo`

{{readme: `crmrails snapshot` / `crmrails undo`: take it back}}

## The rules in full

The complete list of rules, including organizations, files, webhooks and migrations, is in the [framework reference](https://crmrails.com/docs/reference#rules-enforced-by-the-check), and what is not caught in [Not caught by the check](https://crmrails.com/docs/reference#not-caught-by-the-check).
