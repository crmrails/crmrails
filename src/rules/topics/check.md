# What crmrails check does

One line of JSON; fix each item of `errors` (`file`, `line`, `fix`) until `"ok":true`. It runs types, the app's tests, static rules, and the route probe: the app's routers loaded in one process on an in-memory database, rows planted in every table, every route called.

The probe plants rows for manager A (each row's text carries a tag, `…deals.title-t12`) and calls every route as:
- nobody (401/403), a visitor (public routes: no staff rows, only `// crmrails:public-fields` columns), manager B (none of A's rows, also through joins, bulk edits, files and counts), another organization (`--tenants`), outside accounts (account B never gets account A's rows);
- a person of each role in `app/rights.ts`: a router answers 403 for what the role may not do; no answer carries a row or a hidden column the role may not see, in JSON, CSV, `.xlsx`, PDF (streams inflated), ZIP, timelines or the activity log; no call changes a row it may not change;
- account A: none of its hidden columns, no staff rows its kind is not given.
- a manager, every other role, every kind of account and a visitor on every route of a router in `ADMIN_ONLY` (`app/rights.ts`; the Changes page always, also as an admin from another computer, host name or site and the admin of another organization): anything but 401, 403 or 404 is an error, for reads and writes alike. A row planted in each table in `ADMIN_ONLY` (the error log) must not show or change on any route for them.

It also:
- compares every staff GET route without `:id` before and after A adds rows: a count that moves for someone who may not see them is a leak (dashboards, "at risk" lists);
- runs every route that sets `ownerId` (handover, transfer, bulk owner) as an admin on A's rows: rows that belong to a moved row (a required link: the quotes of a deal) must move too, or be listed in `OWNER_STAYS`;
- tries every route that takes an id on the rows of a total with `--min`/`--max` at its bound (delete, edit, another parent): it must stay inside;
- calls public routes with one row's e-mail, phone or number: the answer is about that row only;
- runs every job and reminder on the planted rows (and a deactivated user's, when `users` has a column like `disabledAt`): each message goes only to someone who may see every row it names; a message a route sends goes only to people of rows the caller may see;
- gives each role rows of its own: its lists and records must show them;
- with `add invoices`: compares manager B's document numbers before and after A makes documents (one sequence for everyone must be in `GLOBAL_UNIQUE`), puts a line of A's on B's own document, and runs each monthly invoice job on two customers' fees: each customer is mailed only their own;
- probes derived data, account flows and imports against the same rules (`crmrails help rights`).

A table the probe cannot plant a row in is an error: nothing would be checked on it. A role in `ROLES` that `app/rights.ts` does not list is an error.

When check says a role or account sees something it should (a support agent sees the customer's name), that is a decision for the user: ask, then write it in `app/rights.ts` (`shows`, `hide`, `rows`), never around the check.
