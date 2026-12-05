# Accounts for people outside the company

Residents, dealers, customers, students: they sign in to a small cabinet of their own and see only rows linked to one record.

    bunx crmrails add entity flats number:text:required
    bunx crmrails add entity requests title:text:required flat:ref:flats:required status:status:new,done
    bunx crmrails add accounts resident --record flats --sees requests --create requests

    bunx crmrails add entity dealers name:text:required
    bunx crmrails add entity items name:text:required qty:int --shared
    bunx crmrails add entity orders qty:int:required dealer:ref:dealers:required item:ref:items:required
    bunx crmrails add accounts dealer --record dealers --sees orders --create orders --reads items

- `--record <table>`: each account belongs to one row of it; several accounts may share a row.
- `--sees <table> [--by <link>]`: rows whose link to the record is theirs. `--create <table>`: they add rows too; the server sets the link (their record) and the owner (the record's owner), never the body.
- `--reads <table>`: a `--shared` table, every row, read-only (stock, a price list). Owned tables are refused.
- Sign-in: staff invite from the "<Kind> access" tab of the record page (a link, e-mailed and shown once, works once, 7 days). `--signup`: anyone may sign up; a new record is made from their name.
- Forgot password: "Forgot your password?" on their sign-in page calls `POST /api/<kind>-auth/forgot { email }` (the same answer for any address); an account gets a link to `/#/<kind>/join/<token>` (30 minutes, once) that sets a new password and ends its other sessions. A staff invite to an e-mail that already has an account answers 409 when it is opened: they sign in, or use "Forgot your password?". Passwords go through `hashPassword` / `verifyPassword` from `app/api/_password.ts`.

Separate from staff: their own tables (`<kind>Accounts`, sessions, invites), cookie `<kind>_sid`, guard `requireAccount` in `app/api/_<kind>.ts`. Their routes are `app/api/<kind>.ts`, first line `// crmrails:account <kind>`, every table through `.use('/<table>/*', allowAccount('<table>'))` (what `ACCOUNT_RIGHTS` gives them, without its `hide` columns), every query `mine(c.get('account'), <table>.<link>)`; the `*Fields` objects there are what they see of a row. Pages: `/#/<kind>/<table>`, shell `app/ui/<Kind>Shell.tsx`.

`crmrails check`: account B never reads, changes or adds to the rows of account A's record; staff routes answer 401 to accounts, account routes to staff and to other kinds; manager B cannot invite to manager A's record. `crmrails try` invites two accounts of each kind and uses them.

Their first page, `/#/<kind>/summary` (`GET /api/<kind>/summary`), shows their own record: its name and its totals (`crmrails help totals`: balance owed, hours this year); `add total` on the record table adds a line there. `crmrails check` fails if account B gets account A's record from it.

File fields of a table they see (`crmrails help files`): `GET /api/<kind>/<table>/:id/<field>` sends the file of their own rows only; the cabinet links to it. Accounts do not upload.

Not generated: apps with organizations (refused); uploads by accounts; rows two links away (the lines of an order): a route by hand that filters the parent with `mine()`. Rows an account adds are not in the activity log.
