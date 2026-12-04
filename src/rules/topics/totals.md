# Totals: stock, debts, invoice sums, points, counts

A number computed from child rows. `add total` writes it as one SQL expression in `app/db/totals.ts`, adds it to `GET /api/<table>` and `/api/<table>/:id`, shows it in the list and on the record page, and writes `app/test/<table>-<name>.test.ts`.

    bunx crmrails add entity items name:text:required sku:text:required:unique --shared
    bunx crmrails add entity moves qty:int:required --parent items --shared --ledger --kind in,out
    bunx crmrails add total items.stock sum:moves.qty --min 0

    bunx crmrails add entity entries amount:money:required note:text --parent tenants --ledger --kind charge,payment
    bunx crmrails add total tenants.debt sum:entries.amount

- `sum:<child>.<int or money field>` or `count:<child>`. The child links to the table by `--parent` or a `ref:` field; `--by <field>` picks one when there are two. `items.stock = sum(moves.qty)` is read too (quote it: parentheses).
- Signs: on a ledger made with `--kind in,out` the first kind adds and the others subtract, so amounts stay positive (`--kind in,return/out,writeoff`: before `/` add, after subtract). Other entities: an enum field and `--sign kind` (same rule; `--sign kind:in/out` to say it).
- `--where stage=won` (or `where stage=won`): only child rows with that value (on a ledger's kind, `--where kind=charge`, unsigned), e.g. `add total clients.open count:deals --where stage=new --max 3`.
- `--min n`, `--max n` (money in cents): each write to the child (POST; PATCH and DELETE too unless it is a ledger) runs in `db.transaction(..., { behavior: 'immediate' })` and calls `checkTotals(tx, row)` in `app/api/<child>.ts` after the write. Outside the bound it answers 409 (`stock cannot go below 0`) and the write is undone. The generated test sets the total at the bound and checks that one more write is refused and nothing is saved.
- Only writes through that file are checked; `crmrails import` and endpoints you write yourself are not.
- A bound refuses any write that leaves the total outside it, so if old data is already outside, writes for that row are refused until one brings it back inside.
- The total counts every child row, whoever owns it.
- `add total` edits generated files; if one was changed so much that it cannot, it stops before writing and says what to add by hand.
- By hand: build the subquery with `QueryBuilder` as `app/db/totals.ts` does. A column put straight into ``sql`(select … ${items.id})` `` loses its table name in a select from one table (`"id"`, the child's own id), so every row gets the same wrong number; `crmrails check` reports that (`check: "sql"`).

## Over a period, and totals made of totals

    bunx crmrails add total members.hoursThisYear sum:entries.hours --period year
    bunx crmrails add total members.feesThisMonth sum:fees.amount --period month --date chargedOn
    bunx crmrails add total members.paidSinceRenewal sum:payments.amount --period renewedOn
    bunx crmrails add total tools.out count:loans --where status=out
    bunx crmrails add total tools.available calc:copies-out

- `--period year|month|week`: only the child rows of this calendar period (`APP_TZ`), by the child's date field (`--date <field>` when it has several; `createdAt` when it has none). `--period <date field of the table>`: the child rows from that day of the row on (none while it is empty).
- A total over a period is a function in `app/db/totals.ts` (`memberHoursThisYear()`), so the period is taken on every request; code that selects it calls it.
- `calc:a-b+c`: other totals of the same table and its int/money columns (an empty column counts 0); money and counts do not mix. It has no `--min`/`--max`: put the bound on its parts. Its test gives each part child rows and checks the sum.
- Accounts of that table (`add accounts … --record <table>`) see each total on their summary page; `add view` filters by them (`--where 'hoursThisYear<10'`); `add catalog` shows them to visitors (`--fields available`).
