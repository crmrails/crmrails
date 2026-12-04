---
title: crmrails generators: tables, booking, forms, roles, reports
description: Every crmrails generator and what it writes: add entity, total, view, catalog, booking, classes, payments, form, role, accounts, report, reminder, job.
h1: Generators
order: 30
llms: one table of every generator and what it builds
---

Generators are how an app is built with crmrails {{version}}: one command per table, form, booking page, timetable, payment or report, each writing plain TypeScript into your project. This page is for developers and AI agents choosing a command; the exact options are in the [CLI reference](https://crmrails.com/docs/cli). {{unreleasedNote}}

{{readme: Generators}}

## After a generator

1. Read what it printed: routes, JSON fields (`*` = required), pages, files, and where business rules go.
2. Run `bunx crmrails check`; fix each error until `"ok":true`.
3. Before finishing, `bunx crmrails try`.
4. Every generator took a snapshot first: `bunx crmrails undo` restores code and the local database, `undo --code` keeps the data.

Recipes by topic: [booking](https://crmrails.com/docs/recipes/booking), [classes](https://crmrails.com/docs/recipes/classes), [payments](https://crmrails.com/docs/recipes/payments), [lists and views](https://crmrails.com/docs/recipes/lists), [public catalogs](https://crmrails.com/docs/recipes/public), [roles](https://crmrails.com/docs/recipes/roles), [accounts](https://crmrails.com/docs/recipes/accounts), [totals](https://crmrails.com/docs/recipes/totals), [reports](https://crmrails.com/docs/recipes/reports), [leads](https://crmrails.com/docs/recipes/leads), [import](https://crmrails.com/docs/recipes/import), [jobs](https://crmrails.com/docs/recipes/jobs), [database](https://crmrails.com/docs/recipes/database) and [theme](https://crmrails.com/docs/recipes/theme) (both 0.5.0), and [all {{recipeCount}}](https://crmrails.com/docs/recipes).
