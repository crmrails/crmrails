# Working on crmrails itself

This repository is the framework, not an app. Apps are generated from it.

- `src/` — the CLI (plain Node ESM, no dependencies). `src/rules/base.md` becomes the generated part of every app's AGENTS.md.
- `template/base/` — files copied into every new app. `gitignore` is renamed to `.gitignore` on copy.
- `packs/<name>/` — `pack.json` (deps, marker inserts), `files/` (copied into the app), `rules.md` (appended to the app's AGENTS.md).
- `scripts/smoke.mjs` — end-to-end test. Run it after every change: `node scripts/smoke.mjs`.

Rules:

- Generated app code must be plain, idiomatic Bun/Hono/Drizzle/React — no framework magic in the app.
- Any new guard rule goes into `crmrails check` **and** the rules text, and gets a smoke test that breaks it on purpose.
- Messages printed for agents are short, say what is wrong and how to fix it.
