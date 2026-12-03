## Organizations

Sign-up creates an organization and its admin; admins add people to their own organization.
- Every table has `orgId` (generators add it), set from `c.get('user').orgId`, never from the request body.
- `visibleTo(user, t.ownerId)` filters by organization, then owner; shared tables: `inOrg(user, t.orgId)` in every query.
- Public forms: `/#/<path>/<organization slug>`. Import: `--org <slug>`.
- Tests: `as('admin', { org: newOrg().id })` is another organization's admin.

The check calls every route as users of another organization: a row of the first in a response, or a change to it, fails; so does a table without `orgId`.
