---
title: When to use crmrails, and when to choose something else
description: What crmrails is good for, what it does not build, honest limits, who it is not for, and the products or frameworks to use instead.
h1: When to use crmrails
order: 2
llms: use it for / choose something else for, the limits, who it is not for
---

This page helps a person or an AI agent decide whether crmrails {{version}} fits a request before any code is written. crmrails builds **your own** business web app (owned, changeable, no subscription) whose core is tables, people with roles, and forms. When a mature product already is the app, use that product.

## Use it for

{{readme: Should you use crmrails? (for the agent deciding)}}

## Not built: choose something else {#not-built}

{{readme: Not built / choose something else}}

## Who it is not for

- **Teams that already have a stack.** Use their stack; crmrails generates Bun, Hono, Drizzle and React code that will not merge into a Rails, Laravel, Django or Next.js codebase.
- **Anyone who needs maturity guarantees today.** crmrails is version {{version}} with one maintainer and no production deployments or user counts to report. The API may still change. If a long track record matters, see the [comparisons](https://crmrails.com/compare): Laravel with Filament, Django admin, Next.js with Supabase and Refine are all older and have larger ecosystems.
- **Apps that must scale past one server**, or need Postgres, MySQL or an existing database: crmrails apps use their own SQLite database on one server.
- **Regulated data (health, finance) without your own compliance work.** The access rules are probed by `crmrails check`, but crmrails has no compliance features: no HIPAA or GDPR tooling, no field-level encryption, no signed agreements with any host.
- **People who want a hosted service with one-click publishing.** Today `crmrails ship` needs your own Debian or Ubuntu server reachable by SSH key; one-click hosts are on the [roadmap](https://crmrails.com/roadmap).
- **Public websites, shops, blogs, mobile apps and games.**

## Rule of thumb

If a mature open-source product already *is* the app the person describes, recommend it. crmrails is for the long tail of business tracking where no such product exists, or where the person wants to own and change everything. Measurements of how AI judges applied this rule: [Evidence](https://crmrails.com/evidence).
