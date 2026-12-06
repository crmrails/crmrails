---
title: crmrails vs Laravel + Filament for admin panels
description: crmrails compared with Laravel and Filament: stack, admin UI, access-rule verification, booking, deploy, database, maturity, license, agent tooling.
h1: crmrails vs Laravel + Filament
og: compare
order: 1
llms: Filament is the mature PHP admin-panel builder; where each fits
---

This page compares crmrails {{version}} with [Laravel](https://laravel.com) and [Filament](https://filamentphp.com), the PHP admin-panel builder, for people and AI agents choosing how to build a business app with an admin panel. Facts about Laravel and Filament are from their public sites on {{released}} (Filament's docs were for version 5.x).

| | crmrails {{version}} | Laravel + Filament |
|---|---|---|
| Stack | TypeScript: Bun, Hono, Drizzle, React 19, Zod | PHP: Laravel, with Filament's Livewire-based admin UI |
| Admin UI | Generated list and record pages, search, filters, kanban, calendars, saved views, bulk edit, reports with charts; from 0.5.0, one default theme with knobs (name, logo, accent, font, radius, density, dark mode) | A full admin-panel builder: resources, forms, tables, actions, widgets, themes, a large plugin directory; far richer UI |
| Access rules | Owner filter, roles and outside accounts generated; `crmrails check` calls every route as another manager, role, account and visitor and fails on a leak | Laravel policies and gates, applied by Filament to resources; you write tests (Pest or PHPUnit) to prove them; no built-in probe that calls every route as another user |
| Booking | `add booking`: hours, free slots, no double booking, seats, public page | Not part of Filament or Laravel; build it or use a package |
| Group classes | `add classes`: a weekly timetable with places, a waitlist, a public schedule with a cancel link, attendance, teachers who see only their classes | Not part of Filament or Laravel; build it or use a package |
| Payments | `add payments`: one-time charges, class packs as credits, monthly charges; Stripe Checkout or manual, another provider in one adapter file; paid only by a verified webhook; `check` tries forged, unsigned and repeated webhooks and amounts from the request. No carts, taxes or line-item invoices | [Laravel Cashier](https://laravel.com/docs/billing) for Stripe (and Paddle) subscriptions and one-off charges, mature and widely used; webhook handling is built into Cashier; carts and invoices with lines come from other packages or your code |
| Deploy and rollback | `crmrails ship` to your own Debian/Ubuntu server; health check; automatic rollback of code and database | Any PHP host; Laravel's own services (Forge, Cloud, Envoyer) offer managed servers and zero-downtime deploys; a database rollback is your procedure |
| Database | SQLite by default; PostgreSQL with `create --db postgres` ({{since: 0.5.0}}): PGlite locally and in `check`, a managed Postgres or one on your server in production, pg_dump backups in `ship`. No MySQL, no existing database; one app process per server | MySQL, MariaDB, PostgreSQL, SQLite, SQL Server |
| Maturity | Version {{version}}; tested on Fly.io, Stripe (test mode), a usability test and 100 agent changes; no outside production users yet | Laravel is one of the most used web frameworks; Filament has had several major versions and a large community |
| License | MIT | MIT (both) |
| Agent tooling | `AGENTS.md` in every app, `llms.txt`, {{recipeCount}} help topics, `check` answers JSON with file, line and fix; `try` runs the app | [Laravel Boost](https://laravel.com/ai/boost): an MCP server, guidelines and skills for coding agents; Filament's docs have an AI-assisted development page |

## Choose Laravel + Filament instead if…

- your team writes PHP, or the app must live inside an existing Laravel codebase;
- you need a rich, customizable admin UI with many components and plugins;
- you need MySQL or SQL Server, several servers, or managed Laravel hosting;
- maturity and a large community matter more than probed access rules.

## Choose crmrails if…

- an AI agent builds the app end to end and you want every route probed as other users after each change;
- the app is a small business tracker (CRM, booking, inventory, portal) that fits one server, on SQLite or (from 0.5.0) Postgres;
- you want booking, group classes, payments for rows, outside accounts, imports and deploys with rollback as generator commands rather than packages to assemble.

More: [When to use crmrails](https://crmrails.com/docs/when-to-use) · [How check works](https://crmrails.com/docs/how-check-works) · [All comparisons](https://crmrails.com/compare)
