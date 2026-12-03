# Working on crmrails itself

The framework, not an app. `crmrails create` makes an empty app; generators add the rest.

- `src/` — the CLI (Node ESM, no dependencies). `src/rules/base.md` is the generated part of every app's AGENTS.md; keep it short.
- `template/base/` — the empty app; `template/activity/` — the activity log the first `add entity` adds.
- Generators: `src/commands/entity.mjs`, `src/commands/form.mjs`; they record entities in the app's `crmrails.json`.
- `src/examples/<name>.mjs` — `create --example <name>`: generator commands, nothing copied.
- `src/probe/probe.ts` — run by `check` inside the app: calls every route (access, ownership, portal).
- `src/deploy/` — `crmrails ship` (sh scripts over ssh or a `local:` folder).
- `frozen/` — old hand-written packs, installed only with `add <pack> --frozen`; not developed.
- `scripts/smoke.mjs` — run after every change (`SMOKE_ONLY=main|entity|crm|frozen|ship|i18n`); it also checks UI text goes through `t()`.

Rules:

- Generated app code is plain, idiomatic Bun/Hono/Drizzle/React.
- A domain feature is a generator option or an example, never files in the base.
- A new guard rule goes into `crmrails check` and the rules text, with a smoke test that breaks it on purpose.
- Messages for agents are short: what is wrong, how to fix it.
