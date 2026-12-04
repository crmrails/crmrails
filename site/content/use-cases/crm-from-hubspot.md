---
title: Replace HubSpot with your own CRM and data — crmrails
description: Build your own CRM with an AI agent and move companies, contacts, deals, tasks and notes off HubSpot or Pipedrive. Commands, real output, and the limits.
h1: Your own CRM, moved off HubSpot or Pipedrive
og: use-cases
order: 3
llms: --example crm, external ids, import --init hubspot|pipedrive, what the configs do and do not do
---

This page builds a sales CRM with crmrails {{version}} and moves the data out of HubSpot (or Pipedrive): companies, contacts, a deals kanban, tasks, saved views, bulk edit, comments and a contact form, each manager seeing only their own records. It is for small teams paying for a CRM subscription who want their own app, and for the agent doing the move. Commands were run on {{released}}; outputs are real and trimmed. The import itself needs the person's HubSpot keys, so it was not run here.

## The request

"We pay for HubSpot. Build our own CRM and move the data."

## Commands

```bash
npx crmrails create our-crm --example crm && cd our-crm   # companies, contacts, deals kanban, tasks, views, bulk edit, comments, contact form
bunx crmrails add external companies contacts deals       # source ids, so a second import updates instead of duplicating
bunx crmrails import --init hubspot                       # or: pipedrive. Copies imports/hubspot.json and lists the .env names to ask for
bunx crmrails check
bunx crmrails try
# with the person's keys in .env, after inviting the team (owners are matched by e-mail), parents first:
bunx crmrails import companies imports/hubspot.json --dry-run
bunx crmrails import companies imports/hubspot.json --save-tokens   # --save-tokens only after the person agrees
#   ... then contacts, deals, tasks, dealComments the same way
```

`create` printed `example crm: 8 generator commands (listed in AGENTS.md, Project notes)`: the example is not a hand-written template, so the agent extends it with the same generators. `import --init hubspot` printed (trimmed):

```json
{
  "created": "imports/hubspot.json",
  "env": [
    "HUBSPOT_ACCESS_TOKEN=  (ask the user; it goes in .env, never in the config)",
    "HUBSPOT_CLIENT_ID=  (ask the user; it goes in .env, never in the config)",
    "HUBSPOT_CLIENT_SECRET=  (ask the user; it goes in .env, never in the config)",
    "HUBSPOT_REFRESH_TOKEN=  (ask the user; it goes in .env, never in the config)"
  ],
  "entities": ["companies", "contacts", "deals", "tasks", "dealComments"],
  "next": [
    "check every \"fields\" path and \"map\" value against the user's account (a --dry-run shows what is read)",
    "make the tables the config fills, with --external (or bunx crmrails add external <table>), and rename \"entities\" keys to them",
    "import parents first, in this order: companies, contacts, deals, tasks, dealComments"
  ]
}
```

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":12,"routes":62,"seeded":["companies","company_comments","contacts","contact_comments","deals","deal_comments","saved_views","tasks"],…,"bulk":["/companies/bulk","/contacts/bulk","/deals/bulk","/tasks/bulk"],…},"tests":{"ran":true,"files":17,"passed":70,"failed":0}}
```

```text
✓ companies: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ contacts: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404, B cannot link to A's companies; signed-out 401
✓ deals: A creates, lists (a page, a search by title), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404, B cannot link to A's contacts, companies; signed-out 401
✓ tasks: A creates, lists (a page, a search by title), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404, B cannot link to A's deals, contacts; signed-out 401
✓ form /#/contact-us: a visitor sends it; a new contact and deal appear for the team
✓ exports: 4 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

## What the HubSpot config does, and does not

It reads companies, contacts, deals, tasks and notes; maps each row's HubSpot owner to the app user with the same e-mail (unmatched owners fall back to the first admin and are listed); keeps task assignees and note authors. Deal stages of HubSpot's **default pipeline** are mapped to the app's stages; stages of other pipelines become `lead` until you add them to the `map`. Custom properties are not read until you add a field and a path. The config was written from HubSpot's public API docs and was **not tested against a live account**: check every path with `--dry-run`. Every real import run is snapshotted first; `bunx crmrails undo` reverts it.

**Ask the person first** before `--save-tokens`: it rewrites the OAuth tokens in `.env`. A private-app token avoids it (the config's `about` says how).

## Not in this CRM

E-mail sync, telephony, several pipelines with their own stages, marketing e-mail. A task is seen by its assignee and admins, not by the owner of the deal it is on. If you need those, stay on the SaaS or look at Twenty. No ready configs for Salesforce or Zoho CRM (the same JSON format can describe them).

## Recipes used

{{recipesFor_crm_from_hubspot}}

Related: [Leads from a website](https://crmrails.com/use-cases/leads-from-website) · [Evidence](https://crmrails.com/evidence): on "we pay for a vertical SaaS, move our data" requests the AI judges picked crmrails 0.3.0 in 46.7% of votes; missing payments were the main reason (0.4.0 adds `add payments`; that set was not measured again).
