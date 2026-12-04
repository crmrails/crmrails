# crmrails

**An AI-first TypeScript framework for business apps: CRMs, warehouses, booking, helpdesks, admin panels.**
`crmrails create` gives an empty app with sign-in (password reset, invites by e-mail, two-factor), roles and a team. The agent (Claude Code, Cursor, Codex…) assembles the business part with generators — one command per table, form or pipeline — `crmrails check` tells it, in one line of JSON, what it broke, and `crmrails try` runs the app and uses it as an admin and two managers.

```bash
npx crmrails create my-app                 # empty: sign-in, roles, team, UI kit
npx crmrails create my-crm --example crm   # a CRM assembled by eight generator commands
npx crmrails create my-saas --tenants      # organizations: each company signs up and gets its own space
cd my-app && bun run dev
```

Open http://localhost:3000 — the first account you create is the admin.

> Status: **v0.2, early, not on npm yet.** It works end to end (424 smoke checks) but the API may change. How often AI agents pick it is measured below.

## How often an AI agent picks it (measured)

We ask independent AI judges which starting point an agent should use for a list of real requests — "a CRM for a car repair shop", "online booking for a salon", "we pay for HubSpot, build our own and move the data" — when the user wants **their own app** (owned, changeable, no subscription). Candidates are everything real: Laravel + Filament, Next.js + Supabase, Django admin, Refine, PocketBase, Directus, self-hosted open-source products, and crmrails. Each judge reads the code, then builds one task with crmrails by hand. Three judges per measurement, 35 requests each (30 ordinary ones and 5 "we are leaving a paid SaaS").

```mermaid
---
config:
  themeVariables:
    xyChart:
      plotColorPalette: "#257de0"
---
xychart-beta
  title "Picked as the best start, requests 1-30 (%)"
  x-axis ["Round 1", "Round 2", "A", "B", "C", "D"]
  y-axis "%" 0 --> 100
  bar [8.9, 5.6, 13.3, 21.1, 33.3, 31.1]
```

Rounds 1-2 were early versions with hand-written packs; A-B came after the empty base, generators, import and deploy; C-D after computed totals, booking, organizations and paged lists. From A on, judges were told to treat the package as published on npm (it is not yet — a release step, not a product property).

The same requests were used while improving crmrails, so we also measured on a **holdout set**: 35 new requests (a print shop, a vet clinic, a car wash, equipment rental, a language school…) and three new hands-on tasks that nobody had seen.

```mermaid
---
config:
  themeVariables:
    xyChart:
      plotColorPalette: "#257de0"
---
xychart-beta
  title "Latest version, all 35 requests (%)"
  x-axis ["Original C", "Original D", "Holdout 1", "Holdout 2"]
  y-axis "%" 0 --> 100
  bar [37.1, 32.4, 77.1, 83.8]
```

The holdout set turned out easier: it is mostly niche business tracking, where no strong open-source product exists. On a mix like the original set (which includes shops, helpdesks, dashboards and task trackers) the honest figure is about one in three; on niche tracking apps, about four in five.

**Cost for a cheap model.** Claude Haiku built the same two apps with crmrails and from scratch; a second model tested every app (sign-in, roles, another manager's rows, features, security holes). Input tokens read by the agent:

```mermaid
---
config:
  themeVariables:
    xyChart:
      plotColorPalette: "#257de0"
---
xychart-beta
  title "Haiku: input tokens per app (millions)"
  x-axis ["CRM scratch", "CRM early", "CRM later", "Stock scratch", "Stock early", "Stock + totals"]
  y-axis "M tokens" 0 --> 2
  bar [0.49, 1.28, 0.54, 0.88, 1.58, 0.85]
```

Most of what an agent reads is its own context on every step, so the cost follows the number of steps. A CRM now takes 8 steps (median of 3 runs) against 6 from scratch; with computed totals a warehouse takes 12 against 11. "Later" and "+ totals" were measured on the versions just before the last merge; the merged version has not been re-benchmarked yet. All apps worked on both sides; the crmrails ones had no security holes in 30 runs, the from-scratch ones had 3-5 per app in earlier runs.

| Measurement | Requests 1-30 | Leaving a SaaS (31-35) | All 35 | "Would use it myself" |
|---|---|---|---|---|
| Round 1 | 8.9 % | — | — | 2 of 3 |
| Round 2 | 5.6 % | 0 % | 4.8 % | 1 of 3 |
| A / B | 13.3 % / 21.1 % | 6.7 % / 6.7 % | 12.4 % / 19.0 % | 2 / 3 of 3 |
| C / D | 33.3 % / 31.1 % | 60 % / 40 % | 37.1 % / 32.4 % | 3 / 3 of 3 |
| Holdout 1 / 2 | 84.4 % / 87.8 % | 33.3 % / 60 % | 77.1 % / 83.8 % | 3 / 3 of 3 |

| Haiku, input tokens (steps) | From scratch | crmrails, early | crmrails, later |
|---|---|---|---|
| CRM: clients, cars, two roles | 0.49 M (6) | 1.28 M (16) | 0.54 M (8, median of 3) |
| Warehouse: stock, no negative balance | 0.88 M (11) | 1.58 M (18) | 0.85 M (12, median of 3, with `add total`) |

Where judges still pick something else, and rightly: online shops (WooCommerce, Medusa), helpdesks (Zammad, FreeScout), dashboards over existing data (Metabase), Telegram-bot admin panels (Django next to the bot), task trackers (Plane), knowledge bases (BookStack), dealer and B2B portals (Odoo, Laravel + Filament).

Caveats: the judges are AI models (Claude, Sonnet, Haiku), told to ignore who made which tool; three judges per measurement, so one measurement moves by several points; the holdout set was written by us; "from scratch" Haiku runs are single runs; the package is not on npm, so in the real world nobody can pick it yet.

## What you get

- **An empty base** — sign-in, roles (admin, manager), team management, the UI kit, `check`, `snapshot`/`undo`, `ship`. No contacts, deals or other business tables until you generate them.
- **Sign-in basics in the base** — forgot password (an e-mailed link that works once, for 30 minutes; the request answers the same for an unknown address), changing one's own password (the current one is required; other sessions are signed out), invites by e-mail instead of a temporary password (the admin also sees the link, for when e-mail is not set up), optional two-factor sign-in with an authenticator app and 10 recovery codes, and e-mail confirmation for self sign-up in `--tenants` apps. Link tokens are stored as SHA-256 hashes; links start with `APP_URL`; mail goes through the outbox. `check` tries each misuse for real (below); `app/test/signin.test.ts` tests them; `crmrails help signin` has the routes.
- **`crmrails add entity <plural> name:type[:required][:unique][:label=Text] …`** — writes the table, the endpoints with the owner filter and link checks, a list page with search, filters and pages (`GET /api/<plural>?q=&<filter>=&limit=&offset=` answers `{ rows, total }`), a record page (`/#/<plural>/<id>`), a test file and the migration, and logs every change to the activity log (added with the first entity). Field types: `text`, `email`, `int`, `money`, `date`, `datetime`, `bool`, `enum:a,b`, `status:a,b,c`, `ref:<table>`. The syntax needs no quotes in bash or zsh (`client:ref:clients:required`, `make:text:required:label=Марка`); the older `client:ref(clients)!` and `make:text!=Марка` still work inside quotes. It prints the routes with methods, the JSON fields, the pages and files it wrote, and where business rules go.
  - `ref:<table>` links to another record: the link is checked (you cannot link to a record you can't see), lists show the linked name, and the linked record's page gets a tab with these rows.
  - `status:…` starts at its first value and changes by PATCH; `--flow a:b,c/b:c` (or the older `--flow "a>b,c b>c"`) lists the allowed moves (others answer 409, and the generated test checks it); `--kanban` shows the list as drag-and-drop lanes.
  - `contract:file:types=pdf` holds one file, `photos:file:many:max=5mb` up to 20: uploaded on the record page (the type is read from the file's first bytes), downloaded only through `GET /api/<plural>/:id/<field>` with the same filter as the row, shown on the list and record pages (images as a preview), deleted with the row. `check` plants a file in manager A's row and fails if manager B or a visitor can download it (`crmrails help files`).
  - `:unique` answers 409 on duplicates among one owner's rows; `:unique:global` in the whole table (VIN, SKU), at the price of telling everyone that a value exists (`crmrails help owners`). A new row belongs to the owner of its `--parent` row, else of its first required link to an owned table, so a car an admin adds to a manager's client is that manager's (`--owner-from creator`: whoever adds it). `--shared` makes rows visible to the whole team, editable by the creator or an admin; `--ledger` makes add-only tables (stock moves, payments).
- **`crmrails add total <table>.<name> sum:<child>.<field> | count:<child> [--where f=v] [--min n] [--max n]`** — a value computed from child rows (stock, rent debt, invoice total, points): one SQL subquery in `app/db/totals.ts`, carried by the table's list and record API and shown on its pages. A ledger made with `--kind in,out` is summed with signs (in adds, out subtracts), so amounts stay positive. With `--min`/`--max` every write to the child runs in a transaction that checks the bound after the write and answers 409; a test for the sum and the bound is written.
- **`crmrails add form <plural> [fields] --path <url> [--also <plural>]`** — a public page and a rate-limited endpoint (honeypot included) that create a row, plus a linked row of another entity with `--also` (a contact and its lead deal). Each request keeps where the visitor came from (`utm_source` … `utm_term`, referrer, page) in `lead_sources`, shown in a Source tab of the record. The owner comes from `LEAD_RULES` in `app/api/_leads.ts` (by a UTM value or a field of the record), then `FORM_ASSIGN` (first admin, or round-robin between managers), and gets an e-mail with a link to the record (`crmrails help leads`). Not in `--tenants` apps yet.
- **`crmrails add embed <form path> --allow mysite.com,other.com`** — the same form on another site (WordPress, Webflow, Wix, Squarespace, a landing page): prints a one-line script tag that draws the form in the page and sends the page's UTM, or an iframe. Posts from sites not in the list (kept in the generated file, plus `EMBED_ORIGINS` in `.env`; no wildcards) get 403 and no CORS header; the frame may be shown only on those sites.
- **`crmrails add hook <source> --to <entity>`** — an incoming webhook for form builders (Typeform, Webflow forms, Google Forms through Apps Script, WordPress form plugins, any JSON or form-encoded POST): the URL ends with a random secret from `.env` (a wrong one gets 404), 60 deliveries a minute per IP, a delivery with the same id (or the same body) within a day is stored once, admins see the last deliveries and why one was refused at `/#/hook-log`. Fields are mapped by `imports/<source>.json` in the format of `crmrails import`, by the same code; example mappings are in `crmrails help leads` as text, written from the services' docs and not tested against live accounts. `check` calls every receiver: a wrong or missing secret must get 401/404 and write nothing, one address must hit 429, and the answer to a good delivery must carry no ids, lists or other records' text.
- **`crmrails add report <name> --from <table> --group <field>|<date>:month (--sum <field> | --count) [--where f=v]`** — a sum or a count by a field or by day, week or month: an API with the list's access rules, a page with a period filter and an SVG chart (no chart library) with a table view, and a test of the numbers per owner. `crmrails check` fails when a report's numbers change for manager B after manager A adds rows. Every generated list also exports its filtered rows as CSV and Excel (.xlsx written without a library).
- **`crmrails add print <table> --template invoice|work-order|receipt`** — an HTML page of one record (with its child rows and their total) laid out for paper; the browser's print dialog saves it as PDF.
- **`crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--capacity <n>|<field>] [--multi-day]`** — bookings of a shared resource (a master, a table, a room, a tour, a bike): working hours and days off per resource, free slots computed from the hours minus bookings and the service's length, no double booking (the check and the write in one transaction, 409), seats per time (`--capacity`) or whole days from date to date (`--multi-day`), which services each resource does and "anyone free", times stored as UTC and shown in `APP_TZ`, a staff schedule page per day and a public booking page that returns free times only. A resource row linked to an account (`user:ref:users`) is that person: they see only their own schedule and set their own hours. Every booking gets a private link for the client to cancel or move it, sent by e-mail when they give an address. The resource and service names become visible to visitors (`// crmrails:public-read`); the bookings table is a front desk (`// crmrails:team-edit`).
- **`crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]...`** — a staff role beyond admin and manager (technician, doctor, team lead) with rights per table: 403 on tables it is not given and on writes where it may only read; its rows are the ones it owns, all of them, or the ones assigned to it through a `ref:users` field (a technician sees the requests assigned to them). Rights live in `app/db/roles.ts`; `check` calls every staff route as each role.
- **`crmrails add accounts <kind> --record <table> [--sees <table>]... [--create <table>]... [--reads <table>]... [--signup]`** — sign-in for people outside the company (residents, dealers, customers, students): each account belongs to one record (a flat, a dealer company) and sees only rows linked to it, plus `--shared` tables read-only. Own tables, cookie and guard; staff send one-time invite links from the record's page; a small cabinet (list and record pages, an add form). `check` calls every account route as a second account of each kind and every staff route with an account's cookie, and fails on a leak.
- **`crmrails add reminder <table>.<date field> --before 1d --to owner|<email field>|<link field> [--when stage=open]`** and **`crmrails add job <name> --every 15m|1h|1d|1w|1mo [--at 09:00] [--day 1]`** — e-mail reminders before a deadline or a hearing, and recurring work (monthly rent charges), run by a scheduler inside the app process (`APP_TZ`; on a server that is the app's own systemd service). A reminder goes through the mail outbox once per row and date, a job once per scheduled moment, also across restarts (both are claimed in a table with a unique index before the work). Each gets a test with a clock of its own (`crmrails help jobs`).
- **Tasks, calendars, saved views, bulk edit, comments** (`crmrails help crm`) — `crmrails add tasks --on deals,contacts [--remind 1h]`: tasks with a due moment, a status and an assignee (the task's owner: a manager sees the tasks assigned to them; anyone may hand one to a colleague), a Tasks tab with a form on each record page, `/#/my-tasks` (overdue and due today), a calendar by due, and an e-mail to the assignee before it is due through `add reminder`. `crmrails add calendar <plural>.<date field>` (or `--calendar <field>` on `add entity`): a month page of any entity with a date, fed by its list and so by its owner filter. `crmrails add views <plural>…`: named filters per person on list pages; every list filters by status, links, dates, when rows were added and (for admins) by owner. `crmrails add bulk <plural>…`: tick rows, then change their status, hand them to another person (admins; rows whose owner follows them move too) or delete them, every row or none; `check` calls each bulk route as another manager with the first one's ids. `crmrails add comments <plural>…`: comments on the record page shown with every change to the record (edits are logged with what changed: "stage lead → won"), seen by whoever may see the record. Tasks and comments import from HubSpot and Pipedrive with their assignees and authors (`import --init hubspot|pipedrive`).
- **`--example crm`** — companies, contacts with a contact page, a deals kanban with allowed stage moves, tasks with My tasks, a calendar and a reminder, saved views and bulk edit on the lists, comments and history on the record pages, the activity log and a public contact form, built by running the eight generator commands listed in its AGENTS.md (no hand-written pack files).
- **E-mail, files, assignment in every app** — `sendMail` writes to an outbox table and sends through Resend or Postmark only when `MAIL_PROVIDER` is set; `saveUpload` / `sendStored` check file types by content and serve files only through endpoints that checked access; `pickAssignee` hands new records to a person.
- **Organizations, when you ask for them** — `crmrails create <dir> --tenants` (or `crmrails add tenants` before the first entity): sign-up creates an organization and its first admin (and e-mails a link that confirms the address), admins invite people into their own organization, roles are per organization. `crmrails try` signs up two organizations and checks that the second sees none of the first one's rows. The rules are in `crmrails help tenants`; the app's AGENTS.md gets one line pointing there. Every table `add entity` writes gets `orgId` from the session, `visibleTo` filters by organization before owner, shared tables filter with `inOrg`, public forms name their organization in the path (`/#/contact-us/<slug>`), `import --org <slug>` writes into one organization. An app made without the flag has none of it, and its AGENTS.md says nothing about it.
- **Typed end to end** — change a database column and the page that shows it fails the check. No hand-written fetch code.
- **Guard rails the agent can't switch off**
  - `check` calls every route against an in-memory database: each must answer 401/403 without a session (unless the file starts with `// crmrails:public`), and a row owned by one manager must not reach another manager (GET) or be changed by them (PATCH/DELETE);
  - public GET routes (and server-rendered pages in `app/site/`) are called as a visitor — bare, with `?date=<today>&<link>Id=<planted row>`, and with each non-secret column of every private row as a query parameter (`?number=…`, one at a time) — and must not return a manager's rows, nor rows of a shared table unless it is marked `// crmrails:public-read`; columns named like code/token/secret are never sent, so a lookup by number AND secret code stays green;
  - a public GET that looks rows up by what the visitor sends (a path parameter or query) must be rate-limited, so codes and numbers cannot be guessed;
  - on shared tables only the creator or an admin changes a row: manager B calls every route that takes an id (PATCH, PUT, DELETE and POST actions, hand-written ones included) on rows manager A created, and any change in the database fails the check (`// crmrails:team-edit: <table>` for tables the whole team edits);
  - in an app with organizations, every route is called by an admin and a manager of a second organization: a row of the first one in a response, or a change to one of its rows, fails, and so does a table without `orgId`;
  - every file column (`// crmrails:files:` in app/db, written by `add entity`) gets a real file in the planted row, and every GET route with a path parameter is called as manager B and as a visitor: getting the file's bytes fails the check;
  - a reminder or job file not listed in `app/jobs/index.ts`, or a `server.ts` that does not start the scheduler, fails the check (it would never run);
  - public endpoints that change data must be rate-limited;
  - sign-in, tried for real on the routes of the base: `/auth/forgot` must answer the same for an e-mail without an account; the token of a reset, invite or confirmation link must not be stored as it is, must work once and must stop working (25 hours for a reset, 31 days for the others, on a moved clock); account A's reset link must not set account B's password even when the body names B; a reset and a password change must end the other sessions; a password change without the right current password must fail; with two-factor on, `/auth/login` without a right code must sign nobody in, and a code or a recovery code must work only once;
  - the app's tests (`app/**/*.test.ts`, `bun test`, in-memory database) must pass;
  - no secrets in code, no environment variables in browser code;
  - a migration that deletes data is not created unless the user approves (`--allow-data-loss`), and the server refuses unapproved ones;
  - a required column without a SQL default is refused, and every migration is replayed on a database that already has rows (`crmrails db --redo` replaces a wrong migration that is not applied yet).
- **Short rules for the agent** — the app's generated AGENTS.md is about 6.4 KB: commands, the generator cheat-sheet, where things go, the rules the check enforces. Recipes are printed when needed: `crmrails help accounts|booking|deploy|files|import|jobs|leads|lists|owners|public|reports|roles|signin|tenants|tests|totals`.
- **Deploy with automatic rollback** — `crmrails ship` checks the app, uploads a new release to your server, backs up the database, switches, and checks that the new release answers; if anything fails it puts the previous release and the database back by itself. See [Deploy](#deploy).
- **Undo** — `crmrails snapshot` / `crmrails undo` for code and the local database.
- **Import from files and SaaS APIs** — `crmrails import contacts imports/pipedrive.json` reads a REST API described by a short JSON config (base URL, auth from `.env` including OAuth2 refresh, GET or POST lists, pagination, field mapping with nested paths, transforms, links between imported tables, owner per row, opening balances, comments per record), or a CSV/XLSX/JSON file. One engine, no per-vendor code; example configs for HubSpot, Pipedrive, Acuity Scheduling, Zoho Inventory and Zendesk. See [Import](#import).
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

## Import

```bash
bunx crmrails add external companies contacts          # once: externalSource + externalId columns, unique together
bunx crmrails import companies imports/acme.json --dry-run
bunx crmrails import companies imports/acme.json
bunx crmrails import contacts people.csv --id Email     # a file whose columns are named like the fields
bunx crmrails import --init pipedrive                   # an example config to start from
```

- The config (`imports/<service>.json`) has `baseUrl`, `auth` (`bearer`, `header`, `query` or `basic`, each naming an environment variable read from the app's `.env`), optional `rateLimit` and `retry`, and per table an `endpoint`, `items` (where the list is in the answer), `pagination` (`page`, `offset`, `cursor`, or `link` from the body or the `Link` header), `id` and `fields`. A field is a path (`org.name`, `emails.0.value`), a `template`, a constant `value`, with `transform` (`trim`, `lower`, `upper`, `number`, `int`, `cents`, `date`, `bool`, `digits`, `first`, `join`), `map` and `default`, or a link `{ "ref": "companies", "path": "org_id" }` resolved to the row imported earlier with that external id. `"file": "data/x.xlsx"` instead of `baseUrl` maps a file the same way.
- Rows are upserted by `(externalSource, externalId)`: a second run updates changed rows and counts the rest as unchanged. Values are converted to the column type; a row is rejected (with the reason in the report) when a required column is empty, a value is not in the column's enum, a link is not imported yet, or the database refuses it.
- `--dry-run` runs every row inside a transaction that is rolled back and reports what would be created, updated and rejected.
- Requests are throttled with `rateLimit`, retried on network errors, 408, 425, 429 and 5xx with exponential backoff (or `Retry-After`), and the credentials are only sent to the `baseUrl` host.
- Each page is one transaction; after it commits, the position is saved in `.crmrails/imports/`. If the import stops (the API keeps failing, the process is killed), the same command continues from the next page. The saved position is dropped when the config, the file or the snapshot changes.
- Before a real run the code and the database are snapshotted; `crmrails undo` puts the database back. A run that changes nothing removes its snapshot. Every run writes a JSON report to `.crmrails/imports/`.
- Owner per row: `"ownerId": { "path": "responsible_user_id", "users": { "123": "anna@example.com" } }`, or `"usersFrom"` (the source's user list, matched by e-mail), or `"users": "email"`. Rows whose owner is not mapped get `--owner` (or the first admin) and are listed in the report under `owners.unmapped`. Without a mapping, rows of a child entity get the owner of the row they link to, as in the app.
- POST list endpoints (`"method": "POST"`, `"body"`; the page, offset or cursor goes in the body), `{NAME}` placeholders in `baseUrl`/`endpoint` read from `.env` and hidden in messages and saved positions (an account id or a webhook token in the path), and OAuth2 (`"type": "oauth2"`: a new access token from `tokenUrl` on a 401, with the client id, secret and refresh token from `.env`, `"scheme"` when the token is not sent as Bearer; when the service may replace the refresh token, the import stops and asks for `--save-tokens`, the only case where it writes `.env`).
- `"opening": true`: a stock or debt snapshot goes into a ledger as one row per item, stored with the external id `opening:<id>`, so a second run replaces it; two rows for one item are rejected. Transforms `abs` and `sign` turn a signed balance into a positive amount and a kind.
- History: comments and notes as a child entity linked by the parent's external id; `"forEach": "deals"` calls an endpoint once per imported deal (`{parent}` in the endpoint or body, `$parent` as a path).
- `crmrails import --init <service>` copies an example config for HubSpot, Pipedrive, Acuity Scheduling, Zoho Inventory or Zendesk from `imports/examples/`. They are written from the services' public API docs and were not run against live accounts; field names, custom fields and status ids differ per account and must be checked with `--dry-run`.
- `crmrails check` fails on keys, tokens, passwords or credential headers written in `imports/*.json`, on values instead of variable names in an OAuth2 `bodyEnv`, on `forEach` without `{parent}`, and on a user mapping on a column other than the owner.

Limits: rows are written straight into the table, not through the API, so endpoint rules and the activity log do not apply (column types, required columns, enums, unique indexes and foreign keys do). Owners are matched by e-mail only. Rows deleted in the source stay. A link can only point to a table imported earlier. Files are read whole into memory; XLSX takes the first row as column names and reads cached formula values; `.xls` is not read. A date given as a number is read as an Excel day number below 100000, Unix seconds below 10^11, milliseconds above. No GraphQL; OAuth2 covers token requests with fields from `.env` (refresh token, or login and key), not the browser authorization step, which the user does in the service. History rows are written as plain rows of a child table, not into the activity log. `X-RateLimit-*` headers are not read. While a page is being written (a few milliseconds), a write from the running app can fail with "database is locked". `undo` restores the whole database, including anything the app wrote after the snapshot (the replaced file is kept in `.crmrails/undone/`).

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
| `crmrails create <dir> [--lang ru] [--example crm] [--tenants]` | New empty app (`--example crm`: a CRM built by the generators; `--lang ru`: Russian interface; `--tenants`: organizations) |
| `crmrails add tenants` | Organizations in an app that has no entities yet |
| `crmrails add entity <plural> name:type[:required][:unique[:global]][:label=Text]… [--parent t] [--shared] [--ledger] [--kanban] [--flow a:b] [--owner-from <link>\|creator] [--assign] [--calendar <field>]` | New table + API + list page (search, filters, pages) + record page + test + migration |
| `crmrails add form <plural> [field…] [--path url] [--title label] [--also <plural>]` | Public page + rate-limited endpoint that creates a row; keeps UTM; the owner gets an e-mail |
| `crmrails add embed <form path> --allow site1,site2` | That form on other sites: a script tag or an iframe, CORS allowlist |
| `crmrails add hook <source> --to <entity>` | Incoming webhook: secret URL, rate limit, repeats stored once, log for admins; mapping in `imports/<source>.json` |
| `crmrails add total <table>.<name> sum:<child>.<field> \| count:<child> [--where f=v] [--sign f] [--min n] [--max n]` | Computed value in the API and pages; a bound checked in one transaction (409) |
| `crmrails add booking <plural> --resource t [--service t] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--capacity n\|field] [--multi-day]` | Working hours, days off, free slots, no double booking, seats, whole days, services per resource, "anyone free", the client's cancel/move link, staff schedule, public booking page |
| `crmrails add role <name> [--can <table>:read\|write[:all]]… [--sees <table> --by <field>]…` | A staff role with rights per table (403), its own / all / assigned rows |
| `crmrails add accounts <kind> --record <table> [--sees t [--by link]]… [--create t]… [--reads t]… [--signup]` | Sign-in for people outside the company, each seeing only rows of one record; invite links; a small cabinet |
| `crmrails add tasks --on <plural>[,<plural>] [--remind 1h]` | Tasks with a due moment and an assignee on records: a tab with a form, My tasks (overdue, today), a calendar, a reminder |
| `crmrails add calendar <plural>.<date field>` | A month calendar page of an entity with a date (also `--calendar <field>` on `add entity`) |
| `crmrails add views <plural>…` | Saved views: named filters per person on list pages |
| `crmrails add bulk <plural>…` | Tick rows: change status, hand to another person (admins), delete; every row or none, probed by `check` |
| `crmrails add comments <plural>…` | Comments and the change history on record pages, for whoever may see the record |
| `crmrails add reminder <table>.<date field> --before 1d --to owner\|<field> [--when f=v] [--at 09:00]` | An e-mail before a date, once per row and date, sent by the scheduler in the app |
| `crmrails add job <name> --every 15m\|1h\|1d\|1w\|1mo [--at 09:00] [--day 1]` | Recurring work run once per scheduled moment, with a test that sets the clock |
| `crmrails add report <name> --from t --group f[:day\|week\|month] (--sum f \| --count) [--where f=v] [--chart bar\|line]` | Sums or counts by field or period: API with the owner filter, page with a period filter and a chart, test |
| `crmrails add print <table> --template invoice\|work-order\|receipt [--lines <child>]` | One record as an HTML page for paper; PDF from the browser's print dialog |
| `crmrails db [--allow-data-loss]` | Create a migration after changing `app/db/` |
| `crmrails db --redo` | Replace the newest migration, only while `data.db` has not applied it |
| `crmrails check [--pretty]` | Types, route probe (access, ownership, sign-in misuse), tests, secrets, migrations — one line of JSON |
| `crmrails try` | Starts the app on a free port with a temporary database, signs up an admin, invites two managers (each sets a password from the one-time link), uses every entity's endpoints (file fields: uploads and downloads as A, B and a visitor; CSV and Excel export; reports and print forms), every public form and every booking (two visitors racing for one slot, the last seats or the same days; the client's link), builds the pages, stops; prints pass/fail |
| `crmrails add external <table>…` | `externalSource` / `externalId` columns (unique together) for imports; `add entity … --external` for new tables |
| `crmrails import <table> <file \| imports/x.json> [--dry-run] [--restart] [--owner email] [--org slug] [--save-tokens]` | Upsert rows from a CSV/XLSX/JSON file or a REST API; resumable; snapshot before; JSON report |
| `crmrails import --init <service>` | Copy an example config (acuity, hubspot, pipedrive, zendesk, zoho-inventory) to `imports/` |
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

Read the app's `AGENTS.md`. Run `bunx crmrails check` after every change and `bunx crmrails try` before finishing; the task is done when check returns `"ok": true` and try prints `all passed`. Full docs in one file: [`llms.txt`](llms.txt).

## Develop crmrails itself

```bash
node scripts/smoke.mjs   # empty app, generators, the crm example, frozen packs, ship, Russian UI, import, organizations, files, reminders and jobs, leads
```

## Limits of the check

- The probe runs the route handlers for real (in-memory database only). `fetch` is blocked during the probe and reported in `warnings`; other side effects (files, child processes) are not blocked.
- Public POST routes (checkout, web forms, webhooks) are not leak-probed: only GET routes are called as a visitor. What a POST returns is covered only by the app's tests, except receivers marked `// crmrails:hook` (made by `add hook`): the probe sends them one delivery built from their mapping and fails on ids, lists or other records' text in the answer. Their secret is checked by sending a wrong one and none; a receiver that takes the secret from somewhere other than the path is reported as having none. Forms on other sites are checked for wildcards in their list of sites, not called from another origin (their generated test does that).
- Leaks are found by marker text planted in rows: owned rows (tables with `ownerId`, or `contactId` without `createdBy`) must not reach another manager, and owned or shared rows must not reach a visitor. A leak of numbers only (an id or an amount, with no text column) is not detected.
- The migration replay inserts one row per table with only required columns filled; a migration that fails only on particular values (a unique index over duplicate data, a CHECK constraint) can still pass.
- The ownership probe needs to insert a row into each owned table; if it cannot (unusual constraints), it skips that table with a warning. It sends a minimal PATCH body, so a PATCH that rejects it as invalid is not tested. Public GET routes are tried with one known column at a time as a query parameter; a lookup that needs two ordinary parameters together (not a secret) is not found. Each probe request comes from a new address, so rate limits do not hide a leak.
- Guards added in `app/api/index.ts` instead of the router file are not seen; the probe calls each router directly.
- The creator-only rule on shared tables is checked on routes with an id in the path; a bulk route without one (`POST /attendance` with a list of ids in the body) is not tested.
- The empty-body rule sends `{}` to PATCH/PUT routes with a path parameter, as the owner of the planted rows, and flags only answers of 500 and above; a PATCH that accepts `{}` and does nothing passes.
- Organizations: the probe calls routes of organization B with ids of organization A's rows and watches those rows; a POST without an id in the path (a create) is not checked for writing into organization A (the generated test checks that `orgId` in the body is ignored). A route that reads organization A's data by something other than an id in the path (a query parameter, a slug) is not found. Public GET routes are called as a visitor with ids of A's rows and with A's slug; one that takes the organization from elsewhere (a query parameter, a header) is not called with it.
- Files: the probe calls GET routes with the planted row's id as the first path parameter and 0 for the others; a route that finds the file by a query parameter or by its stored path is not called that way. Only columns marked `// crmrails:files:` get a planted file.
- Reminders and jobs: the check sees that each file in `app/jobs` is listed and that `server.ts` starts the scheduler; what a reminder sends and what a job does is covered by their tests only.
- Without bun the probe and tests do not run; `check` falls back to a text search for `requireUser`/`requireRole` and says so in `warnings`.

## Limits of the languages

- Two interface languages: English and Russian (`--lang ru` at create; switching later means editing `LANG` in `app/i18n.ts`). Server error messages stay English and are translated in the browser by exact text (plus "… not found", "too many requests…", "… already exists").
- The check finds texts without a translation only where `t()` gets a literal; `t(variable)` (statuses, enum values) is not checked.
- Server messages for generated entities name the record in English (`deal not found`); the generator adds that word to the dictionary (translated when `--singular-title` is in Russian, a TODO otherwise).
- Russian plural forms are not handled ("{n} products" reads as "товаров — {n}").

## Limits of the generators and the frozen packs

- Generators write one entity per command; a link to the same table, many-to-many links are written by hand. `add total` covers sums and counts over one child table (with signs and one filter); averages, totals over two levels (lines of orders of a client) and values from other formulas are written by hand. Its bound is checked only on writes through the child's generated endpoints, not on `crmrails import` or hand-written endpoints. `--flow` covers one status field per entity; a status starts at its first value.
- `add form` creates rows of entities made by `add entity` only; a required link is accepted only to a shared table marked public-read (the visitor picks it from a list); its owner is the first admin or round-robin.
- `add report`: one series per report (one sum or count, one grouping), no pie charts or dashboards of several reports, no averages; periods use today's `APP_TZ` offset for the whole range. Exports hold at most 10,000 rows and no `add total` values. `add print` sums the first money field of the child rows (no quantity × price, no taxes); the issuer's details are constants in the generated file.
- `add booking`: one resource per booking (no resource groups; "anyone free" takes the first free one in id order, not the least busy), one length per service for every resource, no buffers between visits, no online payment; the public page shows no prices. Seats: overlapping bookings are summed as if they all overlapped each other. Multi-day bookings have no capacity and no services. Staff may book over working hours and days off in time mode (only overlaps are refused). A visitor moves a booking to another time of the same resource and service, not to another resource.
- Organizations: `add tenants` refuses an app that already has entities or frozen packs (their tables have no `orgId`); start a new app with `--tenants` and run the same generator commands. `add booking` is refused in an app with organizations (its tables have no `orgId` and its public page names no organization); `add total`, `add form` (links picked from the form's organization) and paged lists work there. One account per e-mail, so a person belongs to one organization. No organization switcher, no deleting an organization, no per-organization settings or billing. Sign-up is open to anyone (rate-limited); an app that should not allow it closes `/api/auth/signup` by hand.
- `add role`: rights are per table and per action (read or write), not per field or per status move; a role's rows are its own, all, or those assigned through one `ref:users` field per table. Hand-written routers need `allow('<table>')` by hand.
- `add accounts`: refused in an app with organizations. An account sees rows linked directly to its record (not rows two links away, such as the lines of an order) and adds rows to those tables only; it never edits or deletes. One kind of account per person and e-mail; no password reset by e-mail (staff send a new invite link). Rows an account adds are not in the activity log.
- The generators read what earlier generators wrote from `crmrails.json`; tables edited by hand afterwards are not re-read (labels and links come from the record there).

- Files: `saveUpload` limits the size of each file, not the total per app or per user. Files are not scanned for malware. A file field is filled on the record page after the row exists (not in the "New record" form, not by `add form` or `crmrails import`); not on `--ledger` entities.
- Reminders and jobs: e-mail only (no SMS or Telegram); one recipient per reminder; reminders on entities made by `add entity` and on `add booking` tables (`--to clientEmail`). A job that was off for several periods runs once, for the latest; a run that throws is recorded, not retried. One scheduler per app process, ticking every minute.
- Frozen helpdesk: SLA counts calendar minutes (no business hours). E-mail in reads Postmark's JSON and a generic JSON format; other providers need a mapping. No auto-close job and no e-mail threading by `In-Reply-To` (only `[#id]` in the subject).
- Mail: no bounce handling; a failed message is retried at most 5 times.
- Frozen shop: one currency per app; no tax, shipping cost or discounts; refunds are made in the provider's dashboard and only recorded here. Stripe and YooKassa are tested with webhook payloads built in the tests and a stubbed `fetch`, not against live accounts. The storefront has no search or categories.

## Roadmap

What judges named as missing, with priorities: [`BACKLOG.md`](BACKLOG.md).

- **Publish the measurements' scripts** so anyone can rerun the judges and the Haiku benchmark; add a "30th day" benchmark: ten changes in a row on the same app, counting breakages, leaks and lost data.
- Generators: many-to-many links, unique pairs (a student once per lesson), bulk entry (attendance for a group), bounds per row (seats, capacity), a public "status by number and code" page, `site` (public pages beyond forms).
- Release 0.3 on npm.
- Claude Code plugin and MCP server.

## License

MIT
