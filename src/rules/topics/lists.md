# Lists: search, filters, pages

`GET /api/<plural>` of an entity made by `add entity` answers `{ rows, total }`: `rows` is one page, newest first; `total` counts every row that matches. All parameters are optional:

| Parameter | What it does |
|---|---|
| `limit`, `offset` | page size (default 50, at most 500) and how many rows to skip |
| `q` | a part of any text or email field (SQLite `LIKE`: case is ignored for Latin letters only; `%` and `_` in `q` are wildcards) |
| `<link>Id` | rows of one linked record, e.g. `?clientId=5` (also what the tab on the linked record's page uses) |
| `<enum or status field>` | one value, e.g. `?stage=won` |
| `<date field>From`, `<date field>To` | from and to that moment, both included, e.g. `?boughtOnFrom=2026-01-01&boughtOnTo=2026-03-31` |
| `addedFrom`, `addedTo` | when the row was added (`createdAt`), both included |
| `ownerId` | rows of one person (owned tables); it narrows the owner filter, never widens it: a manager asking for another's rows gets none |

The owner filter applies first: a manager's `total` counts only their rows.

Indexes: the owner, every link, every enum/status and date field. A `q` search with `LIKE '%…%'` reads the whole (owner-filtered) table; that is fine for tens of thousands of rows.

The list page has a search box, a select per enum/status/link, a from/to pair per date and for Added, an owner select shown to admins, and `Pager` from `app/ui/kit.tsx`. Saved views, bulk edit and a calendar: `crmrails help crm`. A link picker in a form loads the newest 500 rows of the linked table.

A filter of your own: add it to `listQuery` in `app/api/<plural>.ts` and to the `where` of the GET; the page passes it in `query: { ... }`.
