# AGENTS.md — crmrails app (crmrails {{VERSION}})

Bun + Hono + Drizzle (SQLite) + React. The person you work for usually does not read code: talk about what the app does.

## Commands

- `bunx crmrails check` after every change: one line of JSON; fix each item in `errors` (`file`, `line`, `fix`). Done = `"ok":true`.
- `bunx crmrails db` after editing `app/db/` (writes the migration; applied on next start). `--redo` replaces the newest one while `data.db` has not applied it.
- `bunx crmrails snapshot` before a risky change; `bunx crmrails undo` puts code and local data back (`--code` keeps the data).
- `bun run dev` → http://localhost:3000; the first account is admin.
- `bunx crmrails ship` deploys: check, upload, health check, automatic rollback. Once before: `bunx crmrails ship init root@<ip> --domain <domain>`. `ship rollback --data` loses what was entered since the deploy: ask the user first.
- Data from a spreadsheet or another service: `bunx crmrails import <table> <file | imports/<service>.json> --dry-run`, then without `--dry-run`. `undo` reverts it.

## Generators: one command per step, then edit what they wrote

`bunx crmrails add entity <plural> field:type ...` writes the table, the API (owner filter, link checks, activity log), a list page, a record page `/#/<plural>/<id>`, a test, and the migration.
- Types: `text email int money date datetime bool enum(a|b) status(a|b) ref(<table>)`; `!` = required, `,unique` = 409 on a duplicate, `=Label` = what people see (`make:text!=Марка`).
- `ref(<table>)` = optional link: the list shows the linked name, the linked record's page gets a tab. `ref(<table>)!` = required.
- `status(a|b|c)` starts at `a` and changes by PATCH; `--flow "a>b,c b>c"` = the only allowed moves (others answer 409); `--kanban` = the list as lanes.
- `--parent <table>`: rows belong to a parent row and to its owner. `--shared`: everyone sees all rows, the creator or an admin edits. `--ledger`: rows are only added (stock moves, payments).

`bunx crmrails add form <plural> [field...] --path <url> --title <label> [--also <plural>]` writes a public page `/#/<url>` and a rate-limited endpoint that creates a row (owner: first admin; `FORM_ASSIGN=round-robin` spreads them) plus, with `--also`, a linked row of another entity.

A CRM:

    bunx crmrails add entity companies name:text! website:text
    bunx crmrails add entity contacts name:text! email:email phone:text company:ref(companies)
    bunx crmrails add entity deals title:text! amount:money stage:status(lead|won|lost) contact:ref(contacts) --kanban --flow "lead>won,lost"
    bunx crmrails add form contacts name email phone --path contact-us --title "Contact us" --also deals

A warehouse: `add entity items name:text! sku:text!,unique --shared`, then `add entity moves qty:int! --parent items --shared --ledger --signed qty`.

## Where things go

| What | Where |
|---|---|
| Tables | `app/db/<area>.ts`, exported from `app/db/schema.ts` |
| Endpoints | `app/api/<area>.ts` (Hono, chained), mounted in `app/api/index.ts`; input via `body()` / `query()` from `_validate.ts` |
| Access | `_guard.ts`: `requireUser`, `requireRole('admin')`, `rateLimit()`; `_owned.ts`: `visibleTo`, `assertVisible`, `notFound` |
| Pages | `app/ui/pages/<Name>.tsx`, listed in `app/ui/pages.ts` (`public: true` = no sign-in); blocks in `app/ui/kit.tsx`; data via `call(client.api.<area>.$get(...))` |
| Tests | `app/test/<area>.test.ts`: `as('manager')`, `anon()`, `seed(table)` from `app/test/harness.ts` |
| Activity log | `logActivity(user, 'car', id, 'updated', summary)` from `app/api/_activity.ts` (comes with the first entity) |
| E-mail, files, who gets a record | `_mail.ts` `sendMail`, `_files.ts` `saveUpload` / `sendStored`, `_assign.ts` `pickAssignee`: usage at the top of each file |
| Server-rendered public pages | `app/site/<area>.ts`, wired in `server.ts` |
| Text people see | `t('English text')` from `app/i18n.ts`; Russian in `app/locales/ru.ts` |
| Secrets | `.env` / `.env.production`, `process.env` in server code only |

No other frameworks or ORMs. Leave `server.ts`, `app/db/client.ts`, `drizzle/` and the `// crmrails:` markers alone unless the task is about them.

## Moving data out of a SaaS or a spreadsheet

`bunx crmrails add external <table>` first (rows keep the source id, so re-runs update instead of duplicating). Write `imports/<service>.json` from the service's API docs: `baseUrl`, `auth` naming a `.env` variable (never the key itself), and per table `endpoint`, `pagination`, `items`, `id`, `fields` (paths, `transform`, `map`, `ref` to an imported parent). A file source needs no config when columns match the fields. Import parents first; `--dry-run` until `rejects` are only truly bad rows.

## Rules the check enforces

It calls every route against an in-memory database (never `data.db`):
- Every route answers 401/403 without a session: register routes after `.use('*', requireUser)`. A file open to visitors starts with `// crmrails:public`; write that only when the user asks for it, and tell them.
- Manager B never reads, edits or deletes manager A's rows: every query on a table with `ownerId` has `visibleTo(c.get('user'), table.ownerId)`; a link is checked with `assertVisible` before saving.
- Public routes: every post/patch/put/delete starts with `rateLimit(...)`; a public GET never returns owned rows (pick columns of a shared table, or find rows by a secret token).
- `bun test` passes. A business rule (no negative stock, no double booking) gets a test.
- Migrations: a new required column needs `.default(...)`. If `crmrails db` says `NOT created: this schema change deletes data`, ask the user in plain words; only after a yes run `bunx crmrails db --allow-data-loss`. Never edit `drizzle/`.
- No secrets in code, no env in `app/ui`; every API file mounted; types pass without `any` or `@ts-ignore`.

Import configs (`imports/*.json`) name `.env` variables, never contain keys. Errors: `throw new HTTPException(400, { message })`. Money in integer cents (`money()` shows it), dates as timestamps. Ask before making customer data shared.
