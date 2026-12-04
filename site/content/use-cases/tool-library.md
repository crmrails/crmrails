---
title: Tool library: public catalog and overdue loans — crmrails
description: A lending library for tools: a public catalog with what is available, at most 3 items out per member, an overdue list and an e-mail after the due date.
h1: Tool library: public catalog, limits and overdue loans
og: use-cases
order: 10
llms: add catalog (public list with availability), add total calc and --max (3 items out per member), add view (overdue loans), add reminder --after (an e-mail after the due date)
---

This page builds a lending library with crmrails {{version}}: a tool library, a library of things, a camera or equipment rental desk, a game library. Visitors browse a public catalog that shows how many copies are available; volunteers lend items to members; a member can have at most 3 items out; staff see an overdue list; members get an e-mail the day after the due date. It is for the people running such a library with an AI coding agent, and for the agent. The commands were run on {{released}}; the outputs are real and trimmed.

## The request

"A tool library for our neighbourhood: people see online which tools we have and whether one is free; we lend them to members, at most 3 at a time; we need a list of what is overdue, and members should get a reminder when they are late."

## Commands

```bash
npx crmrails create toollib && cd toollib
bunx crmrails add entity members name:text:required email:email
bunx crmrails add entity tools name:text:required category:enum:hand,power,garden notes:text copies:int:required --shared
bunx crmrails add entity loans tool:ref:tools:required member:ref:members:required dueOn:date:required status:status:out,returned
bunx crmrails add total tools.out count:loans --where status=out
bunx crmrails add total tools.available calc:copies-out
bunx crmrails add total members.out count:loans --where status=out --max 3
bunx crmrails add view loans overdue --where 'dueOn<today' --where status=out
bunx crmrails add reminder loans.dueOn --after 1d --to member --when status=out
bunx crmrails add catalog tools --fields category,available --path library --title 'Tool library'
bunx crmrails check
bunx crmrails try
```

What the last five printed (trimmed):

```text
added total tools.available = copies - out
  api    GET /api/tools and /api/tools/:id carry "available"; SQL: toolAvailable in app/db/totals.ts
added total members.out = count of loans where status = out; never above 3
  rule   POST, PATCH, DELETE /api/loans that leaves it outside answers 409 "out cannot go above 3"; checkTotals in app/api/loans.ts, one transaction
added view loans/overdue "Overdue": dueOn < today and status = out
  api    GET /api/loans/views/overdue takes the list's filters and pages and answers { rows, total }; owner filter kept; conditions: overdueView() in app/api/loans.ts
  pages  /#/loans/views/overdue (a link on /#/loans)
added reminder loans.dueOn+1d: an e-mail 1d after loans.dueOn (at 09:00 on that day) if it still matches then (up to 30 days late when the app was off) to its member's email, only when status=out
added a public catalog of tools: visitors see id, name, category, available; search by name
  api    GET /api/catalog/tools (?q= ?limit= ?offset=, answers { rows, total }) and /api/catalog/tools/:id; no sign-in, read-only, 120 a minute per IP
  pages  /#/library and /#/library/:id (public: no sign-in, no navigation)
  db     app/db/tools.ts: // crmrails:public-read and // crmrails:public-fields tools.id tools.name tools.category; check fails if a visitor gets another text column
  tell   the user: strangers can now read these tools at /#/library
```

## What you get

- **A public catalog** at `/#/library`: each tool's name, category and how many copies are available, with search and pages, no sign-in. Visitors never see `notes` or anything about loans or members; `check` plants a private value in every other text column of `tools` and fails if any public route returns it (a number column leaking is not detected, only text).
- **Availability** is `copies - out`, computed on every request from the loans that are still out.
- **At most 3 items out per member.** A fourth loan answers 409 `out cannot go above 3` and nothing is saved; a generated test checks exactly that.
- **Overdue loans** at `/#/loans/views/overdue`: due before today and still out, with the list's filters, search and export. Every loan list also filters by dates relative to today without a view (`?dueOnBefore=today`, `?dueOnWithin=7d` for "due this week", a select on the list page).
- **A late reminder**: the day after the due date at 09:00 (`APP_TZ`), an e-mail to the member while the loan is still out; once per loan and due date, and still sent up to 30 days late if the app was off.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":9,"routes":41,"seeded":["members","loans"],…,"creatorEdit":["tools"],…},"tests":{"ran":true,"files":10,"passed":37,"failed":0}}
```

```text
✓ members: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ tools: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B reads, B edits get 403; signed-out 401
✓ loans: A creates, lists (a page), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's members is A's; B gets 404, B cannot link to A's members; signed-out 401
✓ exports: 3 lists as CSV and Excel hold A's rows; signed-out 401
✓ view loans/overdue: the admin, A and B get { rows, total }; B never gets A's rows; signed-out 401
✓ catalog /#/library: a visitor reads the list and a record: id and name, category, available only
all passed
```

`check` calls the overdue view like any route, as another manager, with planted loans dated yesterday, a month ago, tomorrow and next month: a view that drops the owner filter fails it.

## What you have to tell the person

- Strangers can read the tool names, categories and availability at `/#/library`. Showing one more column (the notes, a deposit) means adding it to the catalog route and its `// crmrails:public-fields` line; ask first.
- Members and loans are owned: a volunteer (manager) sees the members and loans they registered, admins see all. If every volunteer should see every loan, say so to the agent before it builds.
- Without `MAIL_PROVIDER` and a Resend or Postmark key, late reminders stay in the `mail_outbox` table.

## Not generated

Refusing a loan when no copy is left: `available` is a calc total and has no bound, so lending a tool with 0 available is not refused; add the check in `POST /api/loans` (`app/api/loans.ts`) with a test, or keep one row per physical copy. Also not generated: member sign-in and reservations (members could get accounts with `add accounts member --record members --sees loans`, not built here), deposits and late fees (`add payments` takes money for a row, see [Monthly fees per family](https://crmrails.com/use-cases/memberships-and-fees)), barcodes. Catalogs are refused in `--tenants` apps.

## Recipes used

{{recipesFor_tool_library}}

Related: [Inventory](https://crmrails.com/use-cases/inventory) (stock that never goes negative) · [Internal tool with roles](https://crmrails.com/use-cases/internal-tool-with-roles)
