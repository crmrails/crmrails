# Invoices: quotes, credit notes, lines and tax, paid in parts

    bunx crmrails add entity clients name:text:required email:email rate:money
    bunx crmrails add invoices --customer clients

    bunx crmrails add entity visits day:date:required hours:int:required client:ref:clients:required note:text
    bunx crmrails add invoices --from visits --qty hours --price rate

    bunx crmrails add entity memberships student:text:required fee:money:required client:ref:clients:required status:enum:active,paused
    bunx crmrails add invoices --monthly memberships --price fee --when status=active

    bunx crmrails add accounts client --record clients --sees visits
    bunx crmrails add invoices --accounts client

- One table `invoices` for invoices, quotes and credit notes (`kind`), lines in `invoiceLines`, tax rates in `taxRates` (`app/db/invoices.ts`). A document belongs to the owner of its customer (`--customer`: an entity with an owner); its lines carry the same owner and customer. A document for someone else's customer needs `reassign` on `invoices` in `app/rights.ts`; lines are added, changed and removed with the role's right on `invoiceLines` too.
- Numbers: `INV-2026-0001`, `Q-…`, `CN-…` (`PREFIX` in `app/api/_invoices.ts`; `--prefix` on the first call), per kind and year of `issuedOn` (`APP_TZ`), taken inside the transaction that inserts the document: two made at once never share one, a failed write leaves no gap. There is no delete: a document is voided and keeps its number. The sequence is one for the whole app, so `'invoices.number'` is in `GLOBAL_UNIQUE` of `app/rights.ts`.
- Sums in one place, `app/api/_invoice-math.ts`, integer cents: quantity (thousandths: 1.5 h) × unit price, less the line's discount (%), then its tax rate, exclusive (added) or inclusive (already in the price). `ROUNDING = 'line'` rounds each line's tax; `'document'` rounds each rate once on the sum of its lines. Halves round away from zero. `recompute()` writes `subtotalCents` (without tax, after discounts), `discountCents`, `taxCents`, `totalCents` and `taxes` (per rate) after every change of a line; a request never sets them.
- Tax rates are data: /#/tax-rates (admins add and change them, everyone reads), several rates, inclusive or not, one default for lines made from records. A line keeps a copy of its rate.
- Statuses (`MOVES`): invoice draft → sent → partly_paid → paid, or void; quote draft → sent → accepted | declined, or void; a credit note is issued sent. Anything else answers 409. Only a draft's lines and dates change; a document with payments or credit notes is credited, not voided; one with a payment pending at the provider is voided once it is paid or has failed.
- Send (`POST /api/invoices/:id/send`): the document goes by `notify()` to the customer's e-mail field and to its accounts (`--accounts`), with its lines, sums and, for an invoice, a pay link for what is still owed.
- Payments: the ledger of `crmrails help payments` (added if missing), `PAYABLE.invoices` of kind `balance`: each charge asks for what is owed now (total − paid − credited); a verified webhook, "Mark paid" on a charge, or `POST /:id/mark-paid { amountCents }` (a bank transfer, part of the invoice) is recorded, and `settle()` sets `paidCents`, `creditedCents` and the status in the same transaction. When what is owed changes while a charge is pending at the provider, `followOwed` (`app/api/_billing.ts`) sets that charge aside (`SUPERSEDED`) and the next Pay gets a charge of what is owed now; "Mark paid" on a charge takes what is owed now; a late payment of a charge set aside is recorded with the overpayment noted in `problem`.
- Credit note: `POST /:id/credit {}` for every line, or `{ lines: [{ lineId, quantity }] }`; together they never exceed the invoice. Quote to invoice: `POST /:id/invoice` (a sent or accepted quote, once; it becomes accepted).
- `--from <table>`: `POST /api/invoices/from/<table> { customerId, until? }` makes a draft of the customer's rows not invoiced yet (`--qty` an int field, `--per 60` for minutes, `--price` a money field of the row or of the customer); each line remembers its row (`source`), so a row is invoiced once until that invoice is voided. Code: `SOURCES` in `app/api/_invoices.ts`.
- `--monthly <table>`: `app/jobs/<table>Invoices.ts` on the 1st at 06:00 makes one invoice per customer with the rows of that month (`MONTHLY`, `--when` picks them), sends it, and never makes a second one for the same customer, table and month.
- PDF and paper: `GET /api/invoices/:id/pdf` (`app/api/_pdf.ts`: Helvetica, Latin letters; Cyrillic is written in Latin letters there) and `/:id/print` (HTML on `printPage`, any script; the browser saves it as PDF). `ISSUER` at the top of `app/api/_invoices.ts` is your company's name and details.
- Accounts (`--accounts <kind>`, whose record is the customer table): `/api/<kind>-invoices` lists their customer's documents once sent, with lines, the PDF and `POST /:id/pay` (the provider gets what is owed). `ACCOUNT_RIGHTS.<kind>` gets `invoices` and `invoiceLines` by `customerId`.
- Pages: /#/invoices (filters, what is owed and overdue), /#/invoices/<id> (lines, send, pay, credit, print), an Invoices tab on the customer's page; `GET /api/invoices/summary` gives the sums for a dashboard (null for a role that may not see the amounts).

In routes you write: find a document with `and(eq(invoices.id, id), visibleTo(user, invoices.ownerId))`, its lines with `and(linesOf(doc), visibleTo(user, invoiceLines.ownerId))` (or `loadView`), change it only through the functions of `app/api/_invoices.ts`.

`crmrails check` plants documents and lines for managers A and B and for two accounts, and calls every route (JSON, the printable page and the PDF are read alike); it pays a sent invoice with the fake provider, compares B's numbers before and after A makes documents with `GLOBAL_UNIQUE`, puts a line of A's on B's own document, and runs each monthly job on fees of two customers, reading whom each message went to.

Not here: apps with organizations (`--tenants`), several currencies, e-invoicing formats (XRechnung, Factur-X, SAF-T) and fiscal receipts, recurring invoices other than `--monthly`; reminders of overdue invoices are a job you write (`crmrails add job`, the query of `?overdue=1`).
