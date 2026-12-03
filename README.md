# crmrails

**An AI-first TypeScript framework for CRMs and admin apps.**
One command gives a working CRM. AI coding agents (Claude Code, Cursor, Codex…) extend it by following the generated `AGENTS.md`, and one command — `crmrails check` — tells them, in short JSON, exactly what they broke.

```bash
npx crmrails create my-crm
cd my-crm && bun run dev
```

Open http://localhost:3000 — the first account you create is the admin.

> Status: **v0.2, early.** It works end to end (see the smoke test) but the API may change. No benchmark yet — see [Roadmap](#roadmap).

## What you get

- **Login, roles, team** — admin and manager; sessions in httpOnly cookies; passwords hashed with Bun.
- **CRM** — companies, contacts with a contact page (fields, deals, history), deals kanban (drag and drop), activity log, CSV import/export (`,` or `;`, quotes, Cyrillic, formula-safe export).
- **New record types in one command** — `crmrails add entity cars make:text! year:int --parent contacts` writes the table, endpoints with the owner filter, a list page and a record page (`/#/cars/<id>`), and the migration.
- **Customer portal (pack `portal`)** — staff invite a contact by link; the customer signs in with a separate account and cookie and sees only their own requests.
- **Helpdesk (pack `helpdesk`)** — support tickets on the same contacts: assignment (`contact-owner`, `round-robin`, `first-admin`), SLA due times in calendar minutes, internal notes, files, e-mail replies to the customer and e-mail in (Postmark or a generic JSON webhook), the customer's side in the portal. Managers see the tickets assigned to them.
- **Shop (pack `shop`)** — catalog with images and stock, cart and checkout that write buyers into CRM contacts, orders with status changes and a stock log, payments through `manual`, Stripe Checkout or YooKassa (plain `fetch`, no SDKs), and server-rendered storefront pages (`/shop`, product pages with meta tags and JSON-LD, `/sitemap.xml`).
- **E-mail, files, assignment in every app** — `sendMail` writes to an outbox table and sends through Resend or Postmark only when `MAIL_PROVIDER` is set; `saveUpload` / `sendStored` check file types by content and serve files only through endpoints that checked access; `pickAssignee` hands new records to a person.
- **Public pages** — `public: true` opens a page to visitors without sign-in (forms, booking). The CRM ships a web form that turns visitors into leads.
- **Ownership by default** — managers see only their own records, admins see everything; linking to a record you can't see is rejected. Tables without an owner (`--shared`) are visible to the whole team, editable by the creator or an admin.
- **Typed end to end** — change a database column and the page that shows it fails the check. No hand-written fetch code.
- **Guard rails the agent can't switch off**
  - `check` calls every route against an in-memory database: each must answer 401/403 without a session (unless the file starts with `// crmrails:public`), and a row owned by one manager must not reach another manager (GET) or be changed by them (PATCH/DELETE);
  - public GET routes (and server-rendered pages in `app/site/`) are called as a visitor and must not return a manager's rows;
  - public endpoints that change data must be rate-limited;
  - the app's tests (`app/**/*.test.ts`, `bun test`, in-memory database) must pass;
  - no secrets in code, no environment variables in browser code;
  - a migration that deletes data is not created unless the user approves (`--allow-data-loss`), and the server refuses unapproved ones;
  - a required column without a SQL default is refused, and every migration is replayed on a database that already has rows (`crmrails db --redo` replaces a wrong migration that is not applied yet).
- **Undo** — `crmrails snapshot` / `crmrails undo` for code.

## When to use it — and when not

Use it for: CRMs, client databases, sales pipelines, admin panels, internal tools — apps with users, roles, tables and forms — plus the pages clients use without an account (request forms, booking).

Don't use it for: marketing sites and blogs (only the `shop` pack renders pages for search engines), mobile apps, games, heavy real-time collaboration, or when the team already has a stack.

## Stack

Plain, well-known code — nothing to learn for you or for the model:
[Bun](https://bun.sh) · [Hono](https://hono.dev) (API + typed RPC client) · [Drizzle ORM](https://orm.drizzle.team) · SQLite · React 19 · Zod · TypeScript 7.
The generated code lives in your project and is yours.

## Commands

| Command | What it does |
|---|---|
| `crmrails create <dir> [--bare]` | New app with login + CRM (`--bare`: login only) |
| `crmrails add <pack>` / `crmrails packs` | Add a ready-made feature (`crm`, `portal`, `helpdesk`, `shop`) |
| `crmrails add entity <plural> field:type[!]… [--parent t] [--shared]` | New table + API + list page + record page |
| `crmrails db [--allow-data-loss]` | Create a migration after changing `app/db/` |
| `crmrails db --redo` | Replace the newest migration, only while `data.db` has not applied it |
| `crmrails check [--pretty]` | Types, route probe (access, ownership), tests, secrets, migrations — JSON for agents |
| `crmrails snapshot` / `crmrails undo` | Save / restore the code |

## App layout

```
app/
  db/        tables (Drizzle)           → schema.ts exports them all
  api/       endpoints (Hono), one file per area, mounted in index.ts
  ui/        pages (React), registered in pages.ts; kit.tsx = UI blocks
  test/      bun tests; harness.ts signs in as('manager') and calls the API in-process
drizzle/     migrations (generated)
AGENTS.md    rules for AI agents (generated + your project notes)
```

## For AI agents

Read the app's `AGENTS.md`. Run `bunx crmrails check` after every change; the task is done when it returns `"ok": true`. Full docs in one file: [`llms.txt`](llms.txt).

## Develop crmrails itself

```bash
node scripts/smoke.mjs   # creates an app, checks it, runs it, tests roles, CSV and the migration guard
```

## Limits of the check

- The probe runs the route handlers for real (in-memory database only). `fetch` is blocked during the probe and reported in `warnings`; other side effects (files, child processes) are not blocked.
- Public POST routes (checkout, web forms, webhooks) are not leak-probed: only GET routes are called as a visitor. What a POST returns is covered only by the app's tests.
- Leaks are found by marker text in rows that someone owns (tables with `ownerId`, or `contactId` without `createdBy`). A leak of numbers only (an owned row's id or amount, with no text column) is not detected.
- The migration replay inserts one row per table with only required columns filled; a migration that fails only on particular values (a unique index over duplicate data, a CHECK constraint) can still pass.
- The ownership probe needs to insert a row into each owned table; if it cannot (unusual constraints), it skips that table with a warning. It sends a minimal PATCH body, so a PATCH that rejects it as invalid is not tested. GET routes that need query parameters answer 400 and are not leak-tested.
- Guards added in `app/api/index.ts` instead of the router file are not seen; the probe calls each router directly.
- Without bun the probe and tests do not run; `check` falls back to a text search for `requireUser`/`requireRole` and says so in `warnings`.

## Limits of the packs

- Files: `saveUpload` limits the size of each file, not the total per app or per user. Files are not scanned for malware.
- Helpdesk: SLA counts calendar minutes (no business hours). E-mail in reads Postmark's JSON and a generic JSON format; other providers need a mapping. No auto-close job and no e-mail threading by `In-Reply-To` (only `[#id]` in the subject).
- Mail: no bounce handling; a failed message is retried at most 5 times.
- Shop: one currency per app; no tax, shipping cost or discounts; refunds are made in the provider's dashboard and only recorded here. Stripe and YooKassa are tested with webhook payloads built in the tests and a stubbed `fetch`, not against live accounts. The storefront has no search or categories.

## Roadmap

- **Benchmark**: 20 CRM tasks, an agent with crmrails vs. from scratch — tokens, time, success rate, security defects. Published with the script to reproduce it.
- Packs: `realtime` (live updates), `site` (pages beyond the shop), `deploy`.
- Claude Code plugin and MCP server.

## License

MIT
