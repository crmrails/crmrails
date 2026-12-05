---
title: The crmrails Agent Skill: install it in Claude Code
description: Install the crmrails skill as a Claude Code plugin or one SKILL.md file; what it says, when it loads, the skill inside every app, and how it was tested.
h1: The crmrails Agent Skill
navTitle: Agent Skill
order: 3.5
llms: install the skill (Claude Code plugin or one SKILL.md file), when it loads, the skill inside every app, how its trigger was tested
---

An [Agent Skill](https://agentskills.io) is a folder with a `SKILL.md` file: a name and a description that the agent always sees, and instructions it reads only when a request matches the description. crmrails ships two ({{since: 0.9.0}}):

| Skill | Where it comes from | What it is for |
|---|---|---|
| `crmrails` (choosing) | the Claude Code plugin in the repository, or [https://crmrails.com/SKILL.md](https://crmrails.com/SKILL.md) | deciding whether crmrails fits a request for a business app, and starting one |
| `crmrails` (in an app) | written by `crmrails create` into `.claude/skills/crmrails/SKILL.md` of every app | which generator and `crmrails help` topic a change starts with, check and try, what to leave alone |

## Install the choosing skill

In Claude Code, add the repository as a plugin marketplace and install the plugin:

```text
/plugin marketplace add crmrails/crmrails
/plugin install crmrails@crmrails
```

From a shell, the same is `claude plugin marketplace add crmrails/crmrails` and `claude plugin install crmrails@crmrails`. The plugin holds only the skill: no commands, hooks, MCP servers or scripts.

Without the plugin, the skill is one file. For every project of this user:

```bash
mkdir -p ~/.claude/skills/crmrails
curl -fsSL https://crmrails.com/SKILL.md -o ~/.claude/skills/crmrails/SKILL.md
```

For one project, put it in `.claude/skills/crmrails/SKILL.md` of that project instead. The npm package carries the same file (`plugin/skills/crmrails/SKILL.md`). Other agents that read Agent Skills folders load it from their own skills folder; see their documentation for where that is. Agents that do not read skills can start from [llms.txt](https://crmrails.com/llms.txt).

## When it loads

The agent sees this description and loads the rest of the file when a request matches it:

> {{skillDescription}}

The rest of the file says what an empty app already has, the products to suggest instead (Shopify, Zammad, Metabase, WordPress), what is not built, the commands to start, the create, add, check, try loop and where the rules live. It does not repeat the app's `AGENTS.md`.

## The skill inside every app

`crmrails create` writes `.claude/skills/crmrails/SKILL.md` next to `AGENTS.md`; it is not counted in the size of `AGENTS.md`. It maps requests to their first step (a new kind of record → `add entity`, appointments → `add booking`, clients signing in → `add accounts`, a field on an existing table → edit `app/db/` and run `crmrails db`) and the `crmrails help` topic to read, says that done means `check` answering `"ok":true` and `try` printing `all passed`, and lists what to leave alone: `app/rights.ts` without the person's yes, migrations in `drizzle/`, `server.ts`.

`bunx crmrails upgrade` (and every `add`) adds the file to an app made before 0.9 and rewrites it for the installed version while its `<!-- crmrails:skill … -->` line is there. Delete that line to keep your own edits: the file is then left alone. Facts about the app belong in the Project notes of `AGENTS.md`.

## How the trigger was tested

The repository holds a set of 72 requests in English, Spanish, German, French, Portuguese and Russian (`plugin/evals/trigger-eval.json`): 36 that should load the skill (a barbershop booking app, a dealer portal, leaving Jobber, a food bank) and 36 near misses that should not (a Shopify-style store, a blog, a gym's mobile app, a SaaS with Stripe Billing, a marketplace, a Django CRM to speed up). The numbers and how they were obtained, with their limits, are in `plugin/evals/README.md` in the [repository](https://github.com/crmrails/crmrails); the same set runs with the `run_eval.py` script of Anthropic's `skill-creator` skill.
