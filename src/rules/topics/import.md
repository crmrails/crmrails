# Moving data out of a SaaS or a spreadsheet

1. `bunx crmrails add external <table>...` for each table you fill (`add entity ... --external` for new ones): rows keep the source id, so a second import updates them instead of adding them again.
2. From the service's API docs write `imports/<service>.json`: `baseUrl`; `auth` naming a `.env` variable (`{ "type": "bearer", "env": "NAME" }`; `header`/`query` also take `"name"`, `basic` takes `userEnv` + `passwordEnv`) — the user puts the key in `.env`, never in the config; per table `endpoint`, `pagination` (`page`, `offset`, `cursor` or `link`), `items` (where the list is in the answer), `id`, `fields` (a path like `a.b.0.c`, or `{ "path", "transform", "map", "default" }`, or `{ "template": "{first} {last}" }`, or `{ "ref": "<imported parent table>", "path" }`).
3. A file: `"file": "data/x.xlsx"` (`"sheet"`, `"items"` for JSON) instead of `baseUrl`; columns named like the fields need no config: `bunx crmrails import contacts people.csv --id Email` (the id column, in any case, still fills its field: Email lands in `email` too).
4. Import parents first (companies → contacts → deals). `--dry-run` first: fix the mapping until `rejects` are rows that are really bad, then run without it.
5. Run again after a stop: it continues from the saved page. `bunx crmrails undo` reverts the last import. Full report: `.crmrails/imports/`.

Example configs for HubSpot, Pipedrive, Acuity Scheduling, Zoho Inventory and Zendesk, written from their public API docs and not tested against live accounts: `bunx crmrails import --init <service>` copies one to `imports/` and lists the `.env` names to ask for. Rename `entities` to the app's tables and check every path with `--dry-run`.

## A team, not one person

- Owner per row: `"ownerId": { "path": "responsible_user_id", "users": { "123": "anna@example.com" } }` (source user id → e-mail of an app user), or `"usersFrom": { "endpoint": "/users", "items": "...", "id": "id", "email": "email" }` (read the source's users), or `"users": "email"` when the path gives the e-mail. Add the app users first. Unmapped owners fall back to `--owner` (default: the first admin) and are listed in `owners.unmapped`; tell the user who is missing. A mapped owner follows the source on the next run; a fallback never takes a row from its owner.
- Without a mapping, a row of an entity with an owned `--parent` (or `ownerFrom`) gets the owner of the row it links to, as in the app.

## APIs that are not plain GET lists

- POST lists: `"method": "POST", "body": { ... }`; `page`/`offset`/`cursor` and `sizeParam` then go in the body (`"param": "page.number"` sets a nested key; `"in": "query"` keeps them in the URL). An empty answer (HTTP 204) ends the list.
- `{NAME}` in `baseUrl` or `endpoint` is read from `.env` and hidden in messages and saved positions: a webhook token in the path (`https://{B24_DOMAIN}/rest/{B24_WEBHOOK}`), an account id.
- OAuth2: `"auth": { "type": "oauth2", "tokenUrl", "accessTokenEnv", "body": { "grant_type": "refresh_token" }, "bodyEnv": { "client_id": "X_CLIENT_ID", "client_secret": "X_CLIENT_SECRET", "refresh_token": "X_REFRESH_TOKEN" } }` (`"format": "json"` for a JSON token request; `"scheme": "Zoho-oauthtoken"` when the token is not sent as Bearer). On a 401 import asks `tokenUrl` for a new access token. When `bodyEnv` has a `refresh_token`, it stops first and says so: many services accept a refresh token once, so the new one must be saved. Ask the user whether `.env` may be updated; after a yes, run with `--save-tokens`. Tokens are written nowhere else.

## Balances and history

- Opening balances (stock, debts) go into a ledger (`add entity moves ... --ledger --kind in,out`) as one row per item: `"opening": true`, `id` = the item's id (stored as `opening:<id>`, so a second run replaces the row instead of adding one). A signed balance: `"qty": { "path": "stock", "transform": ["int", "abs"] }`, `"kind": { "path": "stock", "transform": "sign", "map": { "+": "in", "-": "out" } }`. Two rows for one item are rejected; with several warehouses make `id` a template (`"{item.id}/{store.id}"`). Import it once, at the switch date, after the items.
- Comments and notes: `bunx crmrails add comments deals` makes `dealComments` (with the external columns); link with `{ "ref": "deals", "path": "deal_id" }`, keep the date with `"createdAt": { "path": "created_at", "transform": "date" }` and map the author into `createdBy` like an owner (`"users"`/`"usersFrom"`; unmapped authors fall back to `--owner`). A comment is seen by whoever sees its deal. When the source lists them per record, `"forEach": "deals"` asks once per imported deal, with `{parent}` (the deal's external id) in `endpoint` or `body` and in `"path": "$parent"`.
- Tasks: `bunx crmrails add tasks --on deals` (external columns included); `ownerId` mapped from the task's responsible user is its assignee. Recipes for both: `crmrails help crm`.
