# Organizations (apps made with --tenants)

Sign-up (`POST /api/auth/signup`) creates an organization and its admin; admins add people to their own organization only.

- Every table has `orgId` (generators add it), set from `c.get('user').orgId`, never from the request body.
- Owned tables: `visibleTo(user, t.ownerId)` filters by organization, then owner. Shared tables: `inOrg(user, t.orgId)` in every query, reads and writes. Links: `assertVisible` before saving.
- A table written by hand gets `orgId: integer('org_id').notNull().references(() => organizations.id)` (import `organizations` from `./auth`).
- Public forms: `/#/<path>/<organization slug>`, `POST /api/forms/<path>/<slug>`; an unknown slug answers 404.
- Import: `bunx crmrails import <table> <source> --org <slug>` (or `--owner <email>`).
- Tests: `as('admin', { org: newOrg().id })` from `./harness` is the admin of another organization.

The check seeds organization A in every table and calls every route as an admin and a manager of organization B: a row of A in a response, or a change to one, fails; so does a table without `orgId`. A public GET that hands a shared table to a visitor fails as in any app. `crmrails try` signs up two organizations.

`add total` works as in any app (children are linked inside one organization). `add form` offers links only from rows of the form's organization. `add booking` is refused in an app with organizations: write bookings by hand with `orgId` on every table.
