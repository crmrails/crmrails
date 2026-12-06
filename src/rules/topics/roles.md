# Staff roles: technician, doctor, team lead

`admin` and `manager` are built in: admins see every row, managers their own. `add role` adds a role with rights per table, as lines in `app/rights.ts` (`crmrails help rights`).

    bunx crmrails add entity requests title:text:required flat:ref:flats:required assignee:ref:users status:status:new,done
    bunx crmrails add role technician --sees requests --by assignee --can requests:write --can flats:read:all
    bunx crmrails add role teamLead --can requests:read:all --can flats:read:all

- `--can <table>:read`: GET only; `:write`: also add, change, delete. Rows: the ones the person owns; `:all`: every row.
- `--sees <table> --by <field>`: the rows whose `<field>` (a `ref:users` field, e.g. `assignee:ref:users`) is the person. Read only, unless `--can <table>:write` too.
- Bookings (`add booking`): `--can appointments:write:all` is the front desk (every booking); `--can appointments:write` (or `--sees appointments`) gives the bookings of the resource row linked to the person's account (a rule in `ROW_RULES`; the resource needs a `user:ref:users` field). A person of any other role whose account no resource links to works on no booking.
- Every role opens Home and My account (password, phone code at sign-in); `/api/users/names` (ids and names of the team, for pickers) answers every signed-in person by design.
- A table the role is not given answers 403, and its pages leave the role's navigation. A table added later: 403 until you add it.
- An admin invites a person with the role from the Team page (`POST /api/users/invites` with `role`); they set their password from the link.

What it writes: `ROLES` in `app/db/auth.ts`; the role's lines in `RIGHTS` in `app/rights.ts`, where rights change later (and only there); `app/test/role-<name>.test.ts`. Every generated router starts `.use('*', requireUser, allow('<table>'))` (`app/api/_rights.ts`), and `visibleTo` asks `rowsOf` which rows a role sees. A hand-written router of a table does the same. A role added to `ROLES` by hand gets nothing until `app/rights.ts` lists it, and check says so.

`crmrails check` calls every staff route as each role: the router of a table the role has no right to (or an action it may not do) answers 401/403, and no route returns or changes a row outside the role's rows, shows a hidden column, or counts rows the role may not see (`crmrails help check`). A file field's routes follow the row: the role downloads a file exactly when it sees the row. `crmrails try` signs in as each role. In an app with organizations the rights apply inside the organization.
