# Changelog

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
