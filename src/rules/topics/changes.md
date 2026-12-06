# Changes: what a change did, in plain words, and undo

The person you work for rarely reads code. After every change, show them what `bunx crmrails changes --since last` prints, as it is, and ask about each line marked `!` before you go on.

    bunx crmrails changes --since last       # since the last snapshot (every generator takes one first)
    bunx crmrails changes                    # every change since the app was created, newest first (create takes the first snapshot)
    bunx crmrails changes --since 2026-12-05T10   # since an older snapshot (an id from .crmrails/snapshots, or its start; first)
    bunx crmrails changes --since main       # since a git commit, branch or tag in the history of HEAD (runs its app/rights.ts and schema)
    bunx crmrails changes --lang ru --json   # another language; items as JSON: group, risk, code, text

Reading a git commit runs its `app/rights.ts` and `app/db/schema.ts`, with your file access (only the values of `.env` and the environment are kept from them). So a commit outside the history of HEAD (another branch, someone else's) is refused; read those two files first, and only if you trust them add `--trust-ref`: it runs that commit's code with your file access (from an empty temporary folder, without `.env`).

It compares two models of the app (`crmrails status --json`) and says, in the app's language (en, ru, es, de, pt, fr), most important first:
- who may now see or change what: a role or an outside account that now sees a table, a field (`hide` dropped, or a new field of a table it reads), more rows, or may add, change, delete, download or hand over rows; visitors who now see a table; new roles and kinds of accounts;
- money: payments (one-time, packages, subscriptions, invoices), new amounts of money, payment keys in the settings;
- messages and scheduled work: reminders (to whom, when), jobs, channels, mail and SMS keys;
- public pages and forms: pages anyone opens, forms and webhooks that add rows, sign-in pages, pay links;
- deleted tables and fields, with their data;
- new tables and fields, and who sees them.

Marks: `!` check with the person (new access, deleted data), `*` money, messages, things open to anyone, `-` for information. Only names (tables, fields, roles, pages, keys of `.env`) appear, never rows or values.

## Undo

    bunx crmrails undo          # the last snapshot back: code and data together
    bunx crmrails undo --check  # only says whether it would refuse
    bunx crmrails undo --force  # also when data entered since would be lost (the database as it was is kept in .crmrails/undone/)
    bunx crmrails undo --code   # code only, the data stays

Every generator (`add …`) takes a snapshot first: the app's files and a copy of its database (SQLite: a copy of the file; Postgres: the PGlite folder packed, or `pg_dump` of a `postgres://` database). Before you edit by hand, run `bunx crmrails snapshot`. Undo compares the data now with the snapshot's and refuses, saying in plain words what would be lost ("Clients (2 added, 1 changed)"), when rows were added or changed since; ask the person, and only after a yes run `--force`. Sign-in sessions, logs and the outbox are not counted. The undo of an import compares with the data as the import left it: the rows it wrote are the change, rows entered or changed after it are not.

Limits: a snapshot lives on this computer only (`.crmrails/`, not in git or the deployed app); a `postgres://` database needs `pg_dump`, `pg_restore` and `psql`; uploaded files are not part of it; the deployed app goes back with `crmrails ship rollback`, not undo.

## The Changes page

Admins have a Changes page (`/#/changes`, `app/api/changes.ts`): every change since the app was created, in the same words, newest first (a step that changed nobody's access says what it added: a saved list, a total, a print form), and Undo for the latest one. crmrails writes the list to `.crmrails/changes.json` after every generator, `changes`, `snapshot` and `undo`; the page reads it under `bun run dev` and `bun run start` alike and has crmrails write it again when a file of `app/` is newer (a change by hand). Undo there runs `crmrails undo` without `--force`: only under `bun run dev` on the app's own database, never in production. The list and Undo answer only an admin on this computer (`localhost`, the page's own origin), never from another computer on the network; in an app with organizations, where anyone can sign up as an organization's admin, only an admin of the app's first organization (the one its first user made), and the page is not in the menu (open `/#/changes`). The router is in `ADMIN_ONLY` in `app/rights.ts`; `crmrails check` calls every route of it as a manager, every other role, every kind of account and a visitor, and as an admin from another computer, another host name, another site and another organization, and fails on any answer but 401, 403 or 404.

## Activity

The Activity log (with the first table) also says in plain words who invited whom and with which role, who accepted, whose role changed, who was removed (`app/api/users.ts`, `auth.ts`), payments recorded and refunded and invoice prices changed (`logEvent` in `app/api/_events.ts`; use it for events of your own). A part only some people may read (an amount, an e-mail) goes in as `onlyFor('payments.amountCents', full, without)`: each reader sees the words their own rights allow, whoever did it.

## crmrails status

`bunx crmrails status` is a short summary; `--json` is the model: `tables` (fields with type and label; `access` per role and `account:<kind>`: `rows`, `can`, `hide`), `roles`, `accounts`, `adminOnly`, `public` (`pages`, `writes`), `portal`, `messages`, `jobs`, `payments`, `invoices`, `integrations` (names of the `.env` keys set, per service; never values), `deploy` (target kind and domain). `"model": 1` changes only when a field changes meaning.
