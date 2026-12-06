---
title: crmrails vs Next.js + Supabase for business apps
description: crmrails compared with Next.js and Supabase: stack, admin UI, row-level security vs probed rules, booking, hosting, Postgres, maturity, agent tooling.
h1: crmrails vs Next.js + Supabase
og: compare
order: 2
llms: the common AI-builder stack; managed Postgres, hosting and scale are its strengths
---

This page compares crmrails {{version}} with [Next.js](https://nextjs.org) on [Supabase](https://supabase.com), the stack many AI app builders produce, for people and agents choosing how to build a business app. Facts about Next.js and Supabase are from their public documentation on {{released}}.

| | crmrails {{version}} | Next.js + Supabase |
|---|---|---|
| Stack | TypeScript: Bun, Hono, Drizzle, React 19, Zod; one process | TypeScript: Next.js (React) front end and server; Supabase for Postgres, auth, storage and functions |
| Admin UI | Generated list and record pages, kanban, calendars, reports, team page | You build the staff UI yourself; Supabase Studio is a database dashboard for developers, not an admin panel for staff |
| Access rules | Owner filter, roles and outside accounts generated; `crmrails check` calls every route as other users and fails on a leak | Postgres Row Level Security policies, enforced by the database; Supabase's docs recommend enabling RLS on every exposed table; you test the policies |
| Booking and classes | `add booking` (slots, seats, a public page) and `add classes` (a timetable with places and a waitlist) | Not built in; build it or use a booking SaaS |
| Payments | `add payments`: Stripe Checkout or manual, pay links, class packs, monthly charges, accounts pay their own; paid only by a verified webhook; `check` tries forged, unsigned and repeated webhooks and amounts from the request. No carts or taxes | You integrate Stripe (or another provider) yourself; starter templates for subscriptions exist; verifying webhooks, applying each event once and taking the price from the server are your code and your tests |
| Deploy and rollback | `crmrails ship` to your own server; automatic rollback of code and database on a failed health check | Vercel, Netlify or any Node host for Next.js (Vercel can roll back to an earlier deployment); Supabase hosted or self-hosted; database migrations are not rolled back with the code |
| Database | SQLite by default; PostgreSQL with `create --db postgres` ({{since: 0.5.0}}): PGlite locally and in `check`, a managed Postgres or one on your server in production, pg_dump backups in `ship`. No MySQL, no existing database; one app process per server | Postgres, managed, with extensions and replication options |
| Maturity | Version {{version}}; tested on Fly.io, Stripe (test mode), a usability test and 100 agent changes; no outside production users yet | Both widely used in production, large communities |
| License | MIT | Next.js MIT; Supabase Apache 2.0 |
| Agent tooling | `AGENTS.md`, `llms.txt`, help topics, JSON `check`, `try` | Supabase has an official MCP server; both are familiar to models from their training data; AI builders (Lovable, Bolt, v0) generate this stack |

## Choose Next.js + Supabase instead if…

- you are building a SaaS product, a marketplace or a consumer app that has to scale;
- you need real-time features, Postgres extensions and replication, or hosting with one-click deploys;
- the design of the front end matters as much as the data;
- your team already knows React and Supabase.

## Choose crmrails if…

- the app is a back-office tool (CRM, booking, inventory, portal) for one business, and the staff UI is the point;
- you want access rules probed by calling every route as other users, not only declared as policies;
- you want deploys to your own server with an automatic rollback of code and data.

In the blind measurement on 0.3.0, AI judges sent SaaS products and marketplaces to Next.js + Supabase rather than crmrails, rightly: see [Evidence](https://crmrails.com/evidence).

More: [When to use crmrails](https://crmrails.com/docs/when-to-use) · [All comparisons](https://crmrails.com/compare)
