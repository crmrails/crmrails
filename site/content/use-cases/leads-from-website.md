---
title: Capture leads from your website and Typeform — crmrails
description: A lead form, the same form embedded on WordPress or Webflow, and a Typeform webhook, saving UTM per lead into your own CRM. Real crmrails commands.
h1: Leads from a website and form builders
og: use-cases
order: 7
llms: add form, add embed (CORS allowlist), add hook (webhook secret, rate limit), UTM; vendor examples untested
---

This page builds lead capture with crmrails {{version}}: a public contact form, the same form embedded on a WordPress, Webflow or other site, and a webhook receiver for Typeform (or Webflow forms, Google Forms, WordPress plugins). Every lead keeps its UTM source, goes to an owner by rules or round-robin, and the owner gets an e-mail. It is for small businesses that want leads in their own app instead of a SaaS, and for the agent. Commands were run on {{released}}; outputs are real and trimmed.

## The request

"Leads from our website and our Typeform go into our own CRM, with the UTM source, and the right person gets an e-mail."

## Commands

```bash
npx crmrails create leads && cd leads
bunx crmrails add entity contacts name:text:required email:email phone:text company:text
bunx crmrails add form contacts name email phone company --path contact-us --title "Contact us"
bunx crmrails add embed contact-us --allow example.com
bunx crmrails add hook typeform --to contacts
bunx crmrails check
bunx crmrails try
```

```text
added public form /#/contact-us (no sign-in) → POST /api/forms/contact-us creates contacts; answers { ok: true } only
  owner  the first admin (LEAD_RULES in app/api/_leads.ts first; FORM_ASSIGN=first-admin|round-robin overrides), who gets an e-mail; 5 sends per 10 min per IP
added the form /#/contact-us for other sites: https://example.com, https://www.example.com (CORS allowlist; EMBED_ORIGINS in .env adds more)
  script <script src="https://<your app>/api/embed/contact-us/form.js" async></script>
  iframe <iframe src="https://<your app>/api/embed/contact-us/frame" style="width:100%;height:520px;border:0"></iframe>
added webhook typeform → contacts: POST /api/hooks/typeform/<secret> (JSON, form-encoded or multipart); answers { ok: true } only
  guard  wrong secret 404; 60 per min per IP; the same "id" or body within hook.windowSec is stored once; log: /#/hook-log (admins)
  .env   HOOK_TYPEFORM_SECRET (new random value)
```

## What you get

A public page `/#/contact-us` with a rate limit and a honeypot; a script tag or an iframe to paste into WordPress, Webflow, Wix or Squarespace (other origins get 403); a webhook URL with a secret from `.env` to paste into Typeform; a log of deliveries for admins (`/#/hook-log`); a Source tab on each lead with `utm_source`, `utm_campaign`, referrer and page. Who gets a lead: `LEAD_RULES` in `app/api/_leads.ts`, then the first admin (forms) or managers in turn (webhooks).

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":11,"routes":33,"seeded":["contacts"],…,"hooks":["typeform"]},"tests":{"ran":true,"files":5,"passed":26,"failed":0}}
```

```text
✓ contacts: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ form /#/contact-us: a visitor sends it; a new contact appear for the team
✓ exports: 1 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

For the webhook, `check` calls the receiver with a wrong secret, an unset one and none (each must be refused and write nothing), floods it until it answers 429, and posts one delivery built from `imports/typeform.json` that must come back without ids or other records' text. `try` does not post to embeds or webhooks; their generated tests do.

## Not generated, and caveats

- The Typeform, Webflow, Google Forms and WordPress examples in `crmrails help leads` were written from the services' docs and **not tested against live accounts**: after the first real delivery, open `/#/hook-log` and fix the paths in the mapping.
- Forms with a pick list (a link to another record) cannot be embedded yet.
- No e-mail marketing, no lead scoring, no chat widget. Not available in `--tenants` apps.
- The webhook secret lives in `.env.production`; the person copies the URL from there. The agent never prints or commits it.

## Recipes used

{{recipesFor_leads_from_website}}

Related: [Your own CRM, moved off HubSpot](https://crmrails.com/use-cases/crm-from-hubspot)
