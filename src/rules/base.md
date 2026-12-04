# AGENTS.md — crmrails app (crmrails {{VERSION}})

Bun + Hono + Drizzle (SQLite) + React. The person you work for rarely reads code: talk about what the app does.

## The usual path

    bunx crmrails add entity clients name:text:required phone:text email:email
    bunx crmrails add entity deals title:text:required amount:money stage:status:new,won,lost client:ref:clients --kanban --flow new:won,lost
    bunx crmrails add form clients name phone --path request --title Request --also deals
    bunx crmrails check
    bunx crmrails try

Each `add` prints what it wrote and where business rules go. `check`: one line of JSON; fix each item in `errors` (`file`, `line`, `fix`) until `"ok":true`. `try`: runs the app on a temporary database as an admin and two managers; fix each `✗` until `all passed`. Done = both. To test, never start the server or curl it: run `try`.

## Commands

- `bunx crmrails db` after editing `app/db/` (writes the migration, applied on next start; `--redo` replaces the newest unapplied one).
- `bunx crmrails snapshot` before a risky change; `undo` puts code and local data back (`--code` keeps the data).
- `bun run dev` (http://localhost:3000) is for the person to look at the app.
- `bunx crmrails ship` puts the app online (rolls back on failure); `import` brings data from a file or another service.
- Details: `bunx crmrails help deploy|import|lists|owners|public|tests`.

## Generators: one command per step, then edit what they wrote

`add entity <plural> name:type[:required][:unique][:label=Text] ...` writes the table, the API (owner filter, link checks, activity log), a list page (search, filters, pages; `GET /api/<plural>` → `{ rows, total }`), a record page `/#/<plural>/<id>`, a test, and the migration.
- Types: `text email int money date datetime bool enum:a,b status:a,b ref:<table>`. `:unique` = 409 on a duplicate among one owner's rows, `:unique:global` = in the whole table (VIN, SKU); `:label=Марка` = what people see (quote spaces).
- `ref:<table>` = optional link (named in the list, a tab on the linked page). `ref:<table>:required` = required. A new row belongs to the owner of its `--parent` or first required link (`--owner-from creator`: to whoever adds it).
- `status:a,b,c` starts at `a` and changes by PATCH; `--flow a:b,c/b:c` = the only allowed moves (others: 409); `--kanban` = the list as lanes.
- `--parent <table>`: rows belong to a parent row and to its owner. `--shared`: everyone sees all rows, the creator or an admin edits. `--ledger`: rows are only added (moves, payments).

`add form <plural> [field...] --path <url> --title <label> [--also <plural>]` writes a public page `/#/<url>` and a rate-limited endpoint that creates a row (`--also`: and a linked row); owners, UTM, embeds: `crmrails help leads`.

`add view <plural> <name> --where 'dueOn<today' --where status=open` writes a saved list (overdue, expiring): route, page, test; date filters: `crmrails help lists`.

Bookings: `add booking <plural> --resource <table>` (free slots, a public page); group classes with places: `add classes`; `crmrails help booking|classes`.

Recipes, `crmrails help <topic>`: `crm` (tasks, calendar, saved views, bulk edit, comments), `totals` (stock, debts, this year), `files|jobs` (`contract:file`, `add reminder`, `add job`), `roles` (a technician sees assigned rows), `accounts` (residents see their rows and totals), `public` (a catalog for visitors), `reports` (charts, export, print, PDF), `signin` (reset, invites, 2FA), `payments` (Stripe, pay links, packs).

## Where things go

| What | Where |
|---|---|
| Tables | `app/db/<area>.ts`, exported from `app/db/schema.ts` |
| Endpoints | `app/api/<area>.ts` (Hono, chained), mounted in `app/api/index.ts`; input via `body()` / `query()` from `_validate.ts` |
| Access | `_guard.ts`: `requireUser`, `requireRole('admin')`, `rateLimit()`; `_owned.ts`: `visibleTo`, `assertVisible`, `notFound` |
| Pages | `app/ui/pages/<Name>.tsx`, listed in `app/ui/pages.ts` (`public: true` = no sign-in); blocks in `app/ui/kit.tsx`; data via `call(client.api.<area>.$get(...))` |
| Tests | `app/test/<area>.test.ts`: `as('manager')`, `anon()`, `seed(table)` from `app/test/harness.ts` |
| Activity log | `logActivity(user, 'car', id, 'updated', summary)` from `app/api/_activity.ts` |
| E-mail, files, who gets a record | `_mail.ts` `sendMail`, `_files.ts` `saveUpload` / `sendStored`, `_assign.ts` `pickAssignee`: usage atop each file |
| Server-rendered public pages | `app/site/<area>.ts`, wired in `server.ts` |
| Text people see | `t('English text')` from `app/i18n.ts`; Russian in `app/locales/ru.ts` |
| Secrets | `.env` / `.env.production`, `process.env` in server code only |

No other frameworks or ORMs. Leave `server.ts`, `app/db/client.ts`, `drizzle/` and the `// crmrails:` markers alone unless the task is about them.

## Rules the check enforces

It calls every route on an in-memory database (never `data.db`):
- Every route answers 401/403 without a session: register routes after `.use('*', requireUser)`. Files open to visitors: `crmrails help public`.
- Manager B never reads, edits or deletes (bulk too) manager A's rows: every query on a table with `ownerId` has `visibleTo(c.get('user'), table.ownerId)`; a link is checked with `assertVisible` before saving.
{{tenants}}- Organization B never reads or changes organization A's rows: every table has `orgId` from `c.get('user').orgId` (never the body); shared tables filter with `inOrg`. Read `bunx crmrails help tenants` before writing tables, forms, imports or tests.
- Public routes: writes start with `rateLimit(...)`; a public GET returns no table rows unless app/db marks the table `// crmrails:public-read: <table>` (only with the user's yes).
- Webhooks (`// crmrails:hook`): wrong secret → 404, `rateLimit` first, answer `{ ok: true }`; CORS names sites, no `*`.
- Shared tables: only the creator or an admin changes a row, in every route (`// crmrails:team-edit: <table>` lifts this; ask the user).
- `bun test` passes. A business rule (no negative stock, no double booking) gets a test.
- PATCH/PUT with `{}` answers 400, not 500.
- Migrations: a new required column needs `.default(...)`. If `crmrails db` says `NOT created: this schema change deletes data`, ask the user in plain words; only after a yes run `bunx crmrails db --allow-data-loss`. Never edit `drizzle/`.
- No secrets in code, no env in `app/ui`; every API file mounted; types pass without `any` or `@ts-ignore`.

Errors: `throw new HTTPException(400, { message })`. Money in integer cents (`money()` shows it), dates as timestamps. Ask before making customer data shared.
