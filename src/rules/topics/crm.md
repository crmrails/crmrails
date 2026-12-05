# A CRM people work in every day: tasks, calendar, saved views, bulk edit, comments

On top of entities made by `add entity`; each command writes plain files and tests, and `check` probes the access rules.

    bunx crmrails add tasks --on deals,contacts --remind 1h
    bunx crmrails add calendar deals.closeOn          (or --calendar closeOn on add entity)
    bunx crmrails add views deals contacts tasks
    bunx crmrails add bulk deals contacts tasks
    bunx crmrails add comments deals contacts

`create --example crm` runs these on companies, contacts and deals.

## Tasks

- `tasks` is an entity made with `--assign`: `title`, `due` (a moment), `status` open|done, a link to each `--on` table, `notes`. A task belongs to its assignee (`ownerId`): managers see the tasks assigned to them, admins all. Whoever adds one may give it to anyone on the team when their role has `reassign` on tasks (managers do; `ownerId` in the body, checked by `assertTeamMember` in `app/api/_team.ts`); after that only that person and admins see it, also on the record's tab.
- `/#/my-tasks` (`app/ui/pages/MyTasks.tsx`): open tasks of the signed-in person due by the end of today, overdue first: `GET /api/tasks?ownerId=<me>&status=open&dueTo=<end of today>`. Each `--on` record page gets a Tasks tab with a form (`TasksOfDeal` …); `/#/tasks-calendar` shows them by due.
- `--remind 1h` = `add reminder tasks.due --before 1h --to owner --when status=open`: an e-mail to the assignee (`crmrails help jobs`).
- `--assign` on any entity: the same picker and rule for its rows.

## Links to rows the user may not see

A row of yours can point at someone else's: a task given to you on its author's deal, a deal an admin moved to you whose contact stayed with its manager, an import. The API never lets you make such a link (`assertVisible`), but the row still exists, so every join to an owned table carries the filter too: `.leftJoin(contacts, and(eq(contacts.id, deals.contactId), visibleTo(user, contacts.ownerId)))` gives `contactName: null` instead of the other manager's contact. `check` plants manager B's row linked to manager A's rows directly in the database and fails when a list, export or record of B shows A's fields. A required link (`.notNull()`: a ticket or an order of one customer) is by design: the row belongs to that customer's record, and whoever it is assigned to sees whom it is for.

## Calendar

`add calendar <plural>.<date field>` writes `/#/<plural>-calendar` (`app/ui/pages/<Plural>Calendar.tsx`, `MonthCalendar` from `app/ui/Calendar.tsx`): one month from `GET /api/<plural>?<field>From=&<field>To=&limit=500`, so the list's owner filter applies. A `date` field counts in UTC days (it is stored at 00:00 UTC), a `datetime` in the viewer's time zone.

## Lists: filters and saved views

- Every list made by `add entity` takes `?addedFrom=&addedTo=` and, on owned tables, `?ownerId=` (it narrows, never widens: a manager still sees only their rows). The page shows Added from/to, and an owner picker to admins.
- `add views <plural>...`: a views picker above the filters. `GET /api/views?page=<plural>`, `POST /api/views { page, name, filters }` (the same name replaces the filters), `DELETE /api/views/:id`. Views are personal: queries keep `ownerId = the user`, admins included (`app/api/views.ts`).

## Bulk edit

- `add bulk <plural>...`: checkboxes on the list page (`BulkBar` from `app/ui/BulkBar.tsx`) and `POST /api/<plural>/bulk` with `{ ids, set: { <status>, ownerId } }` or `{ ids, delete: true }`, in one transaction. Every id must be a row the user may change (`visibleTo`, or `editable` on a shared table), or the whole batch answers 404 (403 for a shared row someone else added) and nothing changes. Status moves follow `--flow` (409); only admins set `ownerId`; rows whose owner comes from it (`ownerFrom`) move along. Each change is logged.
- `check` calls every route ending in `/bulk` as manager B with manager A's ids (delete, a new owner, each enum value, an edited text) and fails when one of A's rows changes. A bulk route written by hand takes the same body and the same filter.

## Comments and history

- `add comments <plural>...`: table `<singular>Comments` (`app/db/dealComments.ts`: `body`, `createdBy` = the author, deleted with the record) and routes in the entity's API: `GET /:id/timeline` (the comments and every activity-log entry of the record, by anyone), `POST /:id/comments { body }`, `DELETE /:id/comments/:commentId` (its author or an admin). Each checks first that the user may see the record (404). The record page's History tab becomes Comments and history (`Timeline` from `app/ui/Timeline.tsx`).
- The activity log: `logActivity(user, 'car', id, 'updated', summary)` from `app/api/_activity.ts` (it comes with the first entity) after a change your own route makes; it shows in the record's history.
- Edits are logged with what changed: `changesOf(before, row)` from `app/api/_activity.ts` gives "stage lead → won, amount 100.00 → 250.00".
- `// crmrails:comments: dealComments.dealId` in app/db tells `check` whose rows they are: it plants a comment on manager A's deal and fails when manager B gets it.

## Moving from HubSpot, Pipedrive, Salesforce or Zoho CRM

- Users first (invites), then companies, contacts, deals: each row keeps its owner through `"ownerId": { "path": "responsible_user_id", "usersFrom": … }` (`crmrails help import`).
- Tasks: `bunx crmrails import tasks imports/pipedrive.json` with `title`, `due` (`"transform": "date"`), `status` (`"map": { "true": "done", "false": "open" }`), `dealId` (`{ "ref": "deals", "path": "deal_id" }`) and `ownerId` mapped the same way: the assignee.
- Comments: `bunx crmrails import dealComments …` with `body`, `dealId` (`ref`; `"forEach": "deals"` when the source lists them per deal), `createdAt` (`"transform": "date"`) and the author in `createdBy` (`"users"` or `"usersFrom"`, as for an owner; unmapped authors fall back to `--owner`). `import --init hubspot|pipedrive` copies configs that have both.
