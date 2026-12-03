# Moving data out of a SaaS or a spreadsheet

1. `bunx crmrails add external <table>...` for each table you fill (`add entity ... --external` for new ones): rows keep the source id, so a second import updates them instead of adding them again.
2. From the service's API docs write `imports/<service>.json`: `baseUrl`; `auth` naming a `.env` variable (`{ "type": "bearer", "env": "NAME" }`; `header`/`query` also take `"name"`, `basic` takes `userEnv` + `passwordEnv`) — the user puts the key in `.env`, never in the config; per table `endpoint`, `pagination` (`page`, `offset`, `cursor` or `link`), `items` (where the list is in the answer), `id`, `fields` (a path like `a.b.0.c`, or `{ "path", "transform", "map", "default" }`, or `{ "template": "{first} {last}" }`, or `{ "ref": "<imported parent table>", "path" }`).
3. A file: `"file": "data/x.xlsx"` (`"sheet"`, `"items"` for JSON) instead of `baseUrl`; columns named like the fields need no config: `bunx crmrails import contacts people.csv --id Email`.
4. Import parents first (companies → contacts → deals). `--dry-run` first: fix the mapping until `rejects` are rows that are really bad, then run without it.
5. Run again after a stop: it continues from the saved page. `bunx crmrails undo` reverts the last import. Full report: `.crmrails/imports/`.
