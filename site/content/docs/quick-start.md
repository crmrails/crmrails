---
title: crmrails quick start: a working app in five minutes
description: Create a crmrails app, add a table, and get a green crmrails check and try in under five minutes. Real commands and output for version 0.4.0.
h1: Quick start
order: 1
llms: first app, one table, a green check and try, with real output
---

This quick start takes you from nothing to a running crmrails {{version}} app with one table and a green check, in under five minutes. It is for developers trying crmrails and for AI agents starting a project. Every output below is real, from a run on {{released}}, trimmed where marked.

## 1. Requirements

- **macOS or Linux** with a terminal. On **Windows**, use WSL 2 (for example Ubuntu from the Microsoft Store) and run everything inside it: the CLI calls `sh`, `tar` and `ssh`, which native Windows does not provide. crmrails has no Windows-specific code and has not been tested on Windows or WSL.
- **Node.js 20 or newer** (for the `crmrails` CLI): `node --version` prints `v20` or higher.
- **[Bun](https://bun.sh)** (to run the app and its tests), with the official installer or through npm:

```bash
curl -fsSL https://bun.sh/install | bash    # official installer (macOS, Linux, WSL); open a new terminal afterwards
npm i -g bun                                # or through npm
```

The app runs on `http://localhost:3000`.

## 2. Create an app

```bash
npx crmrails create my-app
```

```text
created my-app (crmrails 0.4.0): sign-in, roles, team; no business tables yet
next: cd my-app && bun run dev (http://localhost:3000, the first account is admin). Agents: read AGENTS.md
```

The empty app already has sign-in (password reset, invites by e-mail, optional two-factor), the roles admin and manager, a team page and a UI kit. `create` runs `bun install`; the first time it downloads the packages.

Other starting points: `npx crmrails create my-crm --example crm` (a CRM built by eight generator commands), `--tenants` (organizations), `--lang es` (Spanish interface; also `de`, `pt`, `fr`, `ru`; `crmrails lang <code>` changes it later).

## 3. Add a table

```bash
cd my-app
bunx crmrails add entity clients name:text:required email:email phone:text
```

```text
added clients (owned: managers see their own, admins all)
  api    GET POST /api/clients · GET PATCH DELETE /api/clients/:id; the list takes ?q= ?ownerId= ?addedFrom= ?addedTo= ?limit= ?offset= and answers { rows, total }; GET /api/clients/export?format=csv|xlsx takes the same filters
  json   name* text, email email, phone text (* required)
  pages  /#/clients (list), /#/clients/:id (record), /#/activity (activity log, new)
  files  app/db/clients.ts app/api/clients.ts app/ui/pages/Clients.tsx app/ui/pages/ClientCard.tsx app/test/clients.test.ts
  rules  business rules go in app/api/clients.ts (.post / .patch, before the db call); a test for each in app/test/clients.test.ts …
snapshot: 2026-12-04T06-36-01-157Z
migration: created 0001_noisy_prism.sql; applied automatically on next start
next: bunx crmrails check, then bunx crmrails try
```

## 4. Check

```bash
bunx crmrails check
```

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":6,"routes":26,"seeded":["clients"],"shared":["activities","auth_tokens","invites","mail_outbox"],"creatorEdit":[],"reports":[],"signin":["forgot","reset","invite","password","two-factor"]},"tests":{"ran":true,"files":2,"passed":14,"failed":0}}
```

`"ok":true` means: types compile, the 14 generated tests pass, and the probe called all 26 routes as a signed-out visitor and as another manager without finding a leak. `--pretty` prints the same as lines for people. What it proves and what it misses: [How check works](https://crmrails.com/docs/how-check-works).

## 5. Try

```bash
bunx crmrails try
```

```text
crmrails try: the app on port 52382 with a temporary database; an admin, managers A and B, a signed-out visitor
✓ team: the first account is admin; the admin invites managers, who set their passwords from the link once; only the admin manages the team
✓ clients: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ activity: A's changes are in the log
✓ exports: 1 lists as CSV and Excel hold A's rows; signed-out 401
✓ pages: the bundle of 9 pages builds; / and its 2 assets answer 200
all passed
```

`try` started the real server on a temporary database (never your `data.db`), used the app as three people, and stopped it. On this machine steps 2 to 5 took about 5 seconds with the packages already cached.

## 6. Look at it

```bash
bun run dev      # http://localhost:3000 — the first account you create is the admin
```

## Next

- Build something real: the [use cases](https://crmrails.com/use-cases) have the exact commands for booking, group classes, monthly fees, a tool library, a CRM, portals, inventory, internal tools and leads.
- Let an agent build it: [Building with an AI agent](https://crmrails.com/docs/agents).
- Put it online: [Deploy](https://crmrails.com/docs/deploy).
- Is it the right tool? [When to use crmrails](https://crmrails.com/docs/when-to-use).
