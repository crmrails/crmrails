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
- **CRM** — companies, contacts, deals kanban (drag and drop), activity log, CSV import/export (`,` or `;`, quotes, Cyrillic, formula-safe export).
- **Public pages** — `public: true` opens a page to visitors without sign-in (forms, booking). The CRM ships a web form that turns visitors into leads.
- **Ownership by default** — managers see only their own records, admins see everything; linking to a record you can't see is rejected.
- **Typed end to end** — change a database column and the page that shows it fails the check. No hand-written fetch code.
- **Guard rails the agent can't switch off**
  - every API file must have an access check (or say `// crmrails:public`), and public endpoints that change data must be rate-limited;
  - no secrets in code, no environment variables in browser code;
  - a migration that deletes data is not created unless the user approves (`--allow-data-loss`), and the server refuses unapproved ones.
- **Undo** — `crmrails snapshot` / `crmrails undo` for code.

## When to use it — and when not

Use it for: CRMs, client databases, sales pipelines, admin panels, internal tools — apps with users, roles, tables and forms — plus the pages clients use without an account (request forms, booking).

Don't use it for: marketing sites and blogs that need SEO (a `site` pack is planned), mobile apps, games, heavy real-time collaboration, or when the team already has a stack.

## Stack

Plain, well-known code — nothing to learn for you or for the model:
[Bun](https://bun.sh) · [Hono](https://hono.dev) (API + typed RPC client) · [Drizzle ORM](https://orm.drizzle.team) · SQLite · React 19 · Zod · TypeScript 7.
The generated code lives in your project and is yours.

## Commands

| Command | What it does |
|---|---|
| `crmrails create <dir> [--bare]` | New app with login + CRM (`--bare`: login only) |
| `crmrails add <pack>` / `crmrails packs` | Add a ready-made feature |
| `crmrails db [--allow-data-loss]` | Create a migration after changing `app/db/` |
| `crmrails check [--pretty]` | Types, access rules, secrets, migrations — JSON for agents |
| `crmrails snapshot` / `crmrails undo` | Save / restore the code |

## App layout

```
app/
  db/        tables (Drizzle)           → schema.ts exports them all
  api/       endpoints (Hono), one file per area, mounted in index.ts
  ui/        pages (React), registered in pages.ts; kit.tsx = UI blocks
drizzle/     migrations (generated)
AGENTS.md    rules for AI agents (generated + your project notes)
```

## For AI agents

Read the app's `AGENTS.md`. Run `bunx crmrails check` after every change; the task is done when it returns `"ok": true`. Full docs in one file: [`llms.txt`](llms.txt).

## Develop crmrails itself

```bash
node scripts/smoke.mjs   # creates an app, checks it, runs it, tests roles, CSV and the migration guard
```

## Roadmap

- **Benchmark**: 20 CRM tasks, an agent with crmrails vs. from scratch — tokens, time, success rate, security defects. Published with the script to reproduce it.
- Packs: `realtime` (live updates), `site`, `email`, `files`, `payments`, `deploy`.
- Claude Code plugin and MCP server.

## License

MIT
