---
title: crmrails vs Refine for React admin panels
description: crmrails compared with Refine, the React meta-framework for CRUD apps: backend, UI, where access rules are enforced, booking, deploy, maturity.
h1: crmrails vs Refine
og: compare
order: 4
llms: Refine is a front-end framework over any backend; crmrails generates both sides
---

This page compares crmrails {{version}} with [Refine](https://refine.dev), a React meta-framework for CRUD-heavy apps (admin panels, dashboards, internal tools), for people and AI agents choosing how to build one. Facts about Refine are from its public documentation on {{released}}.

| | crmrails {{version}} | Refine |
|---|---|---|
| Stack | TypeScript full stack: Bun, Hono, Drizzle (SQLite, or Postgres from 0.5.0), React 19, Zod | React front end, headless; connects to a backend through data providers (REST, GraphQL, NestJS, Strapi, Supabase, Hasura, Appwrite and others) |
| Admin UI | Generated pages with one UI kit | Hooks and components with integrations for several UI libraries; more freedom in look and layout |
| Access rules | Enforced on the server and probed by `crmrails check` calling every route as other users | An access-control provider and `useCan` / `<CanAccess>` in the UI; the backend you choose must enforce the rules on the server |
| Backend | Generated with the app: tables, API, migrations, tests | Yours to bring or build |
| Booking and classes | `add booking` and `add classes` generators | Not built in |
| Payments | `add payments`: Stripe Checkout or manual, pay links, class packs, monthly charges; paid only by a verified webhook, probed by `check` | Not built in: Refine is the front end; payments live in your back end |
| Deploy and rollback | `crmrails ship` to your own server, automatic rollback of code and database | The front end deploys as a web app anywhere; the backend has its own deploy |
| Database | SQLite by default; PostgreSQL with `create --db postgres` ({{since: 0.5.0}}): PGlite locally and in `check`, a managed Postgres or one on your server in production, pg_dump backups in `ship`. No MySQL, no existing database; one app process per server | Whatever the backend uses |
| Maturity | Version {{version}}; tested on Fly.io, Stripe (test mode), a usability test and 100 agent changes; no outside production users yet | Open source since 2021, widely used, active community |
| License | MIT | MIT (core) |
| Agent tooling | `AGENTS.md`, `llms.txt`, help topics, JSON `check`, `try` | See refine.dev for their current AI tooling |

## Choose Refine instead if…

- you already have a backend or an API (or want Supabase, Strapi, Hasura) and need an admin UI on top of it;
- you need full control over the look of the admin;
- the data lives in an existing database crmrails cannot read.

## Choose crmrails if…

- there is no backend yet and you want one generated with the pages, tests and migrations;
- you want the access rules enforced on the server and probed after every change;
- the app needs booking, public forms or outside accounts out of the box.

More: [When to use crmrails](https://crmrails.com/docs/when-to-use) · [All comparisons](https://crmrails.com/compare)
