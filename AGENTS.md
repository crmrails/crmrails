# Working on crmrails itself

The framework, not an app. `crmrails create` makes an empty app; generators add the rest.

- `src/` — the CLI (Node ESM, no dependencies). `src/rules/base.md` is the generated part of every app's AGENTS.md; keep it short.
- `template/base/` — the empty app (`app/api/_dates.ts`: days relative to today, for list filters, views, period totals); `template/activity/` — the activity log the first `add entity` adds; `template/jobs/` — the scheduler the first `add reminder` / `add job` adds.
- Generators: `src/commands/entity.mjs` (also `file` fields), `src/commands/form.mjs`, `src/commands/total.mjs` (also `calc:` and `--period`), `src/commands/view.mjs` (`add view`), `src/commands/catalog.mjs` (`add catalog`), `src/commands/booking.mjs` (multi-day templates in `booking-days.mjs`), `src/commands/classes.mjs` (`add classes`: group classes with places, series, waitlist; pages in `classes-pages.mjs`; rules `src/rules/topics/classes.md`; the probe's classes section), `src/commands/jobs.mjs` (`add reminder`, `add job`), `src/commands/report.mjs`, `src/commands/print.mjs`; they record what they made in the app's `crmrails.json`. `src/lib/upgrade.mjs` adds template pieces (kit blocks, `_export.ts`) to older apps. Field syntax needs no shell quoting (`a:ref:t:required`); the older `a:ref(t)!` is still read.
- `src/commands/crm.mjs` — `add tasks`, `add calendar`, `add views`, `add bulk`, `add comments` on entities `add entity` made (it also takes `--assign`, `--calendar`); UI pieces in `template/crm/`. Rules: `src/rules/topics/crm.md`.
- `src/examples/<name>.mjs` — `create --example <name>`: generator commands, nothing copied.
- `src/commands/role.mjs` — `crmrails add role`: staff roles with rights per table; the first copies `template/roles/` (`app/db/roles.ts` RIGHTS, `app/api/_roles.ts` allow/rowsOf) and wires `allow()` into every router and `rowsOf` into `visibleTo`. Rules: `src/rules/topics/roles.md`.
- `src/commands/accounts.mjs` — `crmrails add accounts`: sign-in for people outside the company, tied to one record; writes their tables, guard, routes, cabinet pages (a summary of the record's totals; `add total` adds to it) and test. Rules: `src/rules/topics/accounts.md`.
- `src/commands/payments.mjs` — `crmrails add payments`: copies `template/payments/` once (the ledger, `_payments.ts` with the provider contract, Stripe and manual, routes, pages), adds the table to PAYABLE in `_payable.ts`; packages (credits ledger and total), subscriptions (a monthly job), payer accounts. The probe swaps in a fake provider (`paymentsProbe`). Rules: `src/rules/topics/payments.md`.
- `src/probe/probe.ts` — run by `check` inside the app: calls every route (access, ownership, portal, roles, accounts, file downloads, report numbers, columns of `// crmrails:public-fields` tables), and tries sign-in misuse on the base's own routes (`help signin`).
- `src/commands/tenants.mjs` — `create --tenants` / `add tenants`: copies `template/tenants/base` over base files (and `template/tenants/activity` with the first entity); `crmrails.json` `"tenants": true` makes generators, import, the probe and `try` add organizations; the rules are `src/rules/topics/tenants.md` (`crmrails help tenants`), with one line in base.md only in tenant apps.
- `src/commands/leads.mjs` — `add embed`, `add hook`, and what `add form` installs: `template/leads/` (lead_sources, `_leads.ts` with LEAD_RULES, the Source tab) and `template/hooks/` (`_hooks.ts`, the webhook log, `_mapping.ts`, which `src/import/engine.ts` imports too: one mapping code for import and webhooks). Rules: `src/rules/topics/leads.md`.
- `src/commands/try.mjs` — `crmrails try`: runs the app on a temp database, calls every entity and form in `crmrails.json` over HTTP as admin, two managers and a visitor (and each role, two accounts of each kind).
- `src/commands/import.mjs` — `crmrails import` (arguments, config check, resume, snapshot, report); `src/import/engine.ts` runs with bun inside the app and writes rows; `src/import/config.mjs` is the config shape, shared with `check`. `src/commands/external.mjs` — `crmrails add external`. `scripts/fake-saas.mjs` is the fake API the smoke test imports from.
- `src/deploy/` — `crmrails ship` (sh scripts over ssh or a `local:` folder).
- `frozen/` — old hand-written packs, installed only with `add <pack> --frozen`; not developed.
- `scripts/smoke.mjs` — run after every change (`SMOKE_ONLY=main|entity|crm|frozen|ship|i18n|import|try|totals|booking|tenants|accounts|files|jobs|combined|reports|reports-access|signin|leads|date-filters|library|garden|certificates|classes|payments`); it also checks UI text goes through `t()`.

Rules:

- Generated app code is plain, idiomatic Bun/Hono/Drizzle/React.
- A domain feature is a generator option or an example, never files in the base.
- A new guard rule goes into `crmrails check` and the rules text, with a smoke test that breaks it on purpose.
- Messages for agents are short: what is wrong, how to fix it.
