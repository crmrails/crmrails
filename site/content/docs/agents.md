---
title: Building an app with an AI coding agent and crmrails
description: How Claude Code, Cursor or Codex build with crmrails: AGENTS.md, llms.txt, help topics, the check/try loop, and the mistakes check catches.
h1: Building with an AI agent
navTitle: Building with an AI agent
order: 3
llms: AGENTS.md, llms.txt, help topics, the check/try loop, common agent mistakes and the check that catches each
---

crmrails {{version}} is built to be driven by an AI coding agent (Claude Code, Cursor, Codex, Copilot or any agent with a terminal). This page is for the person giving the task and for the agent doing it: where the agent reads, the loop it follows, what it must ask the person, and the mistakes `crmrails check` catches.

## What the agent reads

| Where | What | When |
|---|---|---|
| `AGENTS.md` in the app (about 6.5 KB; `CLAUDE.md` points to it) | commands, generator cheat-sheet, where code goes, the rules `check` enforces | first, in every app |
| `.claude/skills/crmrails/SKILL.md` in the app ({{since: 0.9.0}}) | which generator and help topic a request starts with, what to leave alone ([Agent Skill](https://crmrails.com/docs/agent-skill)) | when a request matches its description (Claude Code and other agents that read skills) |
| `bunx crmrails help <topic>` | a recipe: {{topicCommands}} | when the request touches that topic |
| What each generator prints | routes, JSON fields, pages, files, where business rules go | after every generator |
| [https://crmrails.com/llms.txt](https://crmrails.com/llms.txt) | an index of this site, every page as Markdown | before creating the app, to decide and plan |
| [The crmrails skill](https://crmrails.com/SKILL.md), installed as a Claude Code plugin or in `~/.claude/skills/` ({{since: 0.9.0}}) | when to choose crmrails and when not, how to start, where the rules live | when a request for a business app matches its description |
| [Framework reference](https://crmrails.com/docs/reference) | the whole framework in one file (also `llms.txt` in the npm package) | when a detail is not in the recipes |

## The loop

{{readme: Quick start}}

## What the person provides

- A computer with **macOS or Linux** (on Windows: WSL 2, untested), **Node.js 20+** and **Bun** (`curl -fsSL https://bun.sh/install | bash`, or `npm i -g bun`). See [Quick start](https://crmrails.com/docs/quick-start#1-requirements).
- A description: who uses the app, what they track, who may see what.
- To go online: a Fly.io account the person signs in to with `fly auth login` ({{since: 0.6.0}}), or a Debian or Ubuntu server reachable by SSH key (or a Hetzner or DigitalOcean API token in `.env`) and a domain for HTTPS. See [Deploy](https://crmrails.com/docs/deploy).
- To send real e-mail: a Resend or Postmark key.
- For an import: the source service's API keys, put in `.env` by the person.
- Answers to the questions the agent must ask: deleting data, `--save-tokens`, making data visible to others.

## A prompt to start with

```text
Build this app with crmrails (https://crmrails.com).
1. Read https://crmrails.com/llms.txt and the pages it links for what you need.
2. Create the app with `npx crmrails create <name>` (it needs Node 20+ and Bun: `curl -fsSL https://bun.sh/install | bash` or `npm i -g bun`; on Windows, work inside WSL) and build it with the generators (`bunx crmrails add …`) instead of writing tables, routes and pages by hand.
3. After every change run `bunx crmrails check` and fix each error until it answers "ok":true.
4. Before you finish run `bunx crmrails try` and fix every ✗ until it prints "all passed".
5. If crmrails cannot do part of what I ask, tell me and suggest an option; do not work around its rules.
6. Ask me before anything that deletes data, shows customer data to others, or uses my accounts or keys.

My app: <describe who uses it, what they track, who may see what>
```

## Mistakes agents make, and what catches them

Each row was produced on a real app on {{released}} (the outputs are on [Troubleshooting](https://crmrails.com/docs/troubleshooting)), or is a rule listed in [How check works](https://crmrails.com/docs/how-check-works).

| The agent… | What catches it |
|---|---|
| writes a new route file and forgets the sign-in guard | `check`: `[access] GET /stats answers 200 without sign-in` |
| queries a table without the owner filter (a count, a "recent" widget, a report) | `check`: `[ownership] … returned a row owned by another manager`; for numbers, `report GET /stats changed for manager B when manager A added rows` |
| removes or rewrites the owner filter while editing a generated router | `check`: `[ownership]` errors on GET, PATCH and DELETE, and the generated test fails |
| puts an API key in code | `check`: `[secrets] Stripe live secret key written in code` (move it to `.env`) |
| drops a column or table in `app/db` | `crmrails db`: `NOT created: this schema change deletes data`, until the person agrees and `--allow-data-loss` is used |
| gives a role a table but forgets `allow()` in a hand-written router | `check` calls every route as each role; a write that is not refused fails |
| makes a public page that returns private rows | `check` calls public GET routes without a session, also with each column of private rows as a query parameter |
| starts the server and curls it by hand, or declares done without running the app | the loop: `try` does it on a temporary database and prints `all passed` or what failed |
| takes the amount of a payment from the request, or marks a charge paid when the payer comes back to the site | `check` with a fake provider: `[payments] … the amount came from the request`, or `GET … changed a payment from what the payer's browser brings back`; an unsigned or repeated webhook that changes a payment fails too ([How check works](https://crmrails.com/docs/how-check-works#payments)) |
| shows one more column in a public catalog without asking | `check`: `[public] app/api/tools-catalog.ts:25 public GET /catalog/tools returned tools.notes to a visitor; the // crmrails:public-fields line of tools does not list it` |
| writes an "overdue" or "due this week" list by hand and drops the owner filter | `check` plants rows dated yesterday, last month, tomorrow and next month and calls the route as another manager; `add view` writes the list without the risk |
| runs `add payments <table> --for <kind>` before the accounts see that table | the generator refuses: `--for member: member accounts do not see packs, so they could not see what they pay; give them --sees packs (crmrails add accounts) or pay by --for owner` |
| assumes a class place spends a credit from a paid pack | nothing automatic: places and packs are separate until the agent calls `take<Singular>Credit(tx, …)` in the place's save (`crmrails help classes`) and tests it |
| works around a missing feature (carts, browser push) with ad-hoc code | nothing automatic: the agent should tell the person; the limits are on [When to use](https://crmrails.com/docs/when-to-use) |

`check` is a probe, not a proof: keep hand-written routes small, give every rule a row in `app/rights.ts`, and do not write routes directly in `server.ts`.

## After the build

- `bun run dev` is for the person to look at the app.
- `bunx crmrails ship init …` and `bunx crmrails ship`: [Deploy](https://crmrails.com/docs/deploy).
- Next change: same loop. Every generator snapshots first; after each change the agent shows the person what `bunx crmrails changes` says ({{since: 0.10.0}}): who may now see or change what, money, messages, public pages, deleted data, in the app's language, the risky lines marked `!`. Admins see the same list on the app's Changes page; `bunx crmrails undo` takes the change back, code and data together, and refuses when data entered since would be lost ([`crmrails help changes`](https://crmrails.com/docs/recipes/changes)).
