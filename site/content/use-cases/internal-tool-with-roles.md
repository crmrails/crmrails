---
title: Internal tool with roles and assigned rows — crmrails
description: An internal tool with roles: technicians see only requests assigned to them, team leads read everything. Real crmrails commands and output.
h1: Internal tool with roles
og: use-cases
order: 6
llms: add role with --sees --by and --can, a status flow and kanban; what roles cannot do
---

This page builds an internal tool for a service team with crmrails {{version}}: sites and service requests with a status flow and a kanban board, a technician role that sees only the requests assigned to them, and a team-lead role that reads everything. It is for operations, facilities and field-service teams working with an AI coding agent, and for the agent. Commands were run on {{released}}; outputs are real and trimmed.

## The request

"An internal tool for our service desk: requests per site go new → in progress → done; a technician sees only the requests assigned to them; team leads see all of them but change nothing."

## Commands

```bash
npx crmrails create service-desk && cd service-desk
bunx crmrails add entity sites name:text:required address:text --shared
bunx crmrails add entity requests title:text:required site:ref:sites:required assignee:ref:users status:status:new,in_progress,done --flow new:in_progress/in_progress:done --kanban
bunx crmrails add role technician --sees requests --by assignee --can requests:write --can sites:read:all
bunx crmrails add role teamLead --can requests:read:all --can sites:read:all
bunx crmrails check
bunx crmrails try
```

```text
added role technician: requests read+write, rows where assigneeId is them; sites read, all rows
  team   an admin invites people with the role from the Team page (POST /api/users/invites with role: 'technician'); the role sees only the pages of its tables
added role teamLead: requests read, all rows; sites read, all rows
```

## What you get

Sites shared by everyone; requests with a status that can only move along the flow (a move outside it answers 409) and a kanban list. Admins invite people with a role from the Team page; each sets their password from a one-time link. A table a role is not given answers 403 and disappears from its navigation. Every app also has password reset, invites by e-mail and optional two-factor sign-in.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":7,"routes":32,"seeded":["requests"],…,"roles":["technician","teamLead"],…},"tests":{"ran":true,"files":5,"passed":25,"failed":0}}
```

```text
✓ requests: A creates, lists (a page, a search by title), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ role technician: signs in; sees only the rows assigned to it (requests by assigneeId); reads sites but its writes there get 403
✓ role teamLead: signs in; reads requests, sites but its writes there get 403
✓ exports: 2 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

`check` calls every staff route as each role and fails if a role reaches a table it was not given, or a row outside its rows.

## Not generated

Rights are per table and action, not per field or per status move (a technician who may move a request to "done" but not back is code by hand in `app/api/requests.ts`). No approval chains, no SLA timers, no e-mail per request (comments per record exist: `add comments`). A table added later answers 403 to the roles until you add it to `RIGHTS` in `app/db/roles.ts`. `allow()` missing from a hand-written router is not caught by `check`.

## Recipes used

{{recipesFor_internal_tool_with_roles}}

Related: [Client portal](https://crmrails.com/use-cases/client-portal) (people outside the company) · [Clinic booking](https://crmrails.com/use-cases/clinic-booking) (a role that is refused one table)
