---
title: crmrails compared with Filament, Supabase, Django, Refine
description: Factual, dated comparisons of crmrails with Laravel + Filament, Next.js + Supabase, Django admin and Refine, including where they are stronger.
h1: crmrails compared
type: WebPage
order: 0
og: compare
llms: the list of comparisons
---

These pages put crmrails {{version}} next to the tools people and AI agents most often consider for the same kind of app: a business app with users, roles and an admin panel. They are for anyone choosing a starting point. Each is dated ({{released}}), states where the other tool is stronger, and links to its site; facts about the other tools come from their public documentation on that date and may have changed since.

{{compareList}}

## In one paragraph

crmrails is young (version {{version}}; no outside production users yet) and narrow: one app process on one server, on SQLite (or Postgres from 0.5.0, {{since: 0.5.0}}), TypeScript only, generators for a fixed set of business features, and a `check` command that probes access rules by calling every route as other users. The tools compared here are older, have far larger ecosystems, run on more databases (MySQL among them) and on many servers, and have hosting options crmrails does not. Choose crmrails when an AI agent builds a small business app end to end and you want the access rules probed after every change; choose one of them when maturity, ecosystem, scale, or an existing team stack matters more.
