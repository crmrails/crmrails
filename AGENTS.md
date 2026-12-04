# Working on crmrails itself

The framework, not an app. `crmrails create` makes an empty app; generators add the rest.

- `src/` — the CLI (Node ESM, no dependencies). `src/rules/base.md` is the generated part of every app's AGENTS.md; keep it short.
- `template/base/` — the empty app; `template/activity/` — the activity log the first `add entity` adds.
- Generators: `src/commands/entity.mjs`, `src/commands/form.mjs`, `src/commands/total.mjs`, `src/commands/booking.mjs`, `src/commands/report.mjs`, `src/commands/print.mjs`; they record entities, forms, totals, bookings, reports and prints in the app's `crmrails.json`. `src/lib/upgrade.mjs` adds template pieces (kit blocks, `_export.ts`) to older apps. Field syntax needs no shell quoting (`a:ref:t:required`); the older `a:ref(t)!` is still read.
- `src/examples/<name>.mjs` — `create --example <name>`: generator commands, nothing copied.
- `src/probe/probe.ts` — run by `check` inside the app: calls every route (access, ownership, portal, report numbers).
- `src/commands/tenants.mjs` — `create --tenants` / `add tenants`: copies `template/tenants/base` over base files (and `template/tenants/activity` with the first entity); `crmrails.json` `"tenants": true` makes generators, import, the probe and `try` add organizations; the rules are `src/rules/topics/tenants.md` (`crmrails help tenants`), with one line in base.md only in tenant apps.
- `src/commands/try.mjs` — `crmrails try`: runs the app on a temp database, calls every entity and form in `crmrails.json` over HTTP as admin, two managers and a visitor.
- `src/commands/import.mjs` — `crmrails import` (arguments, config check, resume, snapshot, report); `src/import/engine.ts` runs with bun inside the app and writes rows; `src/import/config.mjs` is the config shape, shared with `check`. `src/commands/external.mjs` — `crmrails add external`. `scripts/fake-saas.mjs` is the fake API the smoke test imports from.
- `src/deploy/` — `crmrails ship` (sh scripts over ssh or a `local:` folder).
- `frozen/` — old hand-written packs, installed only with `add <pack> --frozen`; not developed.
- `scripts/smoke.mjs` — run after every change (`SMOKE_ONLY=main|entity|crm|frozen|ship|i18n|import|try|totals|booking|tenants|reports`); it also checks UI text goes through `t()`.

Rules:

- Generated app code is plain, idiomatic Bun/Hono/Drizzle/React.
- A domain feature is a generator option or an example, never files in the base.
- A new guard rule goes into `crmrails check` and the rules text, with a smoke test that breaks it on purpose.
- Messages for agents are short: what is wrong, how to fix it.
