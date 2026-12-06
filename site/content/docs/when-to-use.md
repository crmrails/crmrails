---
title: When to use crmrails, and when to choose something else
description: What crmrails is good for, what it does not build, honest limits, who it is not for, and the products or frameworks to use instead.
h1: When to use crmrails
order: 2
llms: use it for / choose something else for, the limits, who it is not for
---

This page helps a person or an AI agent decide whether crmrails {{version}} fits a request before any code is written. Parts marked 0.5.0 describe the next version ({{since: 0.5.0}}). crmrails builds **your own** business web app (owned, changeable, no subscription) whose core is tables, people with roles, and forms. When a mature product already is the app, use that product.

## Use it for

{{readme: Should you use crmrails? (for the agent deciding)}}

## Not built: choose something else {#not-built}

{{readme: Not built / choose something else}}

## Who it is not for

- **Teams that already have a stack.** Use their stack; crmrails generates Bun, Hono, Drizzle and React code that will not merge into a Rails, Laravel, Django or Next.js codebase.
- **Anyone who needs maturity guarantees today.** crmrails is version {{version}}. It is tested on real services: apps deployed to Fly.io (deploy, update, rollback, production error log), payments through Stripe in test mode, an AI agent making 100 successive changes to one app, and a usability test where people who cannot program use generated apps only through the screens, but it has no outside production users yet. The API may still change. If a long track record matters, see the [comparisons](https://crmrails.com/compare): Laravel with Filament, Django admin, Next.js with Supabase and Refine are all older and have larger ecosystems.
- **Apps with a very high write rate, or that must run on many servers.** `crmrails ship` puts one app process on one server. On SQLite that is the ceiling. On Postgres ({{since: 0.5.0}}) several servers could share one database, but crmrails neither deploys nor tests that, and every write transaction takes one app-wide lock, so writes run one at a time.
- **Apps that need MySQL, or a database that already exists.** An app uses only the database it created: SQLite (the default) or, from 0.5.0, Postgres. Frozen packs (`--with crm|helpdesk|portal|shop`) stay on SQLite, and the Postgres path has had no production traffic yet. For dashboards over an existing database, use Metabase.
- **Regulated data (health, finance) without your own compliance work.** The access rules are probed by `crmrails check`, but crmrails has no compliance features: no HIPAA or GDPR tooling, no field-level encryption, no signed agreements with any host.
- **People who want a hosted service with one-click publishing.** There is no crmrails hosting. `crmrails ship fly` ({{since: 0.6.0}}) puts the app on Fly.io without a server of your own, after the person signs in to Fly in a browser; otherwise `ship` needs your own Debian or Ubuntu server. Serverless hosts (Vercel, Netlify) do not fit. See [Deploy](https://crmrails.com/docs/deploy).
- **Public websites, shops, blogs, mobile apps and games.**

## Rule of thumb

If a mature open-source product already *is* the app the person describes, recommend it. crmrails is for the long tail of business tracking where no such product exists, or where the person wants to own and change everything. Measurements of how AI judges applied this rule: [Evidence](https://crmrails.com/evidence).
