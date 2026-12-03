# Working on crmrails itself

This repository is the framework, not an app. Apps are generated from it.

- `src/` — the CLI (plain Node ESM, no dependencies). `src/rules/base.md` becomes the generated part of every app's AGENTS.md.
- `template/base/` — files copied into every new app. `gitignore` is renamed to `.gitignore` on copy.
- `src/probe/probe.ts` — run by `check` with bun inside the app: calls every route (access, ownership, portal). It is not copied into apps.
- `src/commands/entity.mjs` — `crmrails add entity` (templates for table, API, list page, record page).
- `packs/<name>/` — `pack.json` (deps, marker inserts), `files/` (copied into the app), `rules.md` (appended to the app's AGENTS.md).
- `src/commands/import.mjs` — `crmrails import` (arguments, config check, resume, snapshot, report); `src/import/engine.ts` runs with bun inside the app and writes rows; `src/import/config.mjs` is the config shape, shared with `check`. `src/commands/external.mjs` — `crmrails add external`. `scripts/fake-saas.mjs` is the fake API the smoke test imports from.
- `src/deploy/plan.mjs` — the POSIX sh scripts of `crmrails ship`; `src/deploy/transport.mjs` runs them over ssh or in a `local:` folder (the smoke test deploys that way).
- `scripts/smoke.mjs` — end-to-end test. Run it after every change: `node scripts/smoke.mjs` (`SMOKE_ONLY=main|entity|ship|i18n|import` for one section). It runs `scripts/i18n-scan.ts`: UI text in the template and packs must go through `t()`.

Rules:

- Generated app code must be plain, idiomatic Bun/Hono/Drizzle/React — no framework magic in the app.
- Any new guard rule goes into `crmrails check` **and** the rules text, and gets a smoke test that breaks it on purpose.
- Messages printed for agents are short, say what is wrong and how to fix it.
