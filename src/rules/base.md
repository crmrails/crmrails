# AGENTS.md — crmrails app (crmrails {{VERSION}})

Bun + Hono + Drizzle ({{db}}) + React. The person you work for rarely reads code: talk about what the app does.

## The usual path

    bunx crmrails add entity clients name:text:required phone:text email:email
    bunx crmrails add entity deals title:text:required amount:money stage:status:new,won,lost client:ref:clients --kanban --flow new:won,lost
    bunx crmrails add form clients name phone --path request --title Request --also deals
    bunx crmrails check
    bunx crmrails try

Each `add` prints what it wrote. `check`: one line of JSON; fix each item in `errors` (`file`, `line`, `fix`) until `"ok":true`. `try`: runs the app on a temporary database as an admin and two managers; fix each `✗` until `all passed`. Done = both. To test, never start the server or curl it: run `try`.

## Commands

- `bunx crmrails db` after editing `app/db/` (writes the migration, applied on next start; `--redo` replaces the newest unapplied one).
- `bunx crmrails snapshot` before a risky change; `undo` restores code and local data (`--code`: code only).
- `bun run dev` is for the person.
- `bunx crmrails ship fly` puts the app online with no server (rolls back on failure); `import` loads data from files or services.
- Details: `bunx crmrails help check|database|deploy|import|lists|owners|public|rights|tests`.

## Generators: one command per step, then edit what they wrote

`add entity <plural> name:type[:required][:unique][:label=Text] ...` writes the table, the API (owner filter, link checks, activity log), a list page (search, filters, pages; `GET /api/<plural>` → `{ rows, total }`), a record page `/#/<plural>/<id>`, a test, and the migration.
- Types: `text email int money date datetime bool enum:a,b status:a,b ref:<table>`. `:unique` = 409 on a duplicate among one owner's rows, `:unique:global` = in the whole table (VIN, SKU); `:label=Марка` = what people see (quote spaces).
- `ref:<table>` = optional link (named in the list, a tab on the linked page). `ref:<table>:required` = required. A new row belongs to the owner of its `--parent` or first required link (`--owner-from creator`: to whoever adds it).
- `status:a,b,c` starts at `a` and changes by PATCH; `--flow a:b,c/b:c` = the only allowed moves (others: 409); `--kanban` = the list as lanes.
- `--parent <table>`: rows belong to a parent row and to its owner. `--shared`: everyone sees all rows, the creator or an admin edits. `--ledger`: rows are only added (moves, payments).

`add form <plural> [field...] --path <url> --title <label> [--also <plural>]` writes a public page `/#/<url>` and a rate-limited endpoint that creates a row (`--also`: and a linked row); owners, UTM, embeds: `crmrails help leads`.

`add view <plural> <name> --where 'dueOn<today'` = a saved list (overdue, expiring) with a page and test: `crmrails help lists`.

Bookings: `add booking <plural> --resource <table>` (free slots, a public page); group classes with places: `add classes`; `crmrails help booking|classes`.

Recipes, `crmrails help <topic>`: `crm` (tasks, calendar, views, bulk edit), `totals` (stock, debts, this year), `files|jobs` (uploads, reminders, recurring jobs), `roles` (a technician sees assigned rows), `accounts` (residents see their own rows), `public` (a catalog for visitors), `reports` (charts, export, print), `signin` (reset, 2FA), `payments`, `notifications` (Telegram, SMS), `theme`.

## Where things go

| What | Where |
|---|---|
| Tables | `app/db/<area>.ts`, exported from `app/db/schema.ts` |
| Endpoints | `app/api/<area>.ts` (Hono, chained), mounted in `app/api/index.ts`; input via `body()` / `query()` from `_validate.ts` |
| Access | `app/rights.ts`: who may do what (`crmrails help rights`); `_guard.ts`: `requireUser`, `requireRole('admin')`, `rateLimit()`; `_owned.ts`: `visibleTo`, `assertVisible`, `notFound` |
| Pages | `app/ui/pages/<Name>.tsx`, listed in `app/ui/pages.ts` (`public: true` = no sign-in); blocks in `app/ui/kit.tsx`; data via `call(client.api.<area>.$get(...))` |
| Tests | `app/test/<area>.test.ts`: `await as('manager')`, `anon()`, `await seed(table)` from `app/test/harness.ts` |
| Messages, files, assignee, activity log | `_notify.ts` `notify`, `_files.ts` `saveUpload` / `sendStored`, `_assign.ts` `pickAssignee`, `_activity.ts` `logActivity`: usage atop each file |
| Server-rendered public pages | `app/site/<area>.ts`, wired in `server.ts` |
| Text people see | `t('English text')` (`app/i18n.ts`); languages: `crmrails help languages` |
| Secrets | `.env` / `.env.production`, `process.env` in server code only |

No other frameworks or ORMs. Leave `server.ts`, `app/db/client.ts`, `drizzle/` and the `// crmrails:` markers alone unless the task is about them.

## Rules the check enforces

It calls every route on an in-memory database (never `data.db`):
- Every route answers 401/403 without a session: register routes after `.use('*', requireUser)`. Files open to visitors: `crmrails help public`.
- Manager B never reads or changes manager A's rows, each role only what `app/rights.ts` gives it (rows, columns, counts, messages): every query on a table with `ownerId` has `visibleTo(c.get('user'), table.ownerId)`; a link is checked with `assertVisible`. Rights change only in `app/rights.ts`, after the user's yes.
{{tenants}}- Organization B never reads or changes organization A's rows: every table has `orgId` from `c.get('user').orgId` (never the body); shared tables filter with `inOrg`. Read `bunx crmrails help tenants` before writing tables, forms, imports or tests.
- Public routes: writes start with `rateLimit(...)`; a public GET returns no table rows unless app/db marks the table `// crmrails:public-read: <table>` (only with the user's yes); webhooks and CORS: `crmrails help leads`.
- Shared tables: only the creator or an admin changes a row (`// crmrails:team-edit: <table>` lifts this; ask the user).
- `bun test` passes. A business rule (no negative stock, no double booking) gets a test.
- PATCH/PUT with `{}` answers 400, not 500.
- Migrations: a new required column needs `.default(...)`. `crmrails db` says `NOT created: …deletes data`: ask the user in plain words; only after a yes `bunx crmrails db --allow-data-loss`. Never edit `drizzle/`.
- No secrets in code, no env in `app/ui`; every API file mounted; types pass without `any` or `@ts-ignore`.

Errors: `throw new HTTPException(400, { message })`. Queries are awaited. Money in integer cents (`money()` shows it), dates as timestamps. Ask before making customer data shared.
