# Changelog

## Unreleased

### Sign-in basics in every app (backlog item 7)

- Forgot password: `POST /api/auth/forgot { email }` answers `{ ok: true }` for any address and e-mails `APP_URL/#/reset/<token>` only when the account exists; `POST /api/auth/reset { token, password }` takes the link once, for 30 minutes, sets the password of the link's account only (an e-mail or id in the body is ignored), marks the address confirmed and ends every session of the account. Pages `/#/forgot` and `/#/reset/:token`; "Forgot your password?" on the sign-in screen.
- Invites replace the temporary password: `POST /api/users/invites { email, name, role }` (admin) e-mails `APP_URL/#/invite/<token>` (7 days, once) and also answers the link, for when e-mail is not set up; `GET /api/users/invites` lists the unused ones, `DELETE /api/users/invites/:id` cancels one; `POST /api/auth/accept-invite { token, password }` creates the account and signs it in. **Changed:** `POST /api/users` (add a person with a password) is gone; `crmrails try` and the smoke test invite instead.
- Own password: `POST /api/account/password { current, password }` (a wrong current one answers 400) signs out the person's other sessions. Page `/#/account`, opened from the name at the bottom of the menu.
- Optional two-factor sign-in per person (TOTP, any authenticator app; RFC 6238 written out in `app/api/_signin.ts`, no dependency): `/api/account/two-factor/start` → `/on { code }` answers 10 recovery codes once (stored as hashes) → `/off { current }`. `POST /api/auth/login` then answers `{ needsCode: true }` without a session until it gets a code; a code (by its time step) and a recovery code work once. The team list shows who has it on.
- `--tenants` apps: sign-up e-mails a link that confirms the address (`POST /api/auth/verify`, 24 hours, once; `POST /api/auth/verify/again`); the app shows a banner until then. Invites go into the admin's organization; `invites` has `orgId`. `add tenants` on an existing app rebuilds `invites` like `users`.
- Link tokens are 32 random bytes; only their SHA-256 hash is stored (`auth_tokens`, `invites`). Every public sign-in route is rate-limited (forgot 5 per 10 minutes per IP, reset and accept-invite 10, login 10 per 5 minutes). `Bun.password.verify` on a malformed hash answers "wrong password" instead of a 500.
- New guard (`check: "signin"`): the route probe drives the base's own sign-in routes when they exist. It fails when `/forgot` answers differently for an unknown e-mail; when a link token is found as it is in any table; when a reset, invite or confirmation link works twice or after it expired (the probe moves the clock 25 hours for a reset, 31 days for the others); when account A's reset link changes B's password with B named in the body; when a reset or a password change leaves other sessions signed in; when a password change works without the right current password; when, with two-factor on, `/login` signs in without a code or with a wrong one, or a code or a recovery code works twice. The TOTP code is computed in the probe, independently of the app. Each rule is broken on purpose in the smoke test (`SMOKE_ONLY=signin`), next to the HTTP flows.
- Generated tests in every app: `app/test/signin.test.ts` (8 tests: each flow and each misuse above, with `setSystemTime` for expiry), and `app/test/verify.test.ts` in `--tenants` apps. A fresh app's `check` now runs them (about 3 s more).
- `crmrails help signin` prints the routes, helpers and what check tries; the app's AGENTS.md got one line pointing to it (6,413 → 6,492 bytes for a new app). Texts go through `t()` with Russian translations; mail subjects and bodies too.

### Four holes in check closed (found by judges on a holdout set)

- Public lookups by query parameter: the probe now also calls public GET routes with each non-secret column of every private row as a query parameter (`?number=…`), one at a time. A route that hands out a row by an ordinary column alone fails; columns named like code/token/secret/key/hash/pin are never sent, so a lookup by number AND code stays green. Recipe: `crmrails help public`.
- Public GET routes that look rows up by what the visitor sends (a path parameter, `query(...)`, `c.req.query/param`) must start with `rateLimit(...)`; codes and numbers can be guessed. The frozen shop's order lookup by token, product page and images, and the tenant form options route got limits.
- Shared tables: on every staff route that takes an id (PATCH, PUT, DELETE and POST actions, hand-written ones included) manager B tries the rows manager A created; if any of them changes in the database, check fails. Tables the whole team may edit are declared with `// crmrails:team-edit: <table>`.
- Each probe request comes from its own address, so rate limits never hide a leak. `check --pretty` says what was actually tested ("no tables with an owner…", "only the creator edits …", "visitors kept out of …") instead of "leak test on no tables".

### Lists, owners, duplicates, empty edits, test values (what judges kept repeating)

- Lists: a generated `GET /api/<plural>` answers `{ rows, total }` and takes `limit` (default 50, max 500), `offset`, `q` (SQLite `LIKE` over the text and email fields), `<link>Id`, each enum/status field, and `<date>From`/`<date>To`. The table gets an index on every enum, status and date field (owner and links had one). The list page has a search box, a select per link/enum/status, a from/to pair per date, and the new `Pager` block in `app/ui/kit.tsx` (appended to kit.tsx of older apps on the next `add entity`); tabs on linked pages page too. Link pickers ask for 500 rows; pickers over lists made by older versions keep reading a plain array. **Changed:** the list answer was an array; code that reads it (pages written by hand, outside scripts) needs `.rows`. `crmrails try` reads both and also asks for a page of one and searches.
- `:unique:global`: unique in the whole table of an owned entity (VIN, SKU). `:unique` stays unique among one owner's rows. The 409 is `{ error: '<field> already exists' }` without the other row, its id or owner; the trade-off (a global 409 tells anyone that the value exists) is in `crmrails help owners`. Generated tests check that another manager may store the same value (per owner) or gets the bare 409 (global).
- Owner of a new row: the owner of its owned `--parent` row (as before), else of its first required link to an owned table. Before, a car with `client:ref:clients:required` added by an admin belonged to the admin, and the client's manager did not see it. `--owner-from <link>` picks another required link, `--owner-from creator` keeps the old behaviour. Stored as `ownerFrom` in `crmrails.json`; `crmrails try` has the admin add a row linked to manager A's record and fails when A cannot see it; the generated test checks it too.
- A generated PATCH with an empty body answers 400 (`nothing to change: send at least one field`) instead of 500 (drizzle refuses an update with no columns). New guard: the route probe sends `{}` to every staff PATCH/PUT route with a path parameter as the owner of the planted rows and fails on 5xx (`check: "input"`). The frozen crm pack's PATCH routes refuse `{}` too.
- Generated tests take every body from `valid<Name>(n)` at the top of the test file, with values that look real where the field name says what it is (phone `+15550100001`, a 17-character VIN, `https://example.com/1`, `test1@example.com`), so a format rule rarely breaks them; when it does, the values change in one place. `add entity` says so in its summary. New generated tests: the list pages newest first and finds a row by `q`; an empty PATCH answers 400. `crmrails try` and form tests use the same values.
- `crmrails help lists` and `crmrails help owners` hold the details; a new app's AGENTS.md went from 5,698 to 6,014 bytes (budget 6,500).

### Computed values: crmrails add total

- `crmrails add total <table>.<name> sum:<child>.<field> | count:<child>` writes a value computed from child rows: stock from moves, rent debt from charges and payments, an invoice total from its lines. The SQL is one correlated subquery per total in `app/db/totals.ts`, built with drizzle's `QueryBuilder`; the table's `GET /api/<table>` and `/api/<table>/:id` carry it, and the list and record pages show it (money with `money()`). `items.stock = sum(moves.qty)` is read too. `--where field=value` keeps only some child rows; `--sign <enum field>` adds the first value and subtracts the others (`kind:in,return/out` to list them); `--by` picks the link when the child links to the table twice.
- `add entity ... --ledger --kind in,out`: a required `kind` column; `add total` sums such a ledger with signs on its own, so "in/out" needs no negative numbers (`crmrails.json` keeps which kinds add).
- `--min n` / `--max n`: the child's POST (and PATCH and DELETE unless it is a ledger) run in `db.transaction(..., { behavior: 'immediate' })` and call `checkTotals(tx, row)` after the write; a total outside the bound throws 409 (`stock cannot go below 0`) and the write is undone. Eight concurrent issues against a stock of 2: two pass. A PATCH checks the old and the new parent.
- A test per total, `app/test/<table>-<name>.test.ts`: the sum over the row's own children only (with signs and the filter), in the list and on the record; for each bound, the total set at the bound and one more write refused with 409 and nothing saved. Before writing, the generator refuses what cannot work (a floor on a ledger that only grows, a count with `--min 0`, a name the table already has) and, when a generated file was edited out of shape, says what to add by hand without writing anything.
- `crmrails check` reports a subquery written as ``sql`(select … ${items.id})` `` that reads a column of a table it does not select from (`check: "sql"`): in a select from one table drizzle prints that column without its table name, so it names the subquery's own `id` and every row gets the same wrong number, with no error.
- `crmrails try` keeps rows of children with a bounded total inside the bound (amount 1, the adding kind) and accepts that bound's 409 on its second row.
- Recipe: `crmrails help totals`; the warehouse line in the app's AGENTS.md uses `--kind` and `add total` (5,799 bytes for a new app, was 5,698). Smoke test: `SMOKE_ONLY=totals`.

### Bookings as a generator: crmrails add booking

- `crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--title <label>]`. The resource (a master, a table, a room) and the service are `--shared` entities; the service needs a required int field with its length in minutes (`minutes:int:required`). Writes the bookings table and a working-hours table (`app/db/<plural>.ts`), the rules (`app/api/_<plural>.ts`: `SLOT_MINUTES`, `DEFAULT_HOURS`, `DAYS_AHEAD`, `freeSlots`, `save<Singular>`), the staff API, a public API (`app/api/book-<path>.ts`), a staff schedule page (one day, a column per resource, a booking form, working hours for admins), a public booking page (`/#/<path>`: service, resource, day, free time, name, phone; honeypot; 5 bookings per 10 minutes per IP) and a test file. Recorded in `crmrails.json` (`bookings`).
- Free slots are the working hours of the day (several stretches a day allowed; a closing time before the opening time runs past midnight, and the night that began the evening before is listed under the day it reaches) minus bookings that are not cancelled, on a grid of `--slot` minutes from each opening time, for the service's length, not in the past and at most `DAYS_AHEAD` days ahead.
- No double booking: the overlap check and the write run in one `BEGIN IMMEDIATE` transaction; taken time answers 409. Visitors may book only a listed free slot; staff may book any time that does not overlap.
- Time zone: `APP_TZ` (IANA name, UTC when unset; `app/api/_zone.ts` converts with `Intl`, no dependency). Instants are stored as UTC; hours and the dates people pick are local to `APP_TZ`; an unknown name is an error.
- The public slots route answers `{ date, slots: [{ startsAt, time }] }` only. `add booking` marks the resource and service tables `// crmrails:public-read` (their names are shown to visitors) and says so in its output.
- Generated tests: two visitors racing for one slot (200 and 409, and an overlapping staff booking 409), the public slots route carrying no names, phones or ids, a night shift past midnight in `Asia/Tokyo` (UTC anchors and a 23:59 visit taking the 00:00 slot), staff access and cancel, honeypot and rate limit.
- `crmrails try` sets hours as the admin (a manager gets 403), races two visitors for one slot, checks the free times carry no client data, and cancels as manager A, for every booking.
- `crmrails help booking` prints the recipe; the app's AGENTS.md gets one line pointing to it (5,698 → 5,859 bytes for a new app).

### add form: required links picked from public-read tables

- `add form` no longer refuses an entity with a required link when the linked table is a `--shared` entity marked `// crmrails:public-read`: the form gets `GET /api/forms/<url>/options` (id and name of each linked table) and a list on the page; a made-up id answers 400. Links to owned tables, and to tables visitors may not see, are still refused, with the reason.

### check: sharper public and write probes

- Public GET routes are also called with `?date=<today>&<link>Id=<planted row>` for every link column, so a route that reads rows only when asked (free slots of one master on one day) is probed with the planted rows.
- A PATCH or DELETE that answers 2xx is reported as a leak only when a planted owned row really changed (or its text came back). Before, any 2xx on an id that matched a planted row of another table counted, which flagged shared tables every manager may edit (bookings at a front desk).

### Organizations (multi-tenancy) as an option

- `crmrails create <dir> --tenants`, or `crmrails add tenants` in an app without entities or frozen packs yet, replaces a few base files with tenant versions (`template/tenants/base`): an `organizations` table (`name`, `slug`), `users.orgId`, `POST /api/auth/signup` (a new organization and its first admin; replaces `/auth/setup`), a team limited to one organization (adding a person always uses the admin's organization; removing one from another organization answers 404), `inOrg()` and a `visibleTo()` that filters by organization before owner, `pickAssignee` inside one organization, a test harness with `newOrg()` and `as(role, { org })`, and a sign-up form in the app shell. `add tenants` moves people who already have accounts into "My organization" (code `main`) by rebuilding the users table in the migration (SQLite cannot add a required foreign-key column to a table with rows); their sessions end.
- In such an app (`crmrails.json` `"tenants": true`) `add entity` writes `orgId` (from the session) into every table, filters shared tables with `inOrg`, makes unique fields of shared tables unique per organization and writes two more tests (another organization's admin gets 404; `orgId` in the body is ignored). The activity log gets `orgId`. `add form` puts the organization's slug in the path (`/#/<path>/<slug>`, `POST /api/forms/<path>/<slug>`). `add external` and `--external` make the external ids unique per organization. `crmrails import` needs `--org <slug>` or `--owner <email>` and looks rows up inside that organization.
- `crmrails check` in such an app: the probe seeds organization A in every table with `orgId` and calls every staff route as an admin and a manager of organization B (GET, and POST/PATCH/PUT/DELETE with ids of A's rows); a row of A in a response or any change to A's rows (including its users) is an error with a fix. A table in `app/db` without `orgId` is an error too. The visitor probe of shared tables works there as well: organization A's shared rows count as staff-only, and public routes with a parameter are also called with A's slug, so a public GET by slug that hands out a shared table fails unless the table is marked `public-read`.
- `crmrails try` in such an app signs up a first organization (admin, managers A and B) and a second one; the second organization's admin must get 404 on every row of the first, see none of its people or activity, and fail to link to its rows; `orgId` sent in a body by A is ignored; forms are sent to the first organization's slug, and an unknown slug gets 404.
- The organization rules are a help topic, `crmrails help tenants` (`src/rules/topics/tenants.md`). AGENTS.md of a tenant app has one more line than any other app (a line of `base.md` marked `{{tenants}}`), about 250 bytes; apps made without `--tenants` are unchanged.
- Generator summaries in such an app say that rows stay inside one organization and that `orgId` comes from the session; `add form` prints the path with `<slug>`.
- Frozen packs cannot be added to a tenant app.
- With the newer generators: paged lists filter shared tables with `inOrg` before search and filters, so `total` counts one organization; `:unique:global` and shared unique fields are unique per organization; `add total` works unchanged (children link inside one organization); `add form` with a picked link serves `GET /api/forms/<url>/<slug>/options` with that organization's rows only and refuses another organization's id; `add booking` refuses a tenant app with a clear message (its tables have no `orgId`, its public page no slug).

### Recipes on demand: crmrails help <topic>

- `crmrails help deploy|import|public|tests` prints a recipe when the agent needs it. The import recipe and deploy details left AGENTS.md, which now has one pointer line: a new app's AGENTS.md went from 6,486 to 5,698 bytes while more is documented. New features put their recipes in `src/rules/topics/<topic>.md`.

### Fix: public routes could hand shared tables to visitors

- The route probe now seeds every shared table (no owner) with a staff-only marker. A public GET (`// crmrails:public` files and `app/site/*.ts`) that returns such a row fails the check (`check: "ownership"`), with a fix that names the table. Before, only owned tables were tested, so a public endpoint dumping, say, all appointments with names and phones passed with `ok: true` (found by a judge in an absolute evaluation).
- A table strangers may really see (a catalog, a price list) is declared with `// crmrails:public-read: <table>` in its app/db file; the frozen shop marks `products, product_images`.
- `check --pretty` lists the tables of the visitor test.

### Fewer agent turns: crmrails try, shell-safe fields, generator summaries

- `crmrails try`: starts the app (`bun server.ts`, `NODE_ENV=test`) on a free port with a temporary database, signs up an admin and managers A and B, and for every entity in `crmrails.json` has A create, list, read, update and delete a row (ledgers: PATCH and DELETE refused), the admin read it, B get 404 on an owned row (403 on edits of a shared one) and 404 when linking to A's rows, and a signed-out visitor get 401. Public forms made by `add form` (now recorded in `crmrails.json` under `forms`; forms made before this are not recorded, so try does not send them) are sent once as a visitor. The browser bundle must build and `/` with its assets must answer 200. Bodies come from the tables as they are (`src/try/columns.ts`), so required columns added by hand are filled. Prints one line per area, the app's lines of any server stack, and `all passed` or `N failed` (exit 1). Under a second for the CRM example.
- Field syntax that needs no quoting in bash or zsh: `make:text:required:label=Марка`, `vin:text:required:unique`, `stage:status:new,won,lost`, `client:ref:clients:required`, `--flow new:won,lost/won:lost`. The older `make:text!=Марка`, `status(a|b)`, `ref(clients)!`, `--flow "a>b"` still work. The crm example, the help, the rules and the error messages use the new form.
- `add entity` prints what it wrote: routes with methods, the JSON fields (`*` required, money as `<name>Cents`, links as `<name>Id`), pages, files, and where business rules go. `add form` prints the endpoint, the fields, who owns new rows and the files.
- The app's AGENTS.md opens with the usual path (add entity, add form, check, try) and says to run `try` instead of starting the server by hand; the CRM command block it replaced is gone (6,480 bytes for a new app, budget 6,500).

### Tools, not solutions: an empty base and stronger generators

- `crmrails create <dir>` makes an empty app: sign-in, roles, team, UI kit, check, undo, ship. No contacts, deals or other business tables. `--bare` is gone (it is the default now).
- `crmrails create <dir> --example crm` builds the CRM by running generator commands (`src/examples/crm.mjs`); the commands are written into the app's AGENTS.md (Project notes). The hand-written `crm` pack is no longer used for it.
- `add entity` new field types: `email`, `status(a|b|c)` (starts at the first value, changed by PATCH; `--flow "a>b,c"` refuses other moves with 409 and writes a test for it), `ref(<table>)` (optional link with `set null`, `ref(<table>)!` required with `restrict`; checked with `assertVisible`; lists and record pages carry the linked name through a join that keeps `visibleTo`; `?<name>Id=` filter; a tab on the linked record's page). `--kanban` renders the list page as lanes (drag and drop, a status picker limited to allowed moves, money totals). Every generated record page has a History tab and a `// crmrails:<singular>-tabs` marker. A generated test checks that a link to another manager's record answers 404.
- The activity log (`activities` table, `logActivity` in `app/api/_activity.ts`, `GET /api/activity`, page `/#/activity`) is added by the first `add entity`; every generated endpoint logs create/update/delete, status moves as `→ <value>`.
- New generator `crmrails add form <plural> [fields] [--path] [--title] [--also <plural>] [--assign]`: a public page and a `// crmrails:public` endpoint (rate limit, honeypot, `{ ok }` only) that create a row owned via `pickAssignee` (`FORM_ASSIGN`), plus a linked row of another entity; with its own tests.
- Generators record entities in `crmrails.json` (`entities`) so later generators know fields, labels and links.
- `portal`, `helpdesk`, `shop` and the old `crm` pack moved to `frozen/`: kept and still checked by the smoke test, installed only with `crmrails add <pack> --frozen`, not developed.
- The app's AGENTS.md is shorter: base rules plus a generator cheat-sheet, no domain rules (15,553 bytes for a new app before, 5,522 now; 6,034 for the CRM example including the commands that built it). Recipes moved to the generators and to the headers of the helper files.
- Terser output: `crmrails check` prints one line of JSON (`packs` only when frozen packs are installed); `add entity`, `add form` and `create` print a few lines.

### Import from files and SaaS APIs

- `crmrails import <table> <source>`: one engine for every source, no per-vendor code. The source is a CSV/TSV, XLSX or JSON file, or `imports/<service>.json` describing a REST API: `baseUrl`, `auth` (`bearer`, `header`, `query`, `basic`; values come from `.env`), `rateLimit`, `retry`, and per table `endpoint`, `query`, `headers`, `items`, `pagination` (`page`, `offset`, `cursor`, `link` from the body or the `Link` header), `id`, `fields` (paths, `template`, `value`, `transform`, `map`, `default`, `ref` to a table imported earlier). Rows are upserted by `(externalSource, externalId)` and converted to the column type; rejected rows are listed with the reason. `--dry-run` rolls every page back. Each page is a transaction; the position is saved after it, and the same command continues an interrupted run (`--restart` starts over). A real run takes a snapshot first (`crmrails undo` reverts it; removed again when nothing changed). Reports go to `.crmrails/imports/`. Requests are throttled, retried with exponential backoff or `Retry-After`, and credentials are sent only to the `baseUrl` host. The engine (`src/import/engine.ts`) runs with bun inside the app, like the probe.
- `crmrails add external <table>...` adds `externalSource`, `externalId` and a unique index on the pair to existing tables and creates the migration; `add entity ... --external` writes them into a new table.
- `crmrails check`: `imports/*.json` must be valid and must not contain secrets, credential keys (`token`, `apiKey`, `password`…), credential headers or credential query parameters (`check: "imports"`).
- Rules text: "Recipe: move data out of a SaaS (or a spreadsheet)". `scripts/fake-saas.mjs`: a fake API (four pagination styles, bearer token, 429 with `Retry-After`, every 4th call failing) used by the smoke test (`SMOKE_ONLY=import`), which also imports CSV, XLSX and JSON files.
- Fix: snapshots of a database whose `-shm` file was removed by a clean close failed with `SQLITE_CANTOPEN`; the copy now opens the source read-write (`VACUUM INTO` does not change it).

Known limits: rows bypass the API (no endpoint rules, no activity log); one owner for all new rows; deletions in the source are not mirrored; links only to tables imported earlier; files are read whole; no `.xls`, OAuth refresh, GraphQL or POST list endpoints.

### Deploy, undo with data, Russian interface, add entity fixes

- `crmrails ship`: `ship init <user@host | local:/abs/path> [--domain] [--port] [--name]` provisions a target (bun; Caddy with a domain; `releases/`, `shared/`, `backups/`; a systemd unit with `DATABASE_PATH`, `UPLOADS_DIR`, `TRUST_PROXY=1` and `EnvironmentFile`; a daily backup timer; `.env.production` uploaded with mode 600, never printed). `ship` runs check → local snapshot → upload + `bun install --production --frozen-lockfile` → `VACUUM INTO backups/pre-<id>.db` → switch `current` + restart → health (release id, migration count, `GET /`). Any failure after the check rolls code and database back and prints the last 30 log lines; `rolledBack: "failed"` if the previous release does not come back either. `ship rollback [--data]`, `ship backup [--pull]`, `ship status`, `--dry-run`. One generator of POSIX sh scripts (`src/deploy/plan.mjs`) for both the ssh and the `local:` transport.
- `/api/health` returns `{ ok, release, migrations }`. New `deploy/backup.ts` in every app (`VACUUM INTO` + uploads tarball, keep newest `KEEP`). `.env.production` and `backups/` are git-ignored.
- `crmrails snapshot` also copies the local database (`VACUUM INTO`); `crmrails undo` restores it after moving the current one to `.crmrails/undone/<time>/`. `undo --code` keeps the data (the old behaviour). Snapshots no longer copy, and undo no longer deletes, `uploads/`, `backups/` or `.env.production`.
- Russian interface: `create --lang ru` (`LANG` in `app/i18n.ts`, `lang` in `crmrails.json`, `<html lang>`). `t()` and `translateError()` in `app/i18n.ts`; dictionaries `app/locales/ru.ts` plus `ru.<pack>.ts` merged by each pack. Every text of the base app and the four packs (pages, storefront pages, e-mails) goes through `t()`. `money()` defaults to RUB in a Russian app and formats with the app's locale; `date()` and the new `dateTime()` too; the shop's default currency is RUB under ru. Check warns (`check: "i18n"`) about literal `t('…')` texts missing from the dictionary or marked `// TODO translate`. `scripts/i18n-scan.ts` (run by the smoke test) fails when a JSX text or a `title`/`label`/`placeholder`/`empty`/`alt` string skips `t()`.
- `add entity`: `datetime` type (`datetime-local` input, shown with `dateTime()`); `,unique` (per-owner unique index on owned tables, global with `--shared`; duplicates answer 409); rows under an owned `--parent` take the parent's owner on POST and on a PATCH that moves them; `--ledger` (GET/POST only, read-only record page, int/money `.positive()` unless `--signed`); labels `field:type=Label`, `--title`, `--singular-title`; in a Russian app English labels are added to `app/locales/ru.ts` as `// TODO translate`. Every entity gets `app/test/<plural>.test.ts` (create, 404 for another manager, 401 for visitors, 409 on duplicates, ledger rules).
- Test harness: `anon()` is a new visitor with its own IP on every call (`anon({ ip })` reuses one); `seed(table, values)` inserts a row with the required columns filled. `GET /api/users/names` (`[{ id, name }]`) for any signed-in user. `crmrails db` prints the SQL of the migration it wrote (up to 40 lines).
- Portal invites are also e-mailed to the contact (stored in the outbox; sent only with `MAIL_PROVIDER`).
- The CLI sets the exit code instead of calling `process.exit()`, so long output to a pipe is not cut off.

Known limits of this round: one server per target, Debian/Ubuntu with systemd; a restart means a few seconds of downtime; data written by a failed release before the rollback is lost with it; the HTTPS check is a warning only. Server error messages stay English and are translated in the browser by exact text and three patterns; `t(variable)` is not checked for missing translations; no Russian plural forms.

### Check accuracy, helpdesk, shop

- Probe: only rows someone owns carry the canary text (tables with `ownerId`, or `contactId` without `createdBy`). Shared parents and lookup rows created for a foreign key get neutral text, so a shared list of `services` that owned `bookings` point to is no longer a false leak. Only owned rows count in `probe.seeded` and are used for PATCH/DELETE.
- Probe: the `fix` names the table whose row leaked (`add visibleTo(c.get("user"), bookings.ownerId) to the query (or join) that reads bookings`), read from the leaked text; it never names a column that does not exist.
- Probe: public GET routes (`// crmrails:public` files and the new `app/site/*.ts` server-rendered pages) are called without a session; a manager-owned row in the answer fails (`check: "ownership"`). Public POST routes are not leak-probed.
- Probe: `fetch` is blocked while routes run; a blocked call is reported in `warnings`.
- Migrations: `crmrails db` refuses `ADD COLUMN ... NOT NULL` without a SQL default (SQLite accepts it on an empty table and fails on real data). `check` replays every migration on a database that already has one row per table (`check: "migrations"`), which also catches drizzle table rebuilds that make a nullable column NOT NULL.
- `crmrails db --redo`: replaces the newest migration while `data.db` has not applied it; refuses otherwise.
- `check` rate-limit rule also covers writes in `app/site/*.ts`. New secret patterns: `whsec_`, Resend `re_`, Stripe `rk_live_`, YooKassa `live_`.
- Base app: `app/api/_assign.ts` (`pickAssignee`: first-admin, round-robin, contact-owner), `app/db/mail.ts` + `app/api/_mail.ts` (outbox; Resend or Postmark with `MAIL_PROVIDER`; nothing leaves the machine in tests or without a provider; up to 5 retries), `app/api/_files.ts` (`saveUpload` with type by content, `sendStored` with nosniff and attachment for non-images, `UPLOADS_DIR`, `uploads/` git-ignored). `server.ts` has `// crmrails:server-imports` and `// crmrails:server-routes` markers.
- `crm` pack: the public lead form assigns with `LEAD_ASSIGN` (default `first-admin`, unchanged). The contact page has `extraTabs()` with a `// crmrails:contact-tabs` marker; `add entity <x> --parent contacts` adds the tab instead of printing a snippet.
- New `helpdesk` pack (requires `crm`, `portal`): tickets on contacts with assignee = `ownerId`, statuses and allowed moves, priorities, SLA due times (`SLA_MINUTES`, calendar minutes), internal notes, up to 5 files of 10 MB per message, e-mail to the customer on staff replies (`[#id]` subject), e-mail in through `/api/helpdesk-inbound/<postmark|generic>?key=` (off without `HELPDESK_INBOUND_SECRET`), portal pages for customers, a Tickets tab on the contact page, tests.
- New `shop` pack (requires `crm`): products (shared), images, stock with `stockMoves`, checkout in one transaction with a conditional stock update and server-side prices, buyers matched to contacts by e-mail, orders handled by `SHOP_ASSIGN`, unpaid orders expire after `SHOP_RESERVE_MIN`, payments `manual` / Stripe Checkout (signed webhook) / YooKassa (payment fetched back), confirmation e-mail, server-rendered `/shop`, product pages with meta tags, canonical and JSON-LD, cart on `localStorage`, `/shop/order/<token>`, `/sitemap.xml`, staff pages and an Orders tab on the contact page, tests.
- Smoke test: more checks for all of the above (`node scripts/smoke.mjs`).

Known limits of this round: public POST routes are not leak-probed; a leak of numbers only is not seen by the canary; the migration replay fills required columns only; SLA has no business hours; the shop has one currency and no taxes, shipping or discounts; Stripe and YooKassa are tested with stubs, not live accounts.

### Earlier unreleased changes

- `check` runs a route probe (`src/probe/probe.ts`, bun, in-memory database). Every route of a non-public file must answer 401/403 without a session; comments and routes registered before `.use('*', requireUser)` no longer pass. For each table with `ownerId` it inserts a row owned by manager A and fails when manager B gets it from a GET route or changes it with PATCH/DELETE (`check: "ownership"`). The text search for `requireUser` is kept only as a fallback without bun.
- `// crmrails:public` (and the new `// crmrails:portal`) must be in the comment lines at the top of the file.
- Test harness in every app: `bunfig.toml`, `app/test/setup.ts` (in-memory database), `app/test/harness.ts` (`as(role)`, `anon()`). `check` runs `bun test` when `app/` has tests and reports each failure (`check: "tests"`). The `crm` pack ships `app/test/crm.test.ts`.
- `check` JSON has `probe` and `tests` summaries.
- Record pages: page paths may contain `:name`; `useParams()` in `App.tsx`; `link()`, `matchPath()`, `findPage()`, `DetailList`, `Tabs` in `kit.tsx`. Pages with `:` are not in the nav.
- `app/api/_owned.ts` (`visibleTo`, `assertVisible`, `notFound`) in the base app; `_crm.ts` re-exports them.
- A delete blocked by a foreign key answers 409 "this record still has linked records" instead of 500.
- `crm` pack: contact page `/#/contacts/<id>` (fields with inline edit, deals, history); `GET /contacts/:id`, `GET /companies/:id`, `GET /deals?contactId=&companyId=`, `GET /activity?entity=&entityId=`. `activities.entity` is any string (no enum; no migration needed).
- `crmrails add entity <plural> field:type[!] ... [--parent <table>] [--shared]`: table, endpoints, list page, record page, wiring and migration in one step. Parent links use `onDelete: 'restrict'`.
- New `portal` pack: customer accounts linked to contacts, separate `psid` cookie and `requirePortal` guard, invite links (7 days, one use, stored hashed), optional self sign-up (`PORTAL_SIGNUP=open`), customer requests with a staff page.
- Smoke test: 94 checks (was 27).

Known limits:

- The probe executes route handlers; an unprotected handler that calls an outside service would call it during `check`.
- The ownership probe sends a minimal PATCH body; a PATCH that rejects it is not tested. GET routes that need query parameters are not leak-tested. Guards placed in `app/api/index.ts` are not seen.
- Activity history on a record page shows a manager only their own actions (the log is filtered by who acted).
- `add entity` guesses the singular (`cars` → `car`); pass `--singular` when it is wrong. It adds a tab to the contact page for `--parent contacts`; for other parents it prints the code to paste.
- Portal: `mine()` takes the account explicitly — `mine(c.get('account'), table.contactId)`. No e-mail sending: staff copy the invite link. A new invite resets the password of an existing account. Portal accounts cannot be removed from the UI yet.

## 0.2.0 — 2026-12-03

- Public pages: `public: true` in `pages.ts` opens a page without sign-in and without navigation.
- `rateLimit({ max, windowSec })` in `_guard.ts`; the server passes the client IP to the API (`TRUST_PROXY=1` for X-Forwarded-For).
- `check` fails when a public endpoint that changes data has no rate limit.
- Login, setup and logout are rate-limited.
- `crm` pack: public web form (`/#/contact-us`) creates a contact and a lead deal; honeypot against bots.
- `useUser()` throws a clear error when called on a public page.

## 0.1.0 — 2026-12-03

First version.

- CLI: `create`, `add`, `packs`, `db`, `check`, `snapshot`, `undo`.
- Base app: Bun + Hono + Drizzle (SQLite) + React 19; login, first-account admin, team management, typed API client, UI kit.
- `crm` pack: companies, contacts, deals kanban, activity log, CSV import/export, owner-based visibility.
- `check`: TypeScript, unprotected or unmounted endpoints, secrets in code, env in browser code, schema/migration drift, data-deleting migrations.
- Migration guard: `db` refuses data-deleting migrations without `--allow-data-loss`; the server refuses unapproved ones at start.
- `scripts/smoke.mjs`: 27 end-to-end checks.

Known limits:

- Search is case-insensitive only for Latin letters (SQLite `LIKE`).
- The data-loss guard sees `DROP TABLE` / `DROP COLUMN` / `DELETE`; a column dropped inside a SQLite table rebuild is not detected yet.
- Pages import constants from `app/db/*`, which pulls Drizzle table definitions into the browser bundle.
- `undo` restores code only; database changes from applied migrations stay.
