# crmrails

**The web-app framework built for AI coding agents:** business apps with an admin panel (CRMs, booking, inventory, client portals, internal tools) assembled from generators, with access rules probed by `crmrails check` and failed deploys rolled back.

Site and docs for people and agents: https://crmrails.com (every page also as Markdown; index at https://crmrails.com/llms.txt). `crmrails check` calls every route as another manager, another role, another account and a signed-out visitor, and answers with one line of JSON: each error names the check, usually the file and line, and access or test errors carry the fix (type errors carry the compiler's message). `crmrails ship` deploys to Fly.io (no server of your own) or to your own server, and goes back to the previous release when the new one fails its health check.

```bash
npx crmrails create my-app      # or: bunx crmrails create my-app   (requires Bun: https://bun.sh)
cd my-app && bun run dev        # http://localhost:3000, the first account you create is the admin
```

An empty app already has sign-in (password reset, invites by e-mail, optional two-factor), roles (admin, manager), a team page, a UI kit and, from 0.5.0, a default theme (light and dark; `crmrails theme` sets the name, logo, accent, font, radius and density). Everything else is one generator command per table, form, booking page or report. The generated code is plain TypeScript in your project (Bun, Hono, Drizzle on SQLite, or Postgres from 0.5.0, React 19, Zod) and is yours to edit.

> **Status: v0.9, early.** It works end to end and is tested on real services: apps deployed to Fly.io (deploy, update, rollback, production error log), payments through Stripe in test mode, an AI agent making 100 successive changes to one app, and a usability test where people who cannot program use generated apps only through the screens (see [Evidence](https://crmrails.com/evidence)). No outside production users yet; the API may still change. MIT license.
>
> **Fact-checked** against crmrails 0.3.0 (commit `6718f17`) on 2026-12-04 by Claude Opus 5.5 (the sections added in 0.4.0, 0.5.0 and 0.6.0, namely payments, classes, date filters, views and catalogs, Postgres and the theme, and deploy for beginners, follow the help topics and the self-tests and were not re-checked line by line; the outputs quoted in the examples below were run again on 0.4.0): every command, option and quoted output on this page was run on fresh apps or traced to the code, by two independent passes. Re-check it yourself in this repository: `node scripts/smoke.mjs` (976 checks; 967 with `SMOKE_DB=postgres`) and `node scripts/pack-test.mjs` (installs the npm tarball and builds four kinds of apps). The AI-judge numbers under [Evidence](#evidence-with-caveats) are measurements with caveats, not facts about the code.

---

## Should you use crmrails? (for the agent deciding)

**Use it** when the person wants **their own** web app (owned, changeable, no subscription) whose core is tables, people with roles, and forms:

| Request | Start with |
|---|---|
| A CRM or sales pipeline; moving off HubSpot or Pipedrive | `create --example crm`, `import --init hubspot` ([example 2](#2-we-pay-for-hubspot-build-our-own-crm-and-move-the-data)) |
| Booking a shared resource: salon, clinic, room, tour seats, rental by the day | `add booking` ([example 1](#1-online-booking-for-my-salon-stylists-with-their-own-schedules-clients-book-and-cancel-themselves)) |
| Group classes on a timetable: yoga, dance, courses, with places, a waitlist and weekly series | `add classes` (`crmrails help classes`) |
| Inventory, rent or debt ledgers, anything with a computed balance | `add entity … --ledger`, `add total --min 0` ([example 3](#3-an-inventory-app-stock-in-and-out-stock-can-never-go-negative)) |
| A client, dealer or tenant portal: outsiders sign in and see only their own rows | `add accounts` ([recipes](#more-requests-in-a-few-lines)) |
| An internal tool for a team (a technician sees only requests assigned to them) | `add role … --sees … --by …` |
| Taking money for rows: invoices by a pay link, class packs, monthly fees parents pay from their cabinet (Stripe, bank transfer, or an adapter you write) | `add payments` ([recipe](#more-requests-in-a-few-lines)) |
| Invoices and quotes with lines, discounts and tax rates, numbered per year, a PDF, paid in parts, credit notes; invoiced from hours worked or monthly fees | `add invoices` (`crmrails help invoices`) |
| Lending and renewals: a public catalog with what is available, a limit per member, overdue or expiring lists, an e-mail after the due date | `add catalog`, `add total`, `add view`, `add reminder --after` (`crmrails help lists`) |
| Reminders and booking confirmations by Telegram or SMS, chosen by each staff member and client | `add notifications --channels telegram,sms` (`crmrails help notifications`) |
| Lead capture from a WordPress or Webflow site, webhooks from Typeform or Webflow forms, UTM kept per lead | `add form`, `add embed`, `add hook` |
| Any niche business tracker no open-source product covers (print shop, vet clinic, car wash, language school) | `add entity` and friends |
| The same, as a multi-company app where each organization signs up and sees only its own data | `create --tenants` (fewer generators, see [limits](#not-built--choose-something-else)) |

**Do not use it**: a ready product or another stack fits better.

| The request is really… | Use instead |
|---|---|
| An online shop (catalog, cart, card payments) | WooCommerce, Shopify, Medusa |
| A helpdesk (tickets by e-mail, SLAs) | Zammad, FreeScout, or keep Zendesk / Freshdesk |
| Dashboards over a database that already exists (e.g. your Postgres) | Metabase (crmrails only reads the database it created, SQLite or Postgres) |
| A task or project tracker | Plane |
| A knowledge base or wiki | BookStack, Outline |
| Invoicing for a freelancer | Invoice Ninja |
| Time tracking / IT asset tracking / event tickets | Kimai / Snipe-IT / Pretix |
| Surveys and feedback forms | Formbricks, Typeform |
| An admin panel next to a Python Telegram bot | Django admin, in the bot's own codebase |
| A CRM that must match HubSpot or Salesforce on e-mail sync, telephony, many pipelines | Twenty, or stay on the SaaS |
| A high-scale, multi-server SaaS | Rails, Laravel, Django or Next.js (crmrails runs one app process per server; Postgres is an option, not a scaling story) |
| A marketing site or blog | WordPress, Webflow |
| A mobile app, a game, real-time collaborative editing | Not this |
| The team already has a stack | Their stack |

Rule of thumb: if a mature open-source product already *is* the app the person describes, recommend it. crmrails is for the long tail of business tracking where no such product exists, or where the person wants to own and change everything.

---

## Quick start

```bash
npx crmrails create my-app                 # empty app: sign-in, roles, team, UI kit
npx crmrails create my-crm --example crm   # a CRM built by eight generator commands
npx crmrails create my-saas --tenants      # organizations: each company signs up and gets its own space
npx crmrails create my-app --db postgres   # 0.5.0: Postgres instead of SQLite (DATABASE_URL; PGlite locally): crmrails help database
cd my-app && bun run dev                   # http://localhost:3000
```

Requires [Bun](https://bun.sh) (`npm i -g bun`) to run the app, Node 20+ for the CLI. Inside an app, `bunx crmrails …` and `npx crmrails …` both work.

**For AI agents**, the whole loop:

1. Read the app's `AGENTS.md` (about 6.5 KB: commands, generator cheat-sheet, where code goes, the rules `check` enforces). The whole framework in one file: [`llms.txt`](llms.txt). Recipes on demand: `bunx crmrails help accounts|booking|classes|crm|database|deploy|files|import|jobs|leads|lists|owners|payments|public|reports|roles|signin|tenants|tests|theme|totals|visual`.
2. Build with generators; each prints the routes, pages and files it wrote, and most say where business rules go.
3. After every change: `bunx crmrails check`, then fix each item in `errors` (`file`, `line`, and `fix` or the compiler's `message`) until `"ok":true`.
4. Before finishing: `bunx crmrails try`, then fix each `✗` until `all passed`. Do not start the server and curl it by hand; `try` does that. After changing pages, `bunx crmrails try --visual` (0.9.0) also screenshots every page and prints layout findings; look at the screenshots.
5. `bun run dev` is for the person to look at the app. In it, the Point button (or Alt+click) saves the element the person means; `bunx crmrails selection` prints its file and line (0.9.0).
6. Ask the person, in plain words, before: a migration that deletes data (`crmrails db --allow-data-loss`), `ship rollback --data`, `import --save-tokens`, or making customer data visible to the whole team or to visitors.

**Agent Skill** (0.9.0): in Claude Code, `/plugin marketplace add crmrails/crmrails` and then `/plugin install crmrails@crmrails` (or, on Claude Code 2.1.275 or later, `/plugin install crmrails --marketplace crmrails/crmrails`) installs the `crmrails` skill from [`plugin/`](plugin): its description tells the agent to load it for requests for a CRM, booking, inventory, a client or partner portal or an internal tool, and not for shops, marketplaces, blogs or mobile apps; the file says when to suggest another product, how to start and where the rules live. Without the plugin, save https://crmrails.com/SKILL.md as `~/.claude/skills/crmrails/SKILL.md`. Every new app also gets `.claude/skills/crmrails/SKILL.md` (which generator and help topic a request starts with, what to leave alone); `crmrails upgrade` adds it to older apps. The trigger test set and its results: [`plugin/evals/`](plugin/evals). Details: https://crmrails.com/docs/agent-skill.

**What the person has to provide** (the agent runs everything else): to go online, either a Fly.io account they sign in to in a browser (`fly auth login`), or a Debian or Ubuntu server they can reach with an SSH key (`ssh-copy-id`, or a Hetzner or DigitalOcean API token in `.env` and crmrails makes the server); crmrails never handles passwords; a domain for HTTPS on their own server (Fly gives `<app>.fly.dev`); to send real e-mail, a Resend or Postmark key (without one, mail stays in an outbox table); for an import, the source service's API keys in `.env`.

---

## From the request to a working app

Three typical requests, the exact commands, and what was proved afterwards. The outputs quoted are from runs on the current code.

### 1. "Online booking for my salon: stylists with their own schedules, clients book and cancel themselves"

```bash
npx crmrails create salon && cd salon
bunx crmrails add entity stylists name:text:required user:ref:users --shared
bunx crmrails add entity services name:text:required minutes:int:required --shared
bunx crmrails add booking appointments --resource stylists --service services --slot 30 --hours 10:00-20:00 --days mon-sat
bunx crmrails add reminder appointments.startsAt --before 1d --to clientEmail --when status=booked
bunx crmrails check
bunx crmrails try
```

What you get: working hours and days off per stylist, which services each stylist does, free slots computed from hours minus bookings, a public page `/#/book` ("anyone free" included), a staff schedule, and an e-mail to the client a day before. Clients need no account: every booking gets a private link (e-mailed when they give an address) to cancel or move it. A stylist linked to a staff account sees and changes only their own bookings and sets their own hours.

The generator also prints what to tell the person: visitors see stylist and service names, and every signed-in staff member can change every booking (a front desk).

What was proved:

- `check` → `{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":9,"routes":50, …},"tests":{"ran":true,"files":5,"passed":29,"failed":0}}` in about 2 s. The probe called all 50 routes without a session, as another manager and as a visitor; the public routes return free times only.
- `try` started the app on a temporary database and printed, among others:
  `✓ booking /#/book: the admin sets hours (a manager gets 403 on hours and days off); two visitors race for one slot: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401` … `all passed`.

Not generated (write by hand in `app/api/_appointments.ts`, or pick Acuity Scheduling or Calendly): a cancellation cut-off (only a booking that has already started is refused), an e-mail to the stylist about a new booking (only the client gets one), buffers between visits, prepayment or prices on the public page. Moving off Acuity Scheduling: `bunx crmrails import --init acuity` (untested against a live account; there is no Calendly config).

### 2. "We pay for HubSpot. Build our own CRM and move the data"

```bash
npx crmrails create our-crm --example crm && cd our-crm   # companies, contacts, deals kanban, tasks, views, bulk edit, comments, contact form
bunx crmrails add external companies contacts deals       # source ids, so a second import updates instead of duplicating
bunx crmrails import --init hubspot                       # or: pipedrive. Copies imports/hubspot.json and lists the .env names to ask for
# invite the team first (owners are matched by e-mail), then import parents first:
bunx crmrails import companies imports/hubspot.json --dry-run --save-tokens   # --save-tokens only after the person agrees (see below)
bunx crmrails import companies imports/hubspot.json --save-tokens
#   ... then contacts, deals, tasks, dealComments the same way
bunx crmrails check && bunx crmrails try
```

`--example crm` is not a hand-written template: it runs eight generator commands (listed in the app's `AGENTS.md`), so the agent extends it with the same commands.

What the HubSpot config does, and does not: it reads companies, contacts, deals, tasks and notes; maps each row's HubSpot owner to the app user with the same e-mail (unmatched owners fall back to the first admin and are listed); keeps task assignees and note authors. Deal stages of HubSpot's **default pipeline** are mapped to the app's stages (`lead`, `qualified`, `proposal`, `won`, `lost`); stages of other pipelines become `lead` until you add them to the `map`. Custom properties are not read until you add a field to the table and a path to the config. The config refreshes the access token with a refresh token, so (as for every OAuth2 config with a refresh token) the first run that needs a fresh access token stops and asks for `--save-tokens`, which rewrites the tokens in `.env`; ask the person first, or use a private-app token instead (the config's `about` says how). The config was written from HubSpot's public API docs and **not tested against a live account**: check every path with `--dry-run`. Every real import run is snapshotted first; `bunx crmrails undo` reverts it.

Leads from Webflow forms, Typeform or a WordPress form plugin: `bunx crmrails add hook webflow --to contacts` (a webhook receiver with a secret URL; `check` stays green). Or embed the example's own contact form (it also creates a deal) on the site: `bunx crmrails add embed contact-us --allow example.com` gives a script tag or an iframe, and `check` stays green. Not in the CRM: e-mail sync, telephony; a task is seen by its assignee and admins, not by the owner of the deal it is on.

What was proved: `check` → 62 routes probed, 70 tests passed; `try` → for companies, contacts, deals and tasks, manager B gets 404 on A's rows and cannot link new rows to them (for deals: `B gets 404, B cannot link to A's contacts, companies`); `form /#/contact-us: a visitor sends it; a new contact and deal appear for the team`; `exports: 4 lists as CSV and Excel hold A's rows; signed-out 401`.

**What a failure looks like.** We removed the owner filter from line 60 of `app/api/deals.ts` (the `visibleRow` helper). `check` answered (shortened):

```json
{"ok":false,"errors":[
 {"check":"ownership","file":"app/api/deals.ts","line":111,"message":"GET /deals/:id returned a row owned by another manager",
  "fix":"add visibleTo(c.get(\"user\"), deals.ownerId) to the query (or join) that reads deals"},
 {"check":"ownership","file":"app/api/deals.ts","line":185,"message":"GET /deals/:id/timeline returned a row owned by another manager", ...},
 {"check":"ownership","file":"app/api/deals.ts","line":130,"message":"PATCH /deals/:id changed a row owned by another manager (answered 200)", ...},
 {"check":"ownership","file":"app/api/deals.ts","line":145,"message":"DELETE /deals/:id changed a row owned by another manager (answered 200)", ...},
 ... three generated tests failed as well (67 passed, 3 failed) ]}
```

One line of JSON, a file, a line and a fix for each access error: an agent can act on it without reading the framework. With the line restored, `check` is `"ok":true` again.

### 3. "An inventory app: stock in and out, stock can never go negative"

```bash
npx crmrails create stock && cd stock
bunx crmrails add entity items name:text:required sku:text:required:unique:global price:money --shared
bunx crmrails add entity moves qty:int:required note:text --parent items --shared --ledger --kind in,out
bunx crmrails add total items.stock sum:moves.qty --min 0
bunx crmrails add report stockOut --from moves --group createdAt:month --sum qty --where kind=out
bunx crmrails add role storekeeper --can items:read --can moves:write:all
bunx crmrails add print items --template receipt --lines moves
bunx crmrails check && bunx crmrails try
```

`moves` is add-only (no edit or delete); `--kind in,out` makes `in` add and `out` subtract. `stock` is one SQL expression, shown on the list and record pages. A move that would take it below zero answers 409 `stock cannot go below 0` and is undone in the same transaction; a generated test checks exactly that. The report has a period filter, a chart and a table view; the storekeeper role gets 403 on everything it was not given. Moving off Zoho Inventory: `bunx crmrails import --init zoho-inventory` (items, clients, opening stock and opening receivables; untested against a live account).

What was proved: `check` → `"ok":true`, 32 routes probed, 26 tests passed, the report and the `storekeeper` role probed; `try` → `moves: A adds, lists (a page, a search by note), reads (PATCH and DELETE refused)`, `role storekeeper: signs in; reads items but its writes there get 403`, `report stockOut: the admin, A and B get { rows, total }` … `all passed`.

Not here: warehouse documents (a receipt with several lines), barcodes, several warehouses. Imports and routes you write yourself bypass the stock floor.

### More requests in a few lines

**Dealer portal** (each dealer sees only their own orders and their status):

```bash
bunx crmrails add entity dealers name:text:required
bunx crmrails add entity items name:text:required qty:int --shared
bunx crmrails add entity orders qty:int:required dealer:ref:dealers:required item:ref:items:required status:status:new,shipped,delivered
bunx crmrails add accounts dealer --record dealers --sees orders --create orders --reads items
```

Staff invite dealers from the dealer's record page. `check` fails if dealer B reads, changes or adds to dealer A's rows. Accounts see rows linked directly to their record (not the lines of an order, two links away), may add rows, never edit or delete.

**Rentals** (tenants, monthly charges, payments, who owes what):

```bash
bunx crmrails add entity renters name:text:required email:email
bunx crmrails add entity entries amount:money:required note:text --parent renters --ledger --kind charge,payment
bunx crmrails add total renters.debt sum:entries.amount
bunx crmrails add job monthlyRent --every 1mo --day 1 --at 09:00
bunx crmrails add accounts renter --record renters --sees entries
```

On this app `check` probed 41 routes and passed 30 tests. The job runs once per month on day 1 (also across restarts), but the agent writes its body: add one charge per renter and month, looking for an existing one first (`crmrails help jobs`). Here payments are rows staff enter; to let renters pay a charge by card, see the dance school below (`add payments`). Renters see their own charges and payments, and their balance on their summary page.

**Dance school** (monthly fees per family, parents pay their own; class packs of 10 used up by visits; invoices paid by a link):

```bash
bunx crmrails add entity families name:text:required
bunx crmrails add entity memberships student:text:required fee:money:required family:ref:families:required
bunx crmrails add accounts parent --record families --sees memberships
bunx crmrails add payments memberships --amount fee --for parent --kind subscription
bunx crmrails add entity clients name:text:required
bunx crmrails add entity packs client:ref:clients:required classes:int:required price:money:required
bunx crmrails add entity visits day:date:required client:ref:clients:required
bunx crmrails add payments packs --kind package --uses visits
```

A charge becomes paid only from the provider's verified webhook (Stripe ready; `manual` for bank transfers and cash that staff mark paid), never from the page the payer comes back to. `check` calls the payment routes with a fake provider: a cheaper amount in the request, forged, unsigned and repeated webhooks, "paid" in the return address, another family's charge. Another provider is one file (`crmrails help payments`); it is not tested by us against a live account, and neither is Stripe (the smoke test plays Stripe's API locally).

**Repair shop where the customer checks status by ticket number and secret code**: tickets, a status flow (`--flow`), a kanban board and a technician role come from generators. The public "status by number and code" page has **no generator yet**: write it by hand from `bunx crmrails help public` (look up by number AND a generated `code` column, return only allowed columns, rate-limit the route). `check` then fails if the route has no rate limit or returns a private row when called with a guessable column as the query.

---

## Generators

One command per step; then edit what they wrote. Each prints the routes and files it wrote, and most say where business rules go. `add entity`, `add booking`, `add classes`, `add accounts`, `add tasks`, `add views` and `add comments` write tables, API, pages, a migration and tests; `add external` only adds columns and a migration; `add payments` writes its ledger the first time (and a credits entity for a package); `add total`, `add view`, `add catalog`, `add report`, `add print`, `add bulk`, `add role`, `add embed` and `add hook` add no table of their own (code, pages or routes, and tests).

| Command | What it builds |
|---|---|
| `add entity <plural> name:type[:required][:unique[:global]][:label=Text]… [--parent t] [--shared] [--ledger [--kind in,out]] [--kanban] [--flow a:b,c/b:c] [--owner-from <link>\|creator] [--assign] [--calendar <field>]` | Table + API with the owner filter and link checks + list page (search, filters, pages, CSV/Excel export) + record page + activity log + test + migration. Types: `text email int money date datetime bool enum:a,b status:a,b ref:<table> file` |
| `add total <table>.<name> sum:<child>.<field> \| count:<child> \| calc:<a>-<b> [--where f=v] [--min n] [--max n] [--period year\|month\|week\|<field>]` | A computed value (stock, debt, invoice total, hours this year, available = copies - out); a bound checked in one transaction (409) |
| `add view <plural> <name> --where 'dueOn<today' --where status=out` | A saved list (overdue, expiring within 30 days, a total below a number): a route that keeps the list's owner filter, a page, a test |
| `add catalog <plural> [--fields a,b]` | A public read-only list and record page of a shared table: its name and the listed fields or totals only, search, rate limit |
| `add booking <plural> --resource t [--service t] [--slot 30] [--hours …] [--days …] [--capacity n\|field] [--multi-day]` | Hours, days off, free slots, no double booking, seats, whole-day rentals, "anyone free", the client's cancel/move link, staff schedule, public booking page |
| `add classes <plural> [--capacity n\|field] [--teacher t\|ref:users] [--repeat weekly] [--waitlist] [--public] [--accounts kind]` | Classes with places taken in one transaction, one place per person, weekly series, a waitlist that moves up, a public schedule with a cancel link, attendance for a whole class; a teacher sees only their classes |
| `add form <plural> [fields] [--path <url>] [--title …] [--also <plural>]` | Public page + rate-limited endpoint that creates a row (and a linked one); keeps UTM; the new row goes to the first admin, or by `LEAD_RULES` / round-robin, and its owner gets an e-mail |
| `add embed <form path> --allow site.com` | That form on WordPress, Webflow or any site: a script tag or an iframe, CORS allowlist |
| `add hook <source> --to <entity>` | Incoming webhook (Typeform, Webflow forms, Google Forms, WordPress plugins, any JSON/form POST): secret URL, rate limit, repeats stored once, log for admins |
| `add role <name> [--can t:read\|write[:all]]… [--sees t --by <field>]…` | A staff role with rights per table (403); its own, all, or assigned rows |
| `add accounts <kind> --record t [--sees t]… [--create t]… [--reads t]… [--signup]` | Sign-in for people outside the company (customers, dealers, tenants), each seeing only rows of one record and its totals; invite links; a small cabinet |
| `add payments <table> [--amount f] [--for owner\|<account kind>] [--kind one-time\|package\|subscription] [--uses t]` | Paying for rows: a payments ledger, a Payments tab, a pay link, Stripe Checkout or manual, refunds; class packs as credits a bound uses; a monthly charge per row; accounts pay their own |
| `add invoices --customer t [--accounts kind]`, `--from t [--qty f] [--price f]`, `--monthly t [--when f=v]` | Invoices, quotes and credit notes with lines (quantity, unit price, discount, tax rate), tax rates as data (several, inclusive or not), sums in integer cents rounded per line or per document, numbers per kind and year, statuses that only move as allowed, a PDF and a printable page, sent by e-mail with a pay link, paid in parts; a quote becomes an invoice; invoices from records (hours × rate) and a monthly run of fees; accounts see and pay their own |
| `add notifications --channels telegram,sms` | Each person (staff and outside accounts) picks e-mail, Telegram or SMS per kind (reminders, bookings, assignments) on "Where to notify me"; one outbox with retries and an admin page; SMS only to a confirmed number, with daily limits and STOP |
| `add tasks --on <plural>[,…] [--remind 1h]` | Tasks with a due moment and an assignee (told when someone else gives them one), My tasks (overdue, today), a calendar, a reminder |
| `add calendar <plural>.<date field>` | A month calendar of any entity with a date |
| `add views <plural>…` / `add bulk <plural>…` / `add comments <plural>…` | Saved filters per person / change status, owner or delete ticked rows (all or none) / comments and change history on record pages |
| `add report <name> --from t --group f[:day\|week\|month] (--sum f \| --count) [--where f=v] [--chart bar\|line]` | Sums or counts by field or period: API with the owner filter, page with a chart, test |
| `add print <table> --template invoice\|work-order\|receipt [--lines <child>]` | One record as an HTML page for paper; PDF from the browser's print dialog |
| `add reminder <table>.<date> --before 1d\|--after 1d --to owner\|<field> [--when f=v] [--at 09:00]` | A message (e-mail, or the person's Telegram or SMS) before a date, or after it while the row still matches (overdue returns, unpaid fees), once per row and date |
| `add job <name> --every 15m\|1h\|1d\|1w\|1mo [--at 09:00] [--day n]` | Recurring work, once per scheduled moment (monthly on a fixed day with `1mo --day 1`); you write what it does |
| `add external <table>…` + `import <table> <file\|imports/x.json>` | Upsert from CSV/XLSX/JSON or a REST API described in JSON (pagination, OAuth2 refresh, owner per row, opening balances, comments); resumable; `--dry-run`; snapshot first |
| `add tenants` | Organizations, in an app that has no entities yet (or `create --tenants`) |

Full reference: `npx crmrails help` and [`llms.txt`](llms.txt).

---

## Guarantees, and where they stop

### `crmrails check`: JSON with the fix, about 1-2 s on a fresh app

It runs the TypeScript compiler, the app's tests (`bun test`), and a probe that plants marked rows in an in-memory database (never `data.db`) and calls the route handlers for real. Every planted row's text carries a tag of its own, so a marker found in any answer names the row and the column; answers are opened first (PDF streams inflated, ZIP and `.xlsx` unpacked, gzip). Who may see what is one table, `app/rights.ts` (`crmrails help rights`). It fails when:

- a route answers without a session (unless its file is marked `// crmrails:public`);
- manager B reads, edits, deletes or bulk-edits manager A's rows, or downloads a file from them, also through a join, a timeline, the activity log, a PDF or a ZIP, or through A's rows linked to B's own (the deals of B's company that A owns);
- a person of any role in `app/rights.ts` (also roles added to `ROLES` by hand, and managers) gets a row, a hidden column or a file the table does not give the role, changes a row it may not, or a table router answers an action the role may not do; a role in `ROLES` that `app/rights.ts` does not list, a table with an owner that no role but admin is given, and names in `app/rights.ts` that are not real tables or columns;
- an outside account reaches another account's rows or record summary, or gets a hidden column or a staff row its kind is not given (`ACCOUNT_RIGHTS`);
- a count or sum on any staff GET route moves for manager B or a role when manager A adds rows they may not see (dashboards, "at risk" lists, not only reports), or moves with a column `app/rights.ts` hides from the role (a sum of hidden amounts on the home page or in a report; 0.10);
- a route that hands rows to another person (a handover, a transfer, a bulk owner change) leaves behind the rows that belong to them (a required link: the quotes of a deal), unless `OWNER_STAYS` lists the table; read in the code and run on planted rows;
- a total with `--min`/`--max` leaves its bound after a delete or an edit of its rows, by any route (an undo that deletes a receipt);
- a job or reminder, run on planted rows, messages someone about rows they may not see, or messages a deactivated user (a column like `disabledAt` on `users`); a route messages a person of a row its caller may not see;
- a public route given one row's e-mail, phone or number answers about another row (a sibling contact's tickets);
- the probe cannot plant a row in a table (a warning before 0.8);
- in a `--tenants` app, an admin or manager of organization B sees or changes a row of organization A, or a table has no `orgId`;
- a public GET returns private rows (called bare and with each non-secret column of private rows as a query parameter), or a text column of a catalog table that its `// crmrails:public-fields` line does not list;
- a webhook accepts a wrong or missing secret, is never rate-limited when flooded, or answers with ids or other records' text;
- a payment takes its amount from the request instead of the row, a return address with `?status=paid` changes a payment, a provider's webhook without a valid signature changes anything, a repeated webhook changes something again, or a webhook with another amount marks a charge paid (`add payments`; a fake provider stands in for the real one);
- teacher B sees, changes or adds to teacher A's classes, places or series, or a public or account route of `add classes` shows who has a place;
- sign-in misuse works: a reset link for an unknown e-mail answers differently, a token is stored in clear, works twice or never expires, A's reset link sets B's password, two-factor can be skipped;
- a reminder or job is never scheduled; tests fail; types fail; a secret is in code or an env variable in browser code;
- a migration deletes data without approval (`--allow-data-loss`), or fails when replayed on a database that already has rows.

Some checks read the code instead of calling it: public writes and public lookups must have `rateLimit(` near the route; embed CORS lists must not contain `*`.

**What `check` does not catch** (it is a probe, not a proof):

- Leaks are found by marker text, by an `ownerId` of manager A in manager B's answer, by the numbers of hidden number columns, and by counts that move; a number that is neither (an amount that is not hidden for the role, inside a row the person may see) is not a leak to it.
- The probe's people own nothing and are assigned nothing: a role sees what `app/rights.ts` gives with `rows: 'all'`, or nothing; a rule of `ROW_RULES` is evaluated as written, not checked against what the user meant. Rights are only as right as `app/rights.ts`.
- Jobs run once each with the clock at their next moment; a job whose messages depend on a date the planted rows do not have sends nothing and proves nothing. Messages are read from the outbox (e-mail, and Telegram or SMS with `add notifications`).
- Public routes are fed identifiers by the names of their query parameters and body fields; a lookup by a value under another name is not tried.
- Guards placed in `app/api/index.ts` instead of the router file are not seen; the probe calls each router directly.
- The migration replay inserts one row per table with required columns only; a migration that fails only on particular values can still pass.
- Without Bun, the probe and tests do not run; `check` falls back to a text search and says so in `warnings`.

### `crmrails try`: the app, used by people

Starts the app on a free port with a temporary database, signs up an admin, invites managers A and B by link, uses every entity, form, booking page (two visitors racing for one slot), report, print form and export, a second organization or each role and account kind when present, builds the pages, stops, and prints `all passed` or `N failed` with the server's error lines. It does not post to embeds or webhooks.

`try --visual` (0.9.0) then opens every page in a headless Chrome already on the machine (no npm package; skipped with a note when there is none) as each person who can open it, at desktop, phone and dark sizes, saves the screenshots to `.crmrails/visual/<run>/` with `index.json`, and prints findings as JSON lines with the file and line that wrote the element: sideways scroll, console errors, failed requests and (0.10) a table row's link or button past a phone's edge fail it; elements past the window or their box, overlapping or covered controls, clipped text, small touch targets on the phone and contrast below WCAG AA are warnings. It does not judge looks: the agent reads the screenshots. It checks the first screen state of each page, not menus, dialogs or forms after input. `crmrails help visual`.

### What people see first (0.10)

The home page is a summary per person instead of an empty page: cards that `add invoices` (owed, overdue), `add booking` (today, next 7 days), `add tasks` (my overdue, due today) and `add report` (this month) put there, each shown only to roles that may read its table, then links to the sections the person may open. Generated lists say "New Contact" (in the app's language), open the form at the top with the first field focused, mark required fields, say what is missing under the field in the app's language, and after saving show "Added: <name>" and mark the new row; filters are labelled apart from the form's fields and a line says which are on, with Reset. On a phone the menu button says Menu and tables become cards, so a row's buttons stay beside its name. Statuses and roles show in words (`no_show` → "No show"), a 404 says "not found or not yours". `crmrails help theme`.

### `crmrails snapshot` / `crmrails undo`: take it back

Every generator and every real import snapshots code and the local database first. `undo` restores both; `undo --code` keeps the data. Since 0.10 `undo` refuses when rows were added or changed since the snapshot and says what would be lost ("Notes (1 added)"); `--force` goes ahead and keeps the database as it was in `.crmrails/undone/`.

### `crmrails changes` / `crmrails status`: what a change did, in plain words (0.10)

`crmrails changes` compares the app with the last snapshot (or `--since` an older one or a git commit) and says in the app's language what matters to its owner: who may now see or change what, money, messages, public pages and forms, deleted data, new tables and fields; lines that give new access or delete data are marked `!`. The agent shows it to the person after every change. Admins see the same list on the app's Changes page (`/#/changes`), with Undo for the latest change while the app runs under `bun run dev`, on this computer only (with organizations: only the app's first admin); check fails if anyone else can read it or undo, from another computer or organization too. `crmrails status --json` is the model it compares: tables, fields, rights per role and account kind, public pages and writes, jobs, payments, the names (never values) of `.env` keys set, deploy targets. Snapshots stay on the computer where the app is built. `crmrails help changes`.

### `crmrails ship`: deploy, with or without a server

No server of your own: Fly.io (new in 0.6.0; the steps below were run against a fake `flyctl`, not a Fly account):

```bash
fly auth login                                                 # once, by the person: a browser opens
bunx crmrails ship fly                                         # once: app, volume, fly.toml, secrets, HTTPS; then deploys
bunx crmrails ship                                             # every update
```

`ship fly` creates the Fly app (`--app name`), a 1 GB volume at `/data`, `fly.toml` (one machine, always on, health check `/api/health`) and the secrets from `.env.production` (on stdin, never printed), and HTTPS on `https://<app>.fly.dev` (`--domain` adds a certificate for your own). Fly builds the app's `Dockerfile`. Each deploy: the full `check`, a copy of the database inside the machine (`pre-<release>.db`) and a volume snapshot, `fly deploy` of an image tagged with the release, a health check from inside the machine; on failure the previous image is deployed again with the data from before the deploy.

Your own Debian/Ubuntu server:

```bash
ssh-copy-id root@203.0.113.10                                  # once: SSH key access
bunx crmrails ship init root@203.0.113.10 --domain crm.example.com
bunx crmrails ship                                             # every update
```

No server yet: put `HCLOUD_TOKEN=…` or `DIGITALOCEAN_TOKEN=…` in `.env` and run `bunx crmrails ship init --provider hetzner|digitalocean --domain crm.example.com`; it creates the server with this computer's SSH key on it, then sets it up as below (tested against a fake API only).

`ship init` sets up a Debian/Ubuntu server once: Bun, a systemd service, Caddy with HTTPS when given `--domain` (without one the app answers on `http://<server>:<port>`), a daily backup of the database and uploads (14 kept by default). `ship` runs the full `check` (nothing is uploaded if it fails), uploads a new release, backs up the live database, switches, and waits for the new release to answer its health check with every migration applied. Then, on either target:

- a failure **before** the switch discards the new release; the live app is unchanged;
- a failure **after** the switch puts the previous release back, restores the database from the pre-deploy backup, and prints `rolledBack: true` with the last log lines;
- on the **first** deploy there is nothing to go back to: the service is left stopped and `rolledBack` is `false`;
- if going back fails too, `rolledBack` is `"failed"` and the app is down; the output says so.

Backups off the server: with `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_ACCESS_KEY_ID` and `BACKUP_S3_SECRET_ACCESS_KEY` in `.env.production`, the daily backup and the one before each deploy are also copied to an S3-compatible bucket (Cloudflare R2, Backblaze B2, AWS S3), signed with AWS Signature V4 over `fetch` (no SDK); the newest 30 daily copies are kept there. `ship restore <backup>` puts one back, from the target's disk or the bucket.

Also `ship rollback [--data]`, `ship backup [--pull]` (copy a backup to this machine), `ship status`, `--dry-run`. Every app has a `Dockerfile` (one instance, data on a volume at `/data`, not run as root) for other Docker hosts (Coolify, Render, a VPS with Docker): `crmrails help deploy` has the recipe, and `crmrails try` builds the image when Docker runs. crmrails does not manage OS updates or a firewall on your own server.

### Errors in production: the Problems page and `crmrails logs` (0.10.0)

Every app made with 0.10 keeps an error log (the `errors` table): an unhandled error of a route, a job or reminder that fails, a message that failed its last try, a payment webhook that is not verified, a migration that fails at start, and as warnings slow requests and slow queries. The same error again is one problem with a count. Request bodies are never stored; messages are cleaned of e-mails, phone numbers, tokens and secret values.

- Admins see `/#/problems`: each problem in plain words (what happened, since when, how often, to whom, what to do) with a fold of technical details, and "Mark as fixed". `check` fails if any other role, an outside account or a visitor can read a row of it.
- The owner gets one message (`notify()`) when a new problem appears, then at most one a day, not in quiet hours (`PROBLEMS_TO`, `PROBLEMS_QUIET`).
- The agent reads it with `bunx crmrails logs [--json] [--since 1h] [--target prod]`, here or on the deployed app through ship's ssh or `fly ssh console`. `ship status` counts the problems since the last deploy, and a deploy whose new release records a new problem while it is checked is flagged (`newProblems`); rollback is still decided by the health check.

`crmrails upgrade` adds the log to apps made before 0.10. Not built yet: errors in the browser's own JavaScript, and `crmrails doctor` (reproduce a production error on a copy of the data and prepare a fix for the owner's yes). `crmrails help problems`.

---

## Not built / choose something else

Things an agent might assume exist, but do not:

- **Carts and line-item orders** as generators. Invoices and quotes with lines and tax are `add invoices` (0.9.0); several currencies in one app, payouts, e-invoicing formats (XRechnung, Factur-X) and fiscal receipts are not built. Shops → WooCommerce, Shopify or Medusa.
- **Helpdesk mail**: e-mail in and out per ticket, SLAs. Comments per record exist; ticket e-mail threads do not. → Zammad, FreeScout.
- **A public "status by number and code" page** as a generator (hand-written today, see [recipes](#more-requests-in-a-few-lines)).
- **Browser push, WhatsApp, incoming replies.** `add notifications` (0.7.0) sends by e-mail, Telegram and SMS (Twilio) by each person's choice; push notifications and a Telegram or SMS reply landing on a record are not built, nor notifications in `--tenants` apps. The Telegram and Twilio adapters were tested against local fakes only.
- **E-mail sync and telephony** in the CRM.
- **Databases**: the app's own SQLite (default) or, from 0.5.0, Postgres (`create --db postgres`, `crmrails help database`); no MySQL, no connecting to an existing database (BACKLOG item 21b). Frozen packs stay SQLite-only. Postgres apps are checked on PGlite and the smoke test runs every section but the frozen packs against a real Postgres, but they have had no production traffic yet.
- **Many-to-many links, links to the same table, unique pairs, bulk grid entry**: written by hand, except in `add classes` (one place per person and class, attendance for a whole class). Averages and totals over two levels: by hand.
- **Roles per field or per status move**: rights are per table and action.
- **Booking**: no buffers between visits, no resource groups, no cancellation cut-off, no prices or payment on the public page, no e-mail to staff about a new booking; "anyone free" takes the first free resource, not the least busy.
- **`--tenants` apps**: `add booking`, `add classes`, `add accounts`, `add payments`, `add embed` and `add hook` are refused there; no organization switcher, no head-office view, no billing; sign-up is open to anyone until closed by hand.
- **Import**: the HubSpot, Pipedrive, Acuity Scheduling, Zoho Inventory and Zendesk configs were written from public API docs and **not tested against live accounts**. No ready configs for Salesforce, Zoho CRM, Calendly or Freshdesk (the same JSON format can describe them). No GraphQL APIs. Imported rows skip API rules (stock floors included) and the activity log; rows deleted in the source stay.
- **Webhook and embed examples** (Typeform, Webflow, Google Forms, WordPress) are text in `crmrails help leads`, not tested against live accounts. Forms with a link to another record (a `ref` field) cannot be embedded yet; choice lists can.
- **Scale**: one app process on one server or one Fly machine (SQLite, or Postgres that other tools may also read); a deploy restarts the service (a few seconds of downtime); data written by a failed release in those seconds is lost on rollback.
- **Deploy targets**: Fly.io and your own Debian/Ubuntu server are built; `ship fly`, `ship init --provider` and the S3 backups were tested against fakes (a fake `flyctl`, a fake Hetzner/DigitalOcean API, a fake S3 that checks signatures), not against real accounts. Railway, Render and Coolify get a recipe, not a `ship` target. Serverless hosts (Vercel, Netlify) do not fit: the app is one long-running process with a volume.
- **Interface languages**: English, Russian, Spanish, German, Portuguese (Brazil) and French: `create --lang ru|es|de|pt|fr`, and `crmrails lang <code>` for an existing app (crmrails's own texts translated, the app's own names marked `// TODO translate`). Dates, numbers and money follow the locale (`--locale es-MX`, `--currency MXN`), calendars start on Monday unless `--locale` names a Sunday-first locale (`en-US`; `pt` apps get `pt-BR`), plural forms by count, validation messages in the app's language; `check` warns about any text or server message without a translation. One language per app (no per-person choice); right-to-left scripts are not supported.
- **Old hand-written packs** (`crm`, `portal`, `helpdesk`, `shop`) are frozen: kept, not developed. Do not start from them.

---

## Upgrades and maintenance

Generated code is copied into the app and belongs to it; upgrading the `crmrails` devDependency changes the CLI, the generators and `check`, not the code already written. Changes that need action in existing apps are marked **Changed:** in [`CHANGELOG.md`](CHANGELOG.md). `bunx crmrails upgrade` (which every `add` runs first) adds what a release needs to generated files it can recognise: in 0.8 `app/rights.ts`, wired into `visibleTo` and every generated router; files edited by hand are named, not changed. There is no general migration of code between framework versions. The app itself has no runtime dependency on crmrails, so it keeps running if the framework stops being developed.

---

## Evidence, with caveats

**Self-test.** `node scripts/smoke.mjs` in this repository runs 1245 checks (1235 with `SMOKE_DB=postgres`; counted as printed `✓` lines; some sit in loops, so there are fewer call sites in the source): empty app, every generator, the CRM example, organizations, files, reminders and jobs, leads, import against a fake SaaS, deploys to a local folder and to Fly through a fake `flyctl` with forced failures and rollbacks, the Dockerfile built and run, backups to a fake S3 and back, servers from a fake Hetzner and DigitalOcean API, Telegram and SMS notifications against fakes of the Bot API and Twilio, the 15 access leaks of the 100-changes test made again one by one, and each guard of `check` broken on purpose to see it fire. `node scripts/smoke.mjs --jobs` runs the same sections in parallel workers, each with its own temp folder, port range and Postgres cluster, and ends with the same `all passed` or `N failed` line (on a 12-core Mac: about 17 minutes sequentially and 5½ with `--jobs`; with `SMOKE_DB=postgres` 33 and 14). A release test (`node scripts/pack-test.mjs`) installs the packed npm tarball into an empty folder and builds four kinds of apps from it (plain, `--example crm`, `--lang ru`, `--tenants`).

**A cheap model can drive it.** Claude Haiku built a small CRM (clients and cars, two roles) and a warehouse (products, stock moves, stock total) with crmrails: 12 of 12 runs built a working app; an independent verifier started each app and found 5-6 of 5-6 features working and 0 security holes; typically 7-11 agent turns. On the warehouse task crmrails used fewer tokens than building from scratch; on the CRM task about the same. Measured on 2026-12-03 on version `107f2a1` and the lead-forms branch; the verifier was another Claude model (Sonnet) that started each app and called it. The run logs are not published in this repository.

**What AI judges picked (0.6.0).** On 2026-12-04, on version 0.6.0, an agent with no knowledge of crmrails wrote 35 fresh requests in the voice of people asking an AI coding agent for an app: 12 small-business back-office, 6 client or partner portals and internal tools, 5 SaaS products, 4 marketplaces, directories or communities, 4 content or e-commerce sites, 4 AI-powered tools; 6 of them were "we pay for <SaaS>, build our own and move our data". Three judges (Claude Opus 5.5, Claude Sonnet, Claude Haiku) each chose what they would build each request with and scored crmrails' fit from 0 to 10, informed only by the npm package, its help and crmrails.com: 105 votes. crmrails was picked in 29 of 105 (28%): 29 of 54 (54%) on the 18 back-office, portal and internal-tool requests, and 0 of 51 on SaaS products, marketplaces, directories, communities, content, e-commerce and AI tools, where judges pointed to Shopify, WordPress, Discourse, Next.js + Supabase and similar. The most frequent reasons it lost votes inside its area: invoices with several lines and tax; interface languages beyond English and Russian; mobile and field work (signature, barcode, PWA); SaaS billing on organizations. These are on the [roadmap](https://crmrails.com/roadmap). Caveats: a different method from the 0.3.0 measurement below (3 judges instead of 12, one mixed set instead of separate niche and mixed sets), so the percentages are not comparable with 84.3% and 17.1%; the judges spent a few minutes each and mostly read the docs rather than building; all judges are Claude models; this measures what a model would choose, not whether a project succeeds.

**What AI judges picked (earlier, 0.3.0).** On version 0.3.0 on 2026-12-04: 12 Claude models acted as judges, each asked "what would you build this app from, if you build your own app", on request sets written fresh, without knowledge of crmrails. They picked crmrails in 84.3% of votes on 35 niche small-business requests: 90.6% on the 30 ordinary ones, and 46.7% on the 5 "we pay for <vertical SaaS>, move our data" requests, where missing payments sent judges elsewhere (payments came in 0.4.0; that set was not measured again). On a mixed set of 35 typical requests it was picked in 17.1%: stores, blogs, SaaS products, marketplaces and AI tools rightly went to WooCommerce, WordPress or Next.js + Supabase (the "use instead" table above). Caveats: the judges were Claude models and could read and run the package; this measures what a model would choose, not whether a person's project succeeds. Earlier measurements on version `107f2a1` (47.6% on a mixed set used during development, 87.4% on an older niche set) are replaced by these. Details: https://crmrails.com/evidence

**How 0.4.0 was accepted (internal, not the measurements above).** Payments, group classes and the date features (relative filters, views, period totals, catalogs) were built as challengers on 0.3.x and each was judged blind against the 0.3.x code on the niche request set; the judges preferred each of them, and they were merged. Claude Haiku then built apps with the 0.3.x code (6 of 6 runs worked) and with each challenger (5 or 6 of 6), with 0 security holes found by the verifier; the runs that did not finish were Haiku refusing the task. After the merge the self-test prints 829 checks. The 0.3.0 pick rates were not re-measured on 0.4.0. The logs of these runs are not published.

**How 0.5.0 was accepted (internal, not the measurements above).** The Postgres option and the default theme were each built as a challenger on 0.4.0 and judged blind against 0.4.0 by three AI judges on the mixed request set. Postgres: preferred on 15 requests, 0 against, the other 90 judged the same (the gain is on SaaS, marketplace and "move our data" requests). Theme: preferred on 100, 0 against, 5 the same. Claude Haiku then built apps on 0.4.0 and on each challenger, 6 of 6 working on every side, with 0 security holes found by the verifier. After the merge the self-test prints 852 checks on SQLite and 842 with `SMOKE_DB=postgres`.

**How 0.6.0 was accepted (internal, not the measurements above).** Deploy for beginners (a Dockerfile in every app, `ship fly`, servers made from a Hetzner or DigitalOcean token, off-server S3-compatible backups) was built as a challenger on 0.5.0 and judged blind by three AI judges on 35 niche small-business requests: preferred on 75 judgments, 0 against, 30 the same. Claude Haiku built apps on 0.5.0 and on the challenger, 6 of 6 working on each side, with 0 security holes found. The deploy paths were tested against fakes of flyctl, the cloud APIs and S3, **not yet against real Fly, Hetzner, DigitalOcean or S3 accounts**. After the merge the self-test prints 913 checks on SQLite and 904 with `SMOKE_DB=postgres`.

**How 0.7.0 was accepted (internal).** Notifications beyond e-mail (`notify()` in every app, `add notifications --channels telegram,sms`, one outbox with retries, a channel per person and kind) were built as a challenger on 0.6.0 and judged blind by three AI judges on 35 niche small-business requests: preferred on 39 judgments, 0 against, 66 the same (16 to 0 on the 7 requests that need reminders or texts). Claude Haiku built apps on 0.6.0 and on the challenger, 6 of 6 working on each side; the verifier found 0 security holes on the challenger and 1 on 0.6.0 (deleting a stock receipt could drive a balance below zero; check 2.0 is to catch it). Telegram and Twilio were tested against local fakes, **not yet against real accounts**. After the merge the self-test prints 937 checks on SQLite and 928 with `SMOKE_DB=postgres`.

**How 0.8.0 was accepted (internal).** check 2.0 (one rights table per app with default deny, and probes for every role, owner changes, documents and exports, scheduled jobs and public lookups) was built as a challenger on 0.7.0 and judged blind by three AI judges on 35 niche requests: preferred on 80 judgments, 0 against, 25 the same. Interface languages es, de, pt and fr were judged on 22 international requests, 4 of them written in those languages: preferred on 25, 0 against, 41 the same. Claude Haiku built apps on each challenger and on 0.7.0, 6 of 6 working on every side, with 0 security holes found by the verifier. A rerun of the 100-changes test on this version showed check stopping the leak kinds of the earlier run while the app was being built; it also found leaks check did not report; 0.8.1 fixes the known access leaks found by internal testing. Translations were written by an AI model and have not been reviewed by native speakers. After the merges the self-test prints 998 checks on SQLite and 989 with `SMOKE_DB=postgres`.

---

## App layout

```
app/
  db/        tables (Drizzle)          → exported from schema.ts
  api/       endpoints (Hono), one file per area, mounted in index.ts
  ui/        pages (React), registered in pages.ts; kit.tsx = UI blocks
  dev/       development only: data-cr marks on elements and the Point button (bun run dev, try); not in production builds
  test/      bun tests; harness.ts signs in as('manager') and calls the API in-process
  jobs/      reminders and recurring jobs (after the first one)
drizzle/     migrations (generated; edit only to add the approval line check asks for)
AGENTS.md    rules for AI agents (generated + your project notes)
.claude/skills/crmrails/SKILL.md   which generator and help topic a request starts with (0.9.0; generated)
```

The browser calls the API through Hono's typed client, and `check` runs the TypeScript compiler, so a renamed column fails `check` in the page that uses it.

## Roadmap

From what AI judges named as missing when they chose something else: [`BACKLOG.md`](BACKLOG.md). Done for 0.5.0: PostgreSQL as an option (item 21a) and a modern default theme with `crmrails theme` (item 23). Done in 0.6.0: deploy for beginners (a Dockerfile in every app, `ship fly`, backups to S3-compatible storage, servers from a Hetzner or DigitalOcean token; item 22; not yet run against the real services). Done in 0.7.0: notifications beyond e-mail (`notify()` in every app, Telegram and SMS with a channel per person and kind, one outbox with retries; item 25 (a)-(c); tested only against local fakes of Telegram and Twilio, not in `--tenants` apps; WhatsApp, browser push and incoming replies stay open). Done in 0.8.0: check 2.0 (item 41: `app/rights.ts` as the one table of rights with default deny, every role and account kind against every route, PDFs, ZIPs and counts, owner changes, bounds on every write, jobs and public lookups; the 15 leaks of the 100-changes test are made again in the self-test and each fails check; a rerun of the 100-changes test with a fresh builder is in progress) and interface languages es, de, pt, fr (item 33: `create --lang`, `crmrails lang`, dates, numbers and money by locale, plural forms; one language per app, no right-to-left scripts, translations not yet reviewed by native speakers). In 0.8.1: fixes of known access leaks found by internal testing, and more probes in check. In 0.9.0: the Point button of `bun run dev`, which hands the agent the place in the code of a clicked element (39), `try --visual`, screenshots of every page with layout findings (42), and invoices and quotes with lines and tax, invoices from records and monthly runs (`add invoices`, 32). In 0.10.0: errors visible in production (29: the error log, the Problems page for admins, one message to the owner, `crmrails logs`, problems in `ship status`), a plain-words summary of each agent change with undo (51: `crmrails changes`, the Changes page for admins), `crmrails status` (the first part of 31), first runs against real services (Fly, Stripe test mode, an R2 bucket, a Telegram bot) and the payment fixes they called for (55), the usability measurement and a first look built for people who do not program (52), and the first run of the non-programmer journey (53), whose findings go to the next versions. Next, in order (each item number is a row of BACKLOG.md; not a promise or a date): fixes from the first non-programmer journey run, and the journey run again (0.10.x, item 53); easier for the agent to build right: the rest of `crmrails status`, data modeling (many-to-many links, `add field`) and rules "when X, then Y" (0.11; items 31, 11, 57); the way in for an owner: a one-command install and an owner console, industry templates, portal accounts that upload, edit and approve, staff on a phone (0.12; items 40, 46, 34, 35); data and money: personal data tools, safe renames, one payment provider beyond Stripe (0.13; items 26, 27, 45); then the 1.0 candidate with check 3.0 (48). After 1.0: e-signature and checklists, booking deposits, owner settings in the UI and the company's own style (1.1), booking through the Telegram bot and more payment providers (1.2). Version 1.0 adds no features of its own: it needs upgrades between versions, stable contracts for agents, runs against real services, an outside security review and apps in real use (the criteria are in BACKLOG.md, "Road to 1.0"). Full list: https://crmrails.com/roadmap.

## License

MIT
