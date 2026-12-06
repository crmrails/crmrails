# The app's database: SQLite or Postgres

An app keeps its data in SQLite (`data.db`, the default) or in Postgres (`crmrails create <dir> --db postgres`; crmrails.json says `"db": "postgres"`). Every generator writes the same code for both: awaited Drizzle queries, `db.transaction(async (tx) => …)`, no SQL that only one of them reads.

## When to pick Postgres

- SQLite: one server, one app process, a backup is a file. Right for most CRMs, booking and inventory apps of one company.
- Postgres: the data must live in a managed database (Neon, Supabase, Railway, RDS), several app servers share it, other tools (BI, scripts) read it, or the company already runs Postgres.

## Connection

- `DATABASE_URL` in `.env` (here) and `.env.production` (the server): `postgres://user:password@host:5432/name`. Read in `app/db/client.ts` (node-postgres, a pool of connections). Never in code.
- Without `DATABASE_URL` the app uses `pglite:./data.pglite`: PGlite, Postgres compiled to WebAssembly, inside the app process, data in that folder. Nothing to install for local development. One process at a time per folder; not for production.
- `crmrails check`, `crmrails try` and `bun test` always run on an empty PGlite in memory (`pglite:memory`): no Docker, no database server. The probe plants rows and calls the routes as on SQLite; each migration is also replayed on a database that has rows.

## What is the same and what differs

- Tables are written with `pgTable` from `drizzle-orm/pg-core`: `serial('id').primaryKey()`, `text`, `integer`, `bigint(…, { mode: 'number' })` for money in cents, `boolean`, `timestamp(…, { withTimezone: true })`, `jsonb`. `crmrails check` fails on `drizzle-orm/sqlite-core` or `bun:sqlite` in a Postgres app (and the other way round).
- Queries: `const [row] = await db.select().from(t).where(…)`, `await db.insert(t).values(…).returning()`; there is no `.get()`, `.all()` or `.run()`. Search uses `ilike` (any case; SQLite's `like` ignores the case of Latin letters only).
- A sum in `sql\`…\`` comes back from Postgres as text: add `.mapWith(Number)` (`add total` and `add report` do).
- `db.transaction(async (tx) => …)` takes the app's write lock first (`pg_advisory_xact_lock`), on every server of the app: a check inside it (no double booking, the last seat, stock not below 0, credits) holds as on SQLite. Queries on `db` inside it run in the transaction too.
- A unique or foreign-key error: `uniqueViolation(e)` / `isForeignKeyError(e)` from `app/db/client.ts`, the same on both.

## Snapshots and undo

Each `add`, `import` and `crmrails snapshot` saves the code and the data: PGlite's folder packed (`tar`, about 5 MB), or a `pg_dump` of a `postgres://` database (only when `pg_dump` is installed; without it the snapshot holds the code only and says so). `crmrails undo` puts both back; the data it replaces is kept in `.crmrails/undone/<time>/`. Stop the app first: a PGlite folder copied while the app writes may be torn.

## Migrations

`bunx crmrails db` after editing `app/db/` writes a Postgres migration (drizzle-kit, `dialect: 'postgresql'`); the app applies it on start. The same rules as on SQLite: a new required column needs `.default(...)`, a migration that deletes data needs the user's yes.

## Deploy

- Put `DATABASE_URL=postgres://…` of a managed Postgres in `.env.production`, then `bunx crmrails ship init root@<ip> --domain <domain>` and `bunx crmrails ship`.
- Or Postgres on the same server: `bunx crmrails ship init root@<ip> --domain <domain> --with-postgres` installs it (Debian/Ubuntu), makes a database and a user named after the app, and keeps its `DATABASE_URL` in `shared/database.env` on the server (the password never leaves it).
- `ship init` installs `pg_dump` (postgresql-client). Before each deploy `ship` saves `backups/pre-<release>.dump` (pg_dump, custom format); a failed deploy restores it (the app's tables are dropped and loaded from the dump). A daily timer writes `backups/db-<time>.dump` (UTC: db-2026-01-31T1430Z.dump); `ship backup [--pull]` makes one now. `ship rollback --data` restores the dump from before the current release (ask the user first: data entered since is lost).
- Restore a backup by hand: `pg_restore --clean --if-exists --no-owner --dbname "$DATABASE_URL" backups/db-<time>.dump`.

## Moving an existing SQLite app to Postgres

`bunx crmrails db --to postgres [--url postgres://…]`:
1. reads every row of `data.db` through the app's tables into `.crmrails/move/rows.json` (`data.db` stays as it is);
2. makes the code a Postgres app (client, health, reports, backups, tests on PGlite; every `app/` file to `pgTable`/`ilike`), moves the SQLite migrations to `drizzle-sqlite/` and writes one Postgres migration;
3. writes the rows into `--url` (kept in `.env`), else `DATABASE_URL`, else PGlite in `./data.pglite`: parents first, in one transaction, ids continuing after the highest one. It refuses a database that already has rows.

A snapshot is taken first: `bunx crmrails undo --code` puts the SQLite code back. Then `bunx crmrails check` and `try`; on the server, `DATABASE_URL` in `.env.production` and `ship`. Apps with frozen packs stay on SQLite.
