# Rights: app/rights.ts, the one table of who may do what

Every role (`ROLES` in `app/db/auth.ts`) and every kind of outside account has its lines here. Change rights only here, and only after the user said yes in plain words ("Olga may see every deal but not change them").

    export const RIGHTS = {
      admin: { '*': { rows: 'all', can: EVERYTHING } },
      manager: {
        deals: { rows: 'own', can: WORK },
        products: { rows: 'all', can: WORK },
      },
      support: {
        tickets: { rows: 'assigneeId', can: ['read', 'update'], shows: ['companies.name'] },
        deals: { rows: 'all', can: ['read'], hide: ['amountCents'] },
      },
    }

- `rows`: `own` (ownerId is the person), `all`, `none`, a column that links to users (`assigneeId`), or a rule you write in `ROW_RULES` (`app/api/_rights.ts`) for a team or a region: `myTeam: (user, table) => inArray(deals.ownerId, teamOf(user))`.
- `can`: `read`, `create`, `update`, `delete`, `export` (the list as a file), `reassign` (hand rows to another person). Lists: `EVERYTHING`, `WORK`, `ADD`, `LOOK`.
- `hide`: columns the role never gets. `allow('<table>')` drops them from the router's JSON and exports; a route elsewhere that shows the table leaves them out itself. A sum or a total of a hidden column is hidden too: `crmrails check` changes the column on the role's rows and fails when a GET answer moves with it; answer `null` for that number (`hiddenFields(c.req.raw)` from `./_rights`) or 403.
- `shows`: columns of linked tables the role sees through these rows by design (a ticket's assignee sees the customer's name); check does not flag them.
- Default deny: a role, an account kind or a table that is not listed gets nothing: 403 on its routes, no rows from `visibleTo`. A new table: managers get a line from `add entity`; other roles get nothing until you add one.
- `ACCOUNT_RIGHTS`: what each account kind (`add accounts`) sees: its record (`rows: 'id'`) and rows linked to it (`rows: '<link>'`), with `can` and `hide` as for roles; the account routes read it through `allowAccount('<table>')`.
- `OWNER_STAYS`: tables whose rows keep their owner when the row they belong to is handed to someone else (otherwise a handover or a transfer moves them too).
- `GLOBAL_UNIQUE`: columns unique across all owners on purpose (`'invoices.number'`); any other unique value is unique per owner.
- `ADMIN_ONLY`: routers only admins open (`'changes'`: the Changes page and its Undo, `crmrails help changes`); start such a router with `.use('*', requireRole('admin'))`. check calls each of their routes as every other role, account and visitor (`changes` also as an admin from another computer or organization). It also names tables only admins read (`'appErrors'`: the error log, `crmrails help problems`): check plants a row and fails when any route shows or changes it to anyone else.

In code: `.use('*', requireUser, allow('deals'))` on every router of a table (403 for what the role may not do); `visibleTo(user, deals.ownerId)` in every query (it reads `rows`); `can(user, 'deals', 'reassign')` for an action the method does not say. A role check by name (`user.role === 'lead'`) in a route is the old way: put it in the table.

The same rules hold for everything derived from rows, not only the rows themselves:
- a write that gives a row to another person needs reassign: `if (handsOver(user, 'tasks', data, before) && !can(user, 'tasks', 'reassign'))` → 403; so does a move of a row whose owner follows its parent (a referral to another patient) under another person's parent: `handsOver(user, 'referrals', { ...data, ...owner }, before)`, and a new one added there: `handsOver(user, 'referrals', { ...data, ownerId })`;
- a joined table keeps `visibleTo` in its join; `changesOf(before, row, '<table>')` leaves hidden columns out;
- unique values are per owner, unless listed in `GLOBAL_UNIQUE`.

`crmrails check` reads this file and calls every route as each role and account kind (`crmrails help check`). Apps made before it: `bunx crmrails upgrade` writes it from crmrails.json.
