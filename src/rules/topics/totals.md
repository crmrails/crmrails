# Totals: stock, debts, invoice sums, points, counts

A number computed from child rows. `add total` writes it as one SQL expression in `app/db/totals.ts`, adds it to `GET /api/<table>` and `/api/<table>/:id`, shows it in the list and on the record page, and writes `app/test/<table>-<name>.test.ts`.

    bunx crmrails add entity items name:text:required sku:text:required:unique --shared
    bunx crmrails add entity moves qty:int:required --parent items --shared --ledger --kind in,out
    bunx crmrails add total items.stock sum:moves.qty --min 0

    bunx crmrails add entity entries amount:money:required note:text --parent tenants --ledger --kind charge,payment
    bunx crmrails add total tenants.debt sum:entries.amount

- `sum:<child>.<int or money field>` or `count:<child>`. The child links to the table by `--parent` or a `ref:` field; `--by <field>` picks one when there are two. `items.stock = sum(moves.qty)` is read too (quote it: parentheses).
- Signs: on a ledger made with `--kind in,out` the first kind adds and the others subtract, so amounts stay positive (`--kind in,return/out,writeoff`: before `/` add, after subtract). Other entities: an enum field and `--sign kind` (same rule; `--sign kind:in/out` to say it).
- `--where stage=won` (or `where stage=won`): only child rows with that value, e.g. `add total clients.open count:deals --where stage=new --max 3`.
- `--min n`, `--max n` (money in cents): each write to the child (POST; PATCH and DELETE too unless it is a ledger) runs in `db.transaction(..., { behavior: 'immediate' })` and calls `checkTotals(tx, row)` in `app/api/<child>.ts` after the write. Outside the bound it answers 409 (`stock cannot go below 0`) and the write is undone. The generated test sets the total at the bound and checks that one more write is refused and nothing is saved.
- Only writes through that file are checked; `crmrails import` and endpoints you write yourself are not.
- A bound refuses any write that leaves the total outside it, so if old data is already outside, writes for that row are refused until one brings it back inside.
- The total counts every child row, whoever owns it.
- `add total` edits generated files; if one was changed so much that it cannot, it stops before writing and says what to add by hand.
- By hand: build the subquery with `QueryBuilder` as `app/db/totals.ts` does. A column put straight into ``sql`(select … ${items.id})` `` loses its table name in a select from one table (`"id"`, the child's own id), so every row gets the same wrong number; `crmrails check` reports that (`check: "sql"`).
