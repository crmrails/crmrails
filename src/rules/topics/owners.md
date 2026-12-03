# Who owns a row, and what a duplicate tells others

## The owner of a new row

On an owned table (no `--shared`) every row has `ownerId`: managers see their own rows, admins see all.

`add entity` decides who owns a new row:

1. `--parent <table>`, when that table is owned: the parent row's owner.
2. Otherwise the first required link to an owned table (`client:ref:clients:required`): that row's owner.
3. Otherwise whoever adds the row.

So when an admin adds a car to a manager's client, the car is the manager's, and the manager sees it. Moving the row to another client (PATCH `clientId`) moves it to that client's owner. A row keeps its owner when the client is later given to someone else; move its rows too.

`--owner-from <link>` picks another required link; `--owner-from creator` keeps "whoever adds it" (the admin's car then stays the admin's and the manager does not see it). `crmrails try` checks the rule as it was generated (`ownerFrom` in `crmrails.json`).

## `:unique` and what a 409 says

- `vin:text:unique` on an owned table: unique among one owner's rows. Two managers may each store the same value; the 409 only ever comes from your own rows, so it tells you nothing about other people's data.
- `vin:text:unique:global`: unique in the whole table, for things the real world has one of (VIN, SKU, invoice number). The trade-off: the 409 tells any signed-in user that the value exists somewhere, so they can check whether a VIN is in the database. It says nothing more: the answer is `{ "error": "vin already exists" }`, without the row, its id or its owner. Do not use `:global` for data that is private between managers (clients' phones and e-mails).
- On a `--shared` table everyone sees every row anyway, so `:unique` is unique in the whole table.

SQLite compares text exactly: `abc` and `ABC` are different values.
