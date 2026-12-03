# AGENTS.md — crmrails app (crmrails {{VERSION}})

This app is built on **crmrails**: fixed places for everything, typed end to end, checked by one command.
The person you work for usually does not read code. Talk to them about what the app does, not about files.

## Commands

| When | Run |
|---|---|
| Start the app | `bun run dev` → http://localhost:3000 (first registered account is admin) |
| **After every change** | `bunx crmrails check` — JSON; fix every item in `errors`, each has `file`, `line`, `fix` |
| After editing anything in `app/db/` | `bunx crmrails db` — creates the migration; it is applied on next start. Refuses changes that delete data (see rules) |
| Before a risky or large change | `bunx crmrails snapshot` |
| Change went wrong | `bunx crmrails undo` — restores the last snapshot (code only, not data) |
| Add a ready-made feature | `bunx crmrails packs`, then `bunx crmrails add <pack>` |

The task is done only when `crmrails check` returns `"ok": true`.

## Where things go

| What | Where | Notes |
|---|---|---|
| Database tables | `app/db/<area>.ts`, exported from `app/db/schema.ts` | Drizzle ORM, SQLite (`bun:sqlite`) |
| Server endpoints | `app/api/<area>.ts`, mounted in `app/api/index.ts` | Hono; one file per area |
| Access checks | `app/api/_guard.ts` | `requireUser`, `requireRole('admin')`, `c.get('user')`, `rateLimit(...)` |
| Pages | `app/ui/pages/<Name>.tsx`, registered in `app/ui/pages.ts` | React; shows in the nav automatically; `public: true` = open without sign-in |
| UI building blocks | `app/ui/kit.tsx` | `Button`, `Input`, `Select`, `Field`, `Card`, `Table`, `Badge`, `useQuery` |
| Calling the server from a page | `app/ui/api.ts` | `call(client.api.<area>.$get())` — fully typed |
| Secrets (API keys) | `.env` → `process.env.NAME`, **server code only** | never in `app/ui`, never in code |

Do not touch `server.ts`, `app/db/client.ts`, `drizzle/` or the `// crmrails:...` marker comments unless the task is about them.
Do not add other frameworks or ORMs (Next.js, Express, Prisma, Redux, axios…). Everything needed is already here.

## Recipe: add a new entity (e.g. "invoices")

1. `bunx crmrails snapshot`
2. `app/db/invoices.ts` — table with `id`, `ownerId` (references `users.id`), `createdAt`, plus fields. Copy the style of existing tables.
3. `app/db/schema.ts` — add `export * from './invoices'` above `// crmrails:schema`.
4. `bunx crmrails db`
5. `app/api/invoices.ts` — `export const invoiceRoutes = new Hono<Env>().use('*', requireUser)` with `.get` / `.post` / `.patch` / `.delete`. Validate input with `body(zodSchema)` / `query(zodSchema)` from `./_validate`. Chain the methods (`new Hono().get(...).post(...)`) — chaining is what gives the pages types.
6. `app/api/index.ts` — `import { invoiceRoutes } from './invoices'` above `// crmrails:imports`, `.route('/invoices', invoiceRoutes)` above `// crmrails:routes`.
7. `app/ui/pages/Invoices.tsx` and an entry in `app/ui/pages.ts` above `// crmrails:pages`.
8. `bunx crmrails check` until `"ok": true`.

## Recipe: something visitors use without signing in (form, booking, landing)

1. Page: `app/ui/pages/<Name>.tsx`, entry in `app/ui/pages.ts` with `public: true` → open at `/#/<path>` without sign-in and without the navigation. Do not call `useUser()` there.
2. Endpoint: a separate file `app/api/<area>.ts` starting with `// crmrails:public`, using `new Hono()` (no `requireUser`).
3. Every public `post` / `patch` / `put` / `delete` starts with `rateLimit({ max, windowSec })` from `./_guard`.
4. Return only what a stranger may see — never lists of records. Ask the user who should own what visitors create.
5. Behind nginx or Cloudflare set `TRUST_PROXY=1` so limits count real visitor IPs.

## Rules the check enforces

- **Every API file is protected.** It must use `requireUser` or `requireRole`. Only if the user explicitly wants a public endpoint, write `// crmrails:public` at the top of the file and say so to the user.
- **Public endpoints that change data are rate-limited** with `rateLimit(...)`.
- **Every API file is mounted** in `app/api/index.ts`.
- **No secrets in code, no env in the browser.**
- **Migrations never silently delete data.** If `crmrails db` says `NOT created: this schema change deletes data`, stop and ask the user in plain words ("this removes the field X and everything stored in it — ok?"). Only after a yes run `bunx crmrails db --allow-data-loss`. Never edit files in `drizzle/` by hand.
- **Types must pass.** Fix the cause; do not add `any`, `@ts-ignore` or `as unknown as`.

## Conventions

- Errors from endpoints: `throw new HTTPException(400, { message: '...' })`; success: `return c.json(data)`.
- Users see only what they may see: filter by `ownerId` for non-admins (see the CRM pack for the pattern).
- Keep pages simple: one page per task, a table plus a form is usually enough.
- Dates are stored as integers (`integer(..., { mode: 'timestamp' })`); money as integer cents.
- When unsure where something goes, it goes where the table above says.
