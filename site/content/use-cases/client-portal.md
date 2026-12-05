---
title: Client portal app with its own sign-in — crmrails
description: Build a client, dealer or tenant portal where each outside account sees only its own projects, files and requests. Real crmrails commands and output.
h1: Client portal: each customer sees only their own rows
og: use-cases
order: 4
llms: add accounts for customers, dealers or tenants; files; what outside accounts can and cannot do
---

This page builds a client portal with crmrails {{version}}: your staff manage clients, projects, documents and requests; each client signs in with their own account and sees only their own projects and documents, and can send requests. The same generator makes dealer, tenant or resident portals. It is for agencies, consultancies, landlords and suppliers working with an AI coding agent, and for the agent. Commands were run on {{released}}; outputs are real and trimmed.

## The request

"A portal for our clients: each client sees the status of their own projects, downloads their documents and sends us requests."

## Commands

```bash
npx crmrails create portal && cd portal
bunx crmrails add entity clients name:text:required email:email
bunx crmrails add entity projects title:text:required client:ref:clients:required status:status:planned,active,done
bunx crmrails add entity documents title:text:required client:ref:clients:required file:file:types=pdf,jpg,png
bunx crmrails add entity requests subject:text:required details:text client:ref:clients:required
bunx crmrails add accounts client --record clients --sees projects --sees documents --sees requests --create requests
bunx crmrails check
bunx crmrails try
```

```text
added documents (owned: managers see their own, admins all; a new row belongs to its client's owner (--owner-from creator: to whoever adds it))
  upload file: GET POST DELETE /api/documents/:id/file [pdf jpg png ≤ 10 MB]; POST is multipart with the field "file"; only who may see the row downloads; deleted with the row
added client accounts: each belongs to one client (clients) and sees its projects, its documents, its requests (and adds them)
  sign-in /#/client (cookie client_sid, separate from staff): an invite link staff send from the "Client access" tab of /#/clients/:id
```

## What you get

Staff: clients, projects with a status, documents with a file, requests; each manager sees their own clients and everything linked to them, admins all. Clients: their own sign-in at `/#/client` with a separate cookie, invited by a one-time link (7 days) from the client's record page, a password-reset flow of their own, and a small cabinet listing their projects, documents (download) and requests (add). Files download only for whoever may see the row.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":12,"routes":64,"seeded":["clients","documents","projects","requests"],…,"accounts":["client"],"uploads":["documents.file"],…},"tests":{"ran":true,"files":6,"passed":46,"failed":0}}
```

```text
✓ documents: A creates, lists (a page, a search by title), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's clients is A's; B gets 404, B cannot link to A's clients; signed-out 401; files (file): A uploads and downloads, B gets 404, signed-out 401, removed with the row
✓ client accounts: staff invite two to two clients; each joins by its link and sees only its own projects, documents, requests (adds them); neither opens staff routes nor staff theirs; downloads files of its own rows only (documents.file); logout ends it
✓ exports: 4 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

`check` fails if client B reads, changes or adds to client A's rows, downloads A's file, or if staff and client routes accept each other's sessions.

## Not generated

Outside accounts see rows linked **directly** to their record (not the lines of an order, two links away: a route by hand), may add rows, and never edit or delete. No messaging thread or e-mail per request (comments per record exist for staff: `add comments`), no self sign-up unless you add `--signup`. Invoices clients pay themselves are one more generator: `bunx crmrails add invoices --customer clients --accounts client` (lines, tax rates, a PDF; each client sees its own invoices once sent and pays what is owed, Stripe or manual; [invoices recipe](https://crmrails.com/docs/recipes/invoices)). A single amount per row is enough? An `invoices` entity with `amount:money`, the accounts made with `--sees invoices`, then `bunx crmrails add payments invoices --amount amount --for client` (we ran it on a separate app: `check` green, 60 routes, 28 tests; pattern in [Monthly fees per family](https://crmrails.com/use-cases/memberships-and-fees)). Not available in `--tenants` apps.

## Variants

Dealer portal (orders and their status), rentals (charges, payments, who owes what), residents' requests: see [More requests in a few lines](https://crmrails.com/use-cases#more-requests) and the [accounts recipe](https://crmrails.com/docs/recipes/accounts).

## Recipes used

{{recipesFor_client_portal}}

Related: [Internal tool with roles](https://crmrails.com/use-cases/internal-tool-with-roles) · [How check works](https://crmrails.com/docs/how-check-works)
