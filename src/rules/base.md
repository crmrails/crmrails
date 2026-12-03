# AGENTS.md — crmrails app (crmrails {{VERSION}})

This app is built on **crmrails**: fixed places for everything, typed end to end, checked by one command.
The person you work for usually does not read code. Talk to them about what the app does, not about files.

## Commands

| When | Run |
|---|---|
| Start the app | `bun run dev` → http://localhost:3000 (first registered account is admin) |
| **After every change** | `bunx crmrails check` — JSON; fix every item in `errors`, each has `file`, `line`, `fix` |
| After editing anything in `app/db/` | `bunx crmrails db` — creates the migration; it is applied on next start. Refuses changes that delete data and required columns without a default (see rules) |
| A migration not applied yet is wrong | fix `app/db`, then `bunx crmrails db --redo` |
| New kind of record (table + API + pages) | `bunx crmrails add entity <plural> field:type[!] ... [--parent <table>] [--shared]` |
| Before a risky or large change | `bunx crmrails snapshot` |
| Change went wrong | `bunx crmrails undo` — restores code and the local database to the last snapshot (`--code` keeps data) |
| Add a ready-made feature | `bunx crmrails packs`, then `bunx crmrails add <pack>` |
| Data from a spreadsheet or another service | `bunx crmrails import <table> <file or imports/<service>.json> --dry-run`, then without `--dry-run` (recipe below) |
| Put the app online / update it | `bunx crmrails ship` — runs check, deploys, checks the live app, rolls code and data back by itself if anything fails. First time: `bunx crmrails ship init root@<ip> --domain <domain>` (the user gives the server and adds an SSH key) |
| Live data must go back | `bunx crmrails ship rollback --data` loses everything entered since the deploy — ask the user first |

The task is done only when `crmrails check` returns `"ok": true`.

## Where things go

| What | Where | Notes |
|---|---|---|
| Database tables | `app/db/<area>.ts`, exported from `app/db/schema.ts` | Drizzle ORM, SQLite (`bun:sqlite`) |
| Server endpoints | `app/api/<area>.ts`, mounted in `app/api/index.ts` | Hono; one file per area |
| Access checks | `app/api/_guard.ts` | `requireUser`, `requireRole('admin')`, `c.get('user')`, `rateLimit(...)` |
| Who sees which rows | `app/api/_owned.ts` | `visibleTo(user, table.ownerId)`, `assertVisible(user, table, id, 'what')`, `notFound('what')` |
| Server-rendered public pages (for search engines) | `app/site/<area>.ts`, wired in `server.ts` at `// crmrails:server-routes` | Hono + `html` from `hono/html` (escapes values); the check calls them as a visitor |
| Pages | `app/ui/pages/<Name>.tsx`, registered in `app/ui/pages.ts` | React; shows in the nav automatically; `public: true` = open without sign-in; `/x/:id` = record page |
| UI building blocks | `app/ui/kit.tsx` | `Button`, `Input`, `Select`, `Field`, `Card`, `Table`, `Badge`, `DetailList`, `Tabs`, `link`, `useQuery` |
| Tests | `app/test/<area>.test.ts` | `bun:test` + `as('manager')` / `anon()` from `app/test/harness.ts`; in-memory database |
| Calling the server from a page | `app/ui/api.ts` | `call(client.api.<area>.$get())` — fully typed |
| Who gets a record nobody on the team created | `app/api/_assign.ts` | `pickAssignee('first-admin' \| 'round-robin' \| 'contact-owner', { ownerColumn, openWhere })` |
| Sending e-mail | `app/api/_mail.ts` → table `mailOutbox` | `sendMail({ to, subject, text })`; stored, then sent with `MAIL_PROVIDER` (resend, postmark); tests and dev without a provider only log |
| Uploaded files | `app/api/_files.ts` | `saveUpload(file, { area, maxBytes, types })`, `sendStored(c, path, { name, mime })`; stored under `UPLOADS_DIR` |
| Secrets (API keys) | `.env` → `process.env.NAME`, **server code only** | never in `app/ui`, never in code |
| Text people see | `t('English text')` from `app/i18n.ts`; translations in `app/locales/ru.ts` | the check lists missing ones in `warnings` |

Do not touch `server.ts`, `app/db/client.ts`, `drizzle/` or the `// crmrails:...` marker comments unless the task is about them.
Do not add other frameworks or ORMs (Next.js, Express, Prisma, Redux, axios…). Everything needed is already here.

## Recipe: add a new entity (e.g. "invoices")

Fastest: `bunx crmrails add entity invoices number:text! amount:money due:date paid:bool --parent companies` writes the table, the endpoints (owner filter, link check, activity log), a list page and a record page, wires them in and creates the migration. Field types: `text`, `int`, `money` (stored as `<name>Cents`), `date`, `datetime` (day and time), `bool`, `enum(a|b|c)`; `!` = required, `,unique` = no duplicates (409; per owner unless `--shared`), `=Label` = what people see; `--ledger` = add-only rows (no edit/delete, amounts above zero); rows under an owned `--parent` belong to the parent's owner. It also writes `app/test/<plural>.test.ts` — add the business rules there. `--parent <table>` links each row to a parent row (deleting a parent that still has rows is refused), `--shared` makes rows visible to everyone (see Shared data). Then adjust the generated files. By hand:

1. `bunx crmrails snapshot`
2. `app/db/invoices.ts` — table with `id`, `ownerId` (references `users.id`; `createdBy` for shared data), `createdAt`, plus fields. A link to a parent row: `.references(() => parent.id, { onDelete: 'restrict' })`. Copy the style of existing tables.
3. `app/db/schema.ts` — add `export * from './invoices'` above `// crmrails:schema`.
4. `bunx crmrails db`
5. `app/api/invoices.ts` — `export const invoiceRoutes = new Hono<Env>().use('*', requireUser)` with `.get` / `.post` / `.patch` / `.delete`, each query with `visibleTo`. Validate input with `body(zodSchema)` / `query(zodSchema)` from `./_validate`. Chain the methods (`new Hono().get(...).post(...)`) — chaining is what gives the pages types.
6. `app/api/index.ts` — `import { invoiceRoutes } from './invoices'` above `// crmrails:imports`, `.route('/invoices', invoiceRoutes)` above `// crmrails:routes`.
7. `app/ui/pages/Invoices.tsx` and an entry in `app/ui/pages.ts` above `// crmrails:pages`.
8. `bunx crmrails check` until `"ok": true`.

A business rule (no negative stock, no double booking) gets a test in `app/test/<area>.test.ts`; check runs it.

## Recipe: a record page (e.g. one invoice with its lines)

1. `app/ui/pages/InvoiceCard.tsx`; in `app/ui/pages.ts`: `{ path: '/invoices/:id', title: 'Invoice', component: InvoiceCard }`. Pages with `:` never show in the nav.
2. In the page: `const { id } = useParams<{ id: string }>()` from `../App`; load with `client.api.invoices[':id'].$get({ param: { id } })`.
3. Show fields with `DetailList`, related records with `Tabs` and a list endpoint filtered by the parent (`?invoiceId=`).
4. Link to it from the list: `<a href={link('/invoices/:id', { id: row.id })}>`.
5. The endpoint `GET /:id` filters with `visibleTo` and answers 404 otherwise. Put `/:id` routes after fixed paths like `/export.csv`.

## Recipe: photos or documents on a record (e.g. photos of a car)

1. A table `carPhotos` with `carId` (references `cars.id`, `onDelete: 'cascade'`), `name`, `mime`, `size`, `path`. `bunx crmrails db`.
2. Upload: `.post('/:id/photos', async (c) => { ... })` — first load the car with `visibleTo` (404 otherwise), then `const form = await c.req.parseBody(); const stored = await saveUpload(form.file as File, { area: 'cars', maxBytes: 5 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'image/webp'] })` and insert the row.
3. Download: `.get('/:id/photos/:photoId', ...)` — load the car with `visibleTo`, then the photo by id **and** `carId`, then `return sendStored(c, photo.path, { name: photo.name, mime: photo.mime, inline: true })`.
4. In the page: `<img src={`/api/cars/${id}/photos/${p.id}`} />`; upload with `call(client.api.cars[':id'].photos.$post({ param: { id } }, { init: { body: formData } }))`.

The file type is decided by the file's first bytes, never by its name. Never serve `uploads/` as static files.

## Recipe: move data out of a SaaS (or a spreadsheet)

1. `bunx crmrails add external <table>...` for each table you fill (`add entity ... --external` for new ones): rows keep the source's id, so a second import updates them instead of adding them again.
2. From the service's API docs write `imports/<service>.json`: `baseUrl`; `auth` (`{ "type": "bearer", "env": "NAME" }`; `header`/`query` also take `"name"`, `basic` takes `userEnv` + `passwordEnv`; the user puts the key in `.env`, never in the config); per table `endpoint`, `items` (path to the list in the answer), `pagination` (`{ "style": "page" | "offset" | "cursor" | "link", "param", "sizeParam", "size", "next" }`, `"next": "header"` = Link header), `id`, `fields`. A field is a path (`org.name`, `emails.0.value`) or `{ "path", "transform": "trim|lower|upper|number|int|cents|date|bool|digits|first|join", "map": { "open": "lead" }, "default" }`, `{ "template": "{first} {last}" }`, `{ "value": 1 }`; a link is `{ "ref": "companies", "path": "org_id" }` (found by the id that company was imported with). Optional: `rateLimit: { "perSecond" }`, `retry: { "times", "baseMs" }`, `query`, `headers`.
3. A file: `"file": "data/x.xlsx"` (`"sheet"`, `"items"` for JSON) instead of `baseUrl`; columns named like the fields need no config: `bunx crmrails import contacts people.csv --id Email`.
4. Import parents first (companies → contacts → deals). `--dry-run` first: fix the mapping until `rejects` are rows that are really bad, then run without it.
5. Run again after a stop: it continues from the saved page. `bunx crmrails undo` reverts the last import. Full report: `.crmrails/imports/`.

## Shared data

A table without `ownerId` is shared: every signed-in user sees all its rows, and the ownership check skips it. Use `createdBy` instead of `ownerId` when everyone on the team must see the rows (stock, assets, price lists); editing and deleting stay with the creator or an admin (`crmrails add entity ... --shared` writes that rule). Ask the user before making customer data shared.
A shared table can be the parent of owned rows (items → moves, services → bookings); the check handles it.

## Tests

`bun test` runs `app/**/*.test.ts` against an empty in-memory database (`bunfig.toml` → `app/test/setup.ts`; `data.db` is never touched).

```ts
import { expect, test } from 'bun:test'
import { anon, as } from './harness'

test('stock never goes negative', async () => {
  const mgr = as('manager')
  const item = (await mgr.request('POST', '/items', { name: 'Bolt', stock: 1 })).body
  expect((await mgr.request('POST', `/items/${item.id}/take`, { qty: 2 })).status).toBe(400)
  expect((await anon().request('GET', '/items')).status).toBe(401)
})
```

## Recipe: something visitors use without signing in (form, booking, landing)

1. Page: `app/ui/pages/<Name>.tsx`, entry in `app/ui/pages.ts` with `public: true` → open at `/#/<path>` without sign-in and without the navigation. Do not call `useUser()` there.
2. Endpoint: a separate file `app/api/<area>.ts` starting with `// crmrails:public`, using `new Hono()` (no `requireUser`).
3. Every public `post` / `patch` / `put` / `delete` starts with `rateLimit({ max, windowSec })` from `./_guard`.
4. The check calls every public GET route as a visitor and fails if any manager-owned row comes back; return explicit columns from shared tables, or rows found by a secret token. Ask the user who should own what visitors create.
5. Behind nginx or Cloudflare set `TRUST_PROXY=1` so limits count real visitor IPs.

## Rules the check enforces

`crmrails check` loads the API in bun against an empty in-memory database and calls every route (the probe). It never touches `data.db`, but handlers really run. `fetch` is blocked during the probe (a blocked call shows up in `warnings`); other side effects (writing files, `Bun.spawn`) are not blocked, so skip them when `NODE_ENV` is `test`.

- **Every route is protected.** Each route of a file without `// crmrails:public` must answer 401/403 without a session. Register routes after `.use('*', requireUser)` (or `requireRole('admin')`); a route above that line, or a file that only mentions requireUser in a comment, fails. Only if the user explicitly wants a public endpoint, write `// crmrails:public` on the first line of the file and say so to the user.
- **Managers never see each other's rows.** For every table with `ownerId` the probe inserts a row owned by manager A (parents it needs from shared tables get neutral text and do not count as leaks), then calls every GET route as manager B (lists as they are, `/:id` with that row's id) and PATCH/DELETE `/:id`. A's row in B's response, or a 2xx from B's PATCH/DELETE, fails. Fix: `visibleTo(c.get('user'), table.ownerId)` in that query; the `fix` names the table whose row leaked. The probe sends a minimal body; a PATCH that rejects it as invalid is not tested.
- **Tests pass.** When `app/` has `*.test.ts` files, check runs `bun test`; each failing test is an error with its file and line.
- **Public endpoints that change data are rate-limited** with `rateLimit(...)`.
- **Every API file is mounted** in `app/api/index.ts`.
- **No secrets in code, no env in the browser.** Import configs (`imports/*.json`) hold no keys, tokens or passwords; they name the `.env` variable.
- **Public GET routes return no owned rows.** Files marked `// crmrails:public` (and server-rendered pages in `app/site/*.ts`) are called without a session; a manager's row in the answer fails (`check: "ownership"`).
- **Migrations must work on existing data:** check replays each migration on a database that already has rows. A new required column needs `.default(...)`. If a migration is wrong and not applied yet, fix app/db and run `bunx crmrails db --redo`.
- **Migrations never silently delete data.** If `crmrails db` says `NOT created: this schema change deletes data`, stop and ask the user in plain words ("this removes the field X and everything stored in it — ok?"). Only after a yes run `bunx crmrails db --allow-data-loss`. Never edit files in `drizzle/` by hand.
- **Types must pass.** Fix the cause; do not add `any`, `@ts-ignore` or `as unknown as`.

## Conventions

- Errors from endpoints: `throw new HTTPException(400, { message: '...' })`; success: `return c.json(data)`.
- Users see only what they may see: every query on a table with `ownerId` uses `visibleTo(user, table.ownerId)` from `app/api/_owned.ts`; links to other records are checked with `assertVisible` before saving.
- Keep pages simple: one page per task, a table plus a form is usually enough.
- Dates are stored as integers (`integer(..., { mode: 'timestamp' })`); money as integer cents.
- When unsure where something goes, it goes where the table above says.
- Secrets for the server go in `.env.production` (never in code); ship uploads it and never prints it.
