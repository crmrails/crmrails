# crmrails

**An AI-first TypeScript framework for business apps: CRMs, warehouses, booking, helpdesks, admin panels.**
`crmrails create` gives an empty app with sign-in, roles and a team. The agent (Claude Code, Cursor, Codex…) assembles the business part with generators — one command per table, form or pipeline — and `crmrails check` tells it, in one line of JSON, what it broke.

```bash
npx crmrails create my-app                 # empty: sign-in, roles, team, UI kit
npx crmrails create my-crm --example crm   # a CRM assembled by four generator commands
cd my-app && bun run dev
```

Open http://localhost:3000 — the first account you create is the admin.

> Status: **v0.2, early.** It works end to end (see the smoke test) but the API may change. No benchmark yet — see [Roadmap](#roadmap).

## What you get

- **An empty base** — sign-in, roles (admin, manager), team management, the UI kit, `check`, `snapshot`/`undo`, `ship`. No contacts, deals or other business tables until you generate them.
- **`crmrails add entity <plural> field:type …`** — writes the table, the endpoints with the owner filter and link checks, a list page, a record page (`/#/<plural>/<id>`), a test file and the migration, and logs every change to the activity log (added with the first entity). Field types: `text`, `email`, `int`, `money`, `date`, `datetime`, `bool`, `enum(a|b)`, `status(a|b|c)`, `ref(<table>)`.
  - `ref(<table>)` links to another record: the link is checked (you cannot link to a record you can't see), lists show the linked name, and the linked record's page gets a tab with these rows.
  - `status(…)` starts at its first value and changes by PATCH; `--flow "a>b,c b>c"` lists the allowed moves (others answer 409, and the generated test checks it); `--kanban` shows the list as drag-and-drop lanes.
  - `,unique` answers 409 on duplicates (per owner on owned tables); `--parent <table>` makes rows belong to a parent row and its owner; `--shared` makes rows visible to the whole team, editable by the creator or an admin; `--ledger` makes add-only tables (stock moves, payments).
- **`crmrails add form <plural> [fields] --path <url> [--also <plural>]`** — a public page and a rate-limited endpoint (honeypot included) that create a row owned by the first admin (`FORM_ASSIGN=round-robin` spreads them), plus a linked row of another entity with `--also` (a contact and its lead deal).
- **`--example crm`** — companies, contacts with a contact page, a deals kanban with allowed stage moves, the activity log and a public contact form, built by running the four generator commands listed in its AGENTS.md (no hand-written pack files).
- **E-mail, files, assignment in every app** — `sendMail` writes to an outbox table and sends through Resend or Postmark only when `MAIL_PROVIDER` is set; `saveUpload` / `sendStored` check file types by content and serve files only through endpoints that checked access; `pickAssignee` hands new records to a person.
- **Typed end to end** — change a database column and the page that shows it fails the check. No hand-written fetch code.
- **Guard rails the agent can't switch off**
  - `check` calls every route against an in-memory database: each must answer 401/403 without a session (unless the file starts with `// crmrails:public`), and a row owned by one manager must not reach another manager (GET) or be changed by them (PATCH/DELETE);
  - public GET routes (and server-rendered pages in `app/site/`) are called as a visitor and must not return a manager's rows;
  - public endpoints that change data must be rate-limited;
  - the app's tests (`app/**/*.test.ts`, `bun test`, in-memory database) must pass;
  - no secrets in code, no environment variables in browser code;
  - a migration that deletes data is not created unless the user approves (`--allow-data-loss`), and the server refuses unapproved ones;
  - a required column without a SQL default is refused, and every migration is replayed on a database that already has rows (`crmrails db --redo` replaces a wrong migration that is not applied yet).
- **Short rules for the agent** — the app's generated AGENTS.md is about 5 KB: commands, the generator cheat-sheet, where things go, the rules the check enforces. Usage details live at the top of the helper files.
- **Deploy with automatic rollback** — `crmrails ship` checks the app, uploads a new release to your server, backs up the database, switches, and checks that the new release answers; if anything fails it puts the previous release and the database back by itself. See [Deploy](#deploy).
- **Undo** — `crmrails snapshot` / `crmrails undo` for code and the local database.
- **Russian interface** — `crmrails create my-app --lang ru`: every text goes through one `t()` dictionary (`app/locales/ru.ts`), money in rubles and dates by locale; generators add English labels they cannot translate as `// TODO translate`, and the check warns about texts without a translation.

### Frozen packs

The earlier hand-written packs — `crm`, `portal` (customer accounts), `helpdesk` (tickets, SLA, e-mail in and out) and `shop` (catalog, checkout, payments, storefront) — are **frozen**: kept in `frozen/`, still passing the check, but not developed and not on the default path. They install only with `crmrails add <pack> --frozen`, and `portal`, `helpdesk` and `shop` bring the old hand-written `crm` pack with them (they are built on its tables), so they do not combine with a CRM made by the generators.

## Deploy

```bash
ssh-copy-id root@203.0.113.10                                  # once: SSH key access (crmrails never handles passwords)
bunx crmrails ship init root@203.0.113.10 --domain crm.example.com
bunx crmrails ship                                             # every update
```

- `ship init` (safe to run again) installs bun and, with a domain, Caddy (apt); creates `/srv/<app>/{releases,shared,backups}`, a systemd service `crmrails-<app>` (`NODE_ENV=production`, `DATABASE_PATH=/srv/<app>/shared/data.db`, `UPLOADS_DIR`, `TRUST_PROXY=1`, secrets from `shared/.env`), a Caddy site and a daily backup timer. Secrets go in `.env.production` locally; it is uploaded with mode 600 and never printed (`PORT`, `DATABASE_PATH` and other settings ship controls are left out of it).
- `ship`: runs the full `crmrails check` (nothing is uploaded if it fails) → takes a local snapshot (code and `data.db`) → uploads the app to `releases/<UTC time>` and runs `bun install --production --frozen-lockfile` → copies the live database to `backups/pre-<id>.db` → points `current` at the release and restarts (migrations run on start) → waits up to 30 s for `/api/health` to answer with the new release id and every migration applied, and for `GET /` to return the page. If any of that fails, it stops the service, points `current` back, restores `pre-<id>.db`, starts the previous release, checks it, and prints `ok: false, rolledBack: true` with the last 30 log lines. The newest 5 releases are kept.
- `ship rollback` goes back one release, code only; `--data` also restores the database from before the current deploy (everything entered since is lost; the replaced database is kept in `backups/`).
- `ship backup` runs `deploy/backup.ts` now (`VACUUM INTO` copy of the database and a tarball of uploads, newest 14 of each kept); `--pull` copies the newest to `.crmrails/backups/` on your machine, because backups on the same disk do not survive losing it.
- `local:/abs/path` instead of `user@host` runs the same scripts in a local folder with a small `bin/svc` instead of systemd (unit files are written to `etc/` but not installed). The smoke test deploys this way. `--dry-run` prints the commands and scripts and connects to nothing.

Limits: one server per target, Debian/Ubuntu with systemd (apt for Caddy); no zero-downtime switch (the service restarts, a few seconds of downtime); a migration that already ran is undone only by restoring the database copy, so data written by the failed release in those seconds is lost; the HTTPS check after a deploy is a warning, not a rollback (certificates can lag behind DNS); backups stay on the server unless you `--pull` them.

## When to use it — and when not

Use it for: CRMs, warehouses, booking, client databases, sales pipelines, admin panels, internal tools — apps with users, roles, tables and forms — plus the pages clients use without an account (request forms).

Don't use it for: marketing sites and blogs, mobile apps, games, heavy real-time collaboration, or when the team already has a stack.

## Stack

Plain, well-known code — nothing to learn for you or for the model:
[Bun](https://bun.sh) · [Hono](https://hono.dev) (API + typed RPC client) · [Drizzle ORM](https://orm.drizzle.team) · SQLite · React 19 · Zod · TypeScript 7.
The generated code lives in your project and is yours.

## Commands

| Command | What it does |
|---|---|
| `crmrails create <dir> [--lang ru] [--example crm]` | New empty app (`--example crm`: a CRM built by the generators; `--lang ru`: Russian interface) |
| `crmrails add entity <plural> field:type[!][,unique][=Label]… [--parent t] [--shared] [--ledger] [--kanban] [--flow "a>b"]` | New table + API + list page + record page + test + migration |
| `crmrails add form <plural> [field…] [--path url] [--title label] [--also <plural>]` | Public page + rate-limited endpoint that creates a row |
| `crmrails db [--allow-data-loss]` | Create a migration after changing `app/db/` |
| `crmrails db --redo` | Replace the newest migration, only while `data.db` has not applied it |
| `crmrails check [--pretty]` | Types, route probe (access, ownership), tests, secrets, migrations — one line of JSON |
| `crmrails snapshot` / `crmrails undo [--code]` | Save / restore the code and the local database (`--code`: keep the data) |
| `crmrails ship init <user@host> [--domain d]` | Set up a server once: bun, a systemd service, daily backups, Caddy with HTTPS |
| `crmrails ship [--dry-run]` | Check, deploy, check the live app; roll back code and data by itself on failure |
| `crmrails ship rollback [--data]` / `ship backup [--pull]` / `ship status` | Go back a release (`--data`: also the data) / back up now (`--pull`: copy here) / what runs there |
| `crmrails packs` / `crmrails add <pack> --frozen` | The frozen packs |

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
node scripts/smoke.mjs   # empty app, generators, the crm example, frozen packs, ship, Russian UI
```

## Limits of the check

- The probe runs the route handlers for real (in-memory database only). `fetch` is blocked during the probe and reported in `warnings`; other side effects (files, child processes) are not blocked.
- Public POST routes (checkout, web forms, webhooks) are not leak-probed: only GET routes are called as a visitor. What a POST returns is covered only by the app's tests.
- Leaks are found by marker text in rows that someone owns (tables with `ownerId`, or `contactId` without `createdBy`). A leak of numbers only (an owned row's id or amount, with no text column) is not detected.
- The migration replay inserts one row per table with only required columns filled; a migration that fails only on particular values (a unique index over duplicate data, a CHECK constraint) can still pass.
- The ownership probe needs to insert a row into each owned table; if it cannot (unusual constraints), it skips that table with a warning. It sends a minimal PATCH body, so a PATCH that rejects it as invalid is not tested. GET routes that need query parameters answer 400 and are not leak-tested.
- Guards added in `app/api/index.ts` instead of the router file are not seen; the probe calls each router directly.
- Without bun the probe and tests do not run; `check` falls back to a text search for `requireUser`/`requireRole` and says so in `warnings`.

## Limits of the languages

- Two interface languages: English and Russian (`--lang ru` at create; switching later means editing `LANG` in `app/i18n.ts`). Server error messages stay English and are translated in the browser by exact text (plus "… not found", "too many requests…", "… already exists").
- The check finds texts without a translation only where `t()` gets a literal; `t(variable)` (statuses, enum values) is not checked.
- Server messages for generated entities name the record in English (`deal not found`); the generator adds that word to the dictionary (translated when `--singular-title` is in Russian, a TODO otherwise).
- Russian plural forms are not handled ("{n} products" reads as "товаров — {n}").

## Limits of the generators and the frozen packs

- Generators write one entity per command; a link to the same table, many-to-many links, CSV import/export and computed fields are written by hand. `--flow` covers one status field per entity; a status starts at its first value.
- `add form` creates rows of entities made by `add entity` only, without required links; its owner is the first admin or round-robin.
- The generators read what earlier generators wrote from `crmrails.json`; tables edited by hand afterwards are not re-read (labels and links come from the record there).

- Files: `saveUpload` limits the size of each file, not the total per app or per user. Files are not scanned for malware.
- Frozen helpdesk: SLA counts calendar minutes (no business hours). E-mail in reads Postmark's JSON and a generic JSON format; other providers need a mapping. No auto-close job and no e-mail threading by `In-Reply-To` (only `[#id]` in the subject).
- Mail: no bounce handling; a failed message is retried at most 5 times.
- Frozen shop: one currency per app; no tax, shipping cost or discounts; refunds are made in the provider's dashboard and only recorded here. Stripe and YooKassa are tested with webhook payloads built in the tests and a stubbed `fetch`, not against live accounts. The storefront has no search or categories.

## Roadmap

- **Benchmark**: 20 CRM tasks, an agent with crmrails vs. from scratch — tokens, time, success rate, security defects. Published with the script to reproduce it.
- Generators: CSV import/export, many-to-many links, `site` (public pages beyond forms).
- Claude Code plugin and MCP server.

## License

MIT
