# Reports, CSV and Excel export, print forms

## Reports: a sum or a count by period or by field, with a chart

    bunx crmrails add report sales --from deals --group closedOn:month --sum amount --where stage=won
    bunx crmrails add report pipeline --from deals --group stage --count

- `--group <field>`: one bar per value of an enum, status, bool, text, int or link field (a link shows the linked name). `--group <date field>:day|week|month` (weeks start on Monday; `createdAt` works too): one point per period, 0 where nothing was.
- `--sum <int or money field>` (money in cents) or `--count`; `--where field=value` keeps only those rows; `--period <date field>` is what the page's from/to narrow (default: the grouped date, else the first date field, else createdAt); `--chart bar|line`.
- It writes `app/api/<name>Report.ts`: `GET /api/reports/<name>?from=YYYY-MM-DD&to=YYYY-MM-DD` (both optional, days included) answers `{ rows: [{ key, label, value }], total }`; the page `/#/reports/<name>` (from/to, this month, last month, this year, all time; a chart and a Table tab); and `app/test/<name>-report.test.ts` (numbers per manager, the admin's, another organization's none).
- Who sees what is as in the list of the table: owned rows through `visibleTo` (a manager's numbers count only their rows), shared tables the same for everyone, organizations always apart.
- Days: a date field is its own day; a datetime field or createdAt falls on its day in `APP_TZ` (today's offset is used for the whole period), or in UTC without it.
- A report written by hand: put `// crmrails:report` on the first line of its API file. check calls its GET routes as manager B (and as an admin and a manager of another organization), has manager A add rows to every owned table (and organization A to its shared tables), and fails if B's answer changes. Files named like report, dashboard or stats are checked the same way.
- `Chart` from `app/ui/kit.tsx` draws one series as SVG: `<Chart rows={rows} kind="bar" name={(r) => t(r.key)} format={money} nameTitle={t('Stage')} valueTitle={t('Amount')} />`; rows are `{ key, value }`. Several series in one chart, or a pie, are not in the kit.

## CSV and Excel

Every list made by `add entity` has `GET /api/<plural>/export?format=csv|xlsx` with the list's filters (`?q=`, `?stage=`, `?clientId=`, dates): the same `listWhere` as `GET /`, so the file never holds a row the list would not show. Newest first, at most `EXPORT_MAX` (10 000) rows. The list page's CSV and Excel buttons send the filters it shows.

- Columns: ID, the fields (money in units, enum values as shown, linked names), Added. Change them in the `/export` route of `app/api/<plural>.ts`; totals from `add total` are not in the file unless you add them there.
- `app/api/_export.ts` writes both formats without a library: CSV in UTF-8 with a BOM (Excel reads it), comma-separated, and a text that starts with `= + - @` gets a leading `'`; .xlsx is one sheet with bold, frozen titles, dates as dates and money as numbers.

## Print forms: a record on paper or as a PDF

    bunx crmrails add print invoices --template invoice --lines invoiceLines

- `GET /api/print/<table>/<template>/:id` is an HTML page for A4 paper (print CSS). Its "Print or save as PDF" button opens the browser's print dialog, where "Save as PDF" makes the file; there is no PDF engine on the server. The record page gets a Print button.
- `--template invoice`, `work-order` or `receipt` sets the heading and the lines to sign; any other name is shown as the heading. `--title Счёт` names it. `--lines <child>`: the record's child rows (by `--parent` or a link) as a table with the total of their first money field (it does not multiply quantity by price).
- Access is the record's: 404 for a row the user cannot open. Put the company's name and details in `ISSUER` at the top of the generated file; the layout is `printPage` in `app/api/_print.ts` (values are escaped).
