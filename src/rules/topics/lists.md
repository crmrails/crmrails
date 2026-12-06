# Lists: search, filters, pages

`GET /api/<plural>` of an entity made by `add entity` answers `{ rows, total }`: `rows` is one page, newest first; `total` counts every row that matches. All parameters are optional:

| Parameter | What it does |
|---|---|
| `limit`, `offset` | page size (default 50, at most 500) and how many rows to skip |
| `q` | a part of any text or email field (SQLite `LIKE`: case is ignored for Latin letters only; `%` and `_` in `q` are wildcards) |
| `<link>Id` | rows of one linked record, e.g. `?clientId=5` (also what the tab on the linked record's page uses) |
| `<enum or status field>` | one value, e.g. `?stage=won` |
| `<date field>From`, `<date field>To` | from and to that moment, both included, e.g. `?boughtOnFrom=2026-01-01&boughtOnTo=2026-03-31` |
| `<date field>Before`, `<date field>After` | before / after that day: `today`, `today+7d`, `today-30d`, `week` (this Monday), `month`, `year` (their first day), `now` or `2026-05-01`; `?dueOnBefore=today` = yesterday and earlier |
| `<date field>Within` | today and the next days, `?dueOnWithin=7d` (also `2w`, `1mo`), or the last ones, `-30d`; `12h` counts from now |
| `overdue` | `?overdue=dueOn`: a date before today, a datetime before now |
| `addedFrom`, `addedTo` | when the row was added (`createdAt`), both included |
| `ownerId` | rows of one person (owned tables); it narrows the owner filter, never widens it: a manager asking for another's rows gets none |

The owner filter applies first: a manager's `total` counts only their rows.

Indexes: the owner, every link, every enum/status and date field. A `q` search with `LIKE '%…%'` reads the whole (owner-filtered) table; that is fine for tens of thousands of rows.

Days are taken in `APP_TZ` (UTC when unset); a date field (no time) is compared by its day. The helpers are in `app/api/_dates.ts` (`before`, `after`, `within`, `overdue`, `inPeriod`) for routes of your own.

On the pages a date field is its own day, never moved by a time zone: `date()` shows it and `<Input type="date">` (`DayInput` in `app/ui/kit.tsx`) takes it in the app's one format (`LOCALE`: 12/05/2026, 05.12.2026), with `'YYYY-MM-DD'` as the value. A moment is shown and typed in `APP_TZ` (`dateTime`, `toLocalInput`, `fromLocalInput`), whatever the viewer's computer says; `create` writes this computer's zone to `.env`, and `/api/health` passes it to the pages. After any `useAction` succeeds every `useQuery` on the screen loads again (`changed()`), so a list or record changed by a button never stays stale.

The list page has a search box, a select per enum/status/link, a select per date (before today, today, next 7 or 30 days, last 30 days) and a from/to pair, an owner select shown to admins, and `Pager` from `app/ui/kit.tsx`. Saved views, bulk edit and a calendar: `crmrails help crm`. A link picker in a form loads the newest 500 rows of the linked table.

A filter of your own: add it to `listQuery` in `app/api/<plural>.ts` and to the `where` of the GET; the page passes it in `query: { ... }`.

## Saved views: overdue, expiring, due this week

`add view` is the way to an overdue or expiring list (AGENTS.md has one line for it); several `--where` must all hold:

    bunx crmrails add view loans overdue --where 'dueOn<today' --where status=out
    bunx crmrails add view certificates expiring --where 'expiresOn>=today' --where 'expiresOn<=today+30d' --title 'Expiring in 30 days'
    bunx crmrails add view tasks thisWeek --where 'dueOn>=week' --where 'dueOn<week+1w'
    bunx crmrails add view members behind --where 'hoursThisYear<10'

Each writes `GET /api/<plural>/views/<name>` into `app/api/<plural>.ts`: the list's own route (owner filter, filters, pages, `{ rows, total }`) with `and(listWhere(…), <name>View())`; the conditions are in `<name>View`, a function so that today is taken on every call. A page `/#/<plural>/views/<name>` (linked from the list page) and `app/test/<plural>-view-<name>.test.ts`: a row that meets every condition is in it, a row that misses one is not, another manager's row is not.

- Ops `=`, `!=`, `<`, `<=`, `>`, `>=`; quote a `--where` with `<` or `>`. Every `--where` must hold.
- Dates: the words above; `dueOn<=today+7d` = up to that day included. A datetime: `callAt<now`.
- Enum and status: `stage=open`, `stage=open,review`, `stage!=closed`; bool `paid=false`; int and money (in units) `amount>1000`; text `city=Paris`; an optional field `returnedOn=none` (empty) or `!=none`.
- A total of the table (`crmrails help totals`): `hoursThisYear<10`, `balance>0`. The test seeds child rows for it; for a `calc:` total or one counted from a date of the row it does not, and says so.
- `check` calls the view as another manager with rows dated yesterday, a month ago, tomorrow and next month, like any route.
