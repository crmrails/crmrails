---
title: Upgrading crmrails: what changes in an existing app
description: Generated code is copied into your app; upgrading crmrails changes the CLI, generators and check, not your code. How to read Changed notes.
h1: Upgrading
order: 12
llms: what an upgrade changes and how to read **Changed:** notes
---

This page is for anyone with an app made by an earlier crmrails version who wants to move to {{version}}. The short version: generated code is copied into your app and belongs to it, so upgrading changes the tools, not the code already written.

{{readme: Upgrades and maintenance}}

## What an upgrade changes

| Changes | Does not change |
|---|---|
| the `crmrails` CLI (`check`, `try`, `ship`, `import`) | files already in `app/` |
| what new generator runs write | tables, routes, pages and tests generated before |
| the rules `check` enforces (a newer check can find something an older one missed) | your data and migrations |
| the recipes printed by `crmrails help` | your `AGENTS.md` project notes |

## Steps

```bash
cd my-app
bun add -d crmrails@latest      # the CLI is a dev dependency of the app
bunx crmrails --version
bunx crmrails check             # a newer check may report something new: fix it like any error
bunx crmrails try
```

Then read the [changelog](https://crmrails.com/changelog) from your old version up. Lines marked **Changed:** need action in existing apps; for example, in 0.3.0 the public booking API moved from `/api/book/<path>` to `/api/<path>` (`crmrails try` falls back to the old path for older apps), and the generated form test also checks the stored lead source and the e-mail.

`crmrails` adds some template pieces (UI kit blocks, the export helper) to older apps when a generator needs them. There is no automatic migration of code between framework versions yet.
