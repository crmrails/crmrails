---
title: crmrails vs Django admin for internal tools
description: crmrails compared with Django and its built-in admin: stack, staff UI, permissions vs probed rules, booking, deploy, databases, maturity, license.
h1: crmrails vs Django admin
og: compare
order: 3
llms: Django admin is the most mature generated admin; where each fits
---

This page compares crmrails {{version}} with [Django](https://www.djangoproject.com) and its built-in admin, for people and AI agents choosing how to build an internal tool or back office. Facts about Django are from its public documentation on {{released}}.

| | crmrails {{version}} | Django admin |
|---|---|---|
| Stack | TypeScript: Bun, Hono, Drizzle, React 19, Zod | Python: Django; the admin is generated from your models |
| Admin UI | Generated list and record pages, kanban, calendars, reports, public pages and a booking page | A mature staff UI for every model: lists, filters, search, inline editing, actions; meant for trusted staff, not customers |
| Access rules | Owner filter per row, roles, outside accounts; `crmrails check` calls every route as other users | Per-model permissions (add, change, delete, view) and groups; row-level rules by overriding `ModelAdmin` methods or with packages; you write the tests |
| Booking and classes | `add booking` and `add classes` generators | Not built in |
| Payments | `add payments`: Stripe Checkout or manual, pay links, class packs, monthly charges; paid only by a verified webhook, probed by `check` | Not built in; third-party packages (dj-stripe, for one) or your own Stripe integration |
| Customer-facing pages | Public forms, booking page, outside accounts with their own sign-in | You build them with Django views and templates |
| Deploy and rollback | `crmrails ship` to your own server, automatic rollback of code and database | Any WSGI/ASGI host; deploy and rollback are your setup; migrations can be reversed by hand |
| Database | SQLite by default; PostgreSQL with `create --db postgres` ({{since: 0.5.0}}): PGlite locally and in `check`, a managed Postgres or one on your server in production, pg_dump backups in `ship`. No MySQL, no existing database; one app process per server | PostgreSQL, MariaDB, MySQL, Oracle, SQLite |
| Maturity | Version {{version}}; tested on Fly.io, Stripe (test mode), a usability test and 100 agent changes; no outside production users yet | Released in 2005, maintained by the Django Software Foundation, very large ecosystem |
| License | MIT | BSD-3-Clause |
| Agent tooling | `AGENTS.md`, `llms.txt`, help topics, JSON `check`, `try` | Not part of Django itself; models know Django well from training data |

## Choose Django admin instead if…

- your team writes Python, or the tool sits next to an existing Python codebase (a Telegram bot, a data pipeline);
- staff are the only users and the generated admin is enough;
- you need MySQL, MariaDB, Oracle or a database that already exists, a long track record on Postgres, or long-term stability above all.

## Choose crmrails if…

- the app also faces customers: booking pages, forms on your website, portals with their own sign-in;
- you want row-level rules (each manager their own clients) generated and probed rather than hand-written;
- an AI agent builds it in TypeScript and should get a file, a line and a fix for each access error.

More: [When to use crmrails](https://crmrails.com/docs/when-to-use) · [All comparisons](https://crmrails.com/compare)
