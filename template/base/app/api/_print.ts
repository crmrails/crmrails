// Print forms (crmrails add print): one record as an HTML page laid out for paper. The browser prints it, or saves it as
// a PDF with "Save as PDF" in its print dialog; there is no PDF engine on the server.
//   return c.html(printPage({ title: t('Invoice'), issuer: ISSUER, date: row.createdAt, fields: [{ label: t('Customer'), value: row.customerName }] }))
// Values are escaped (hono/html); the issuer block at the top comes from ISSUER in the generated file.
import { html, raw } from 'hono/html'
import { CURRENCY, LANG, LOCALE, t } from '../i18n'

export type PrintValue = string | number | null | undefined
export type PrintTable = {
  columns: { title: string; right?: boolean }[]
  rows: PrintValue[][]
  /** The line under the table, e.g. { label: t('Total'), value: money(sum) }. */
  total?: { label: string; value: PrintValue }
}
export type PrintForm = {
  title: string
  /** Who issues the document: name and one or more lines of details (address, tax number, bank). */
  issuer: { name: string; details: string[] }
  /** Day of the document. */
  date: Date
  fields: { label: string; value: PrintValue }[]
  table?: PrintTable
  /** Lines to sign under the table, e.g. [t('Issued by'), t('Received by')]. */
  signatures?: string[]
}

/** Integer cents as money, as on the pages: printMoney(12345) → '$123.45'. */
export const printMoney = (cents: number | null | undefined) => (cents == null ? '' : new Intl.NumberFormat(LOCALE, { style: 'currency', currency: CURRENCY }).format(cents / 100))
/** A day as the pages write it: printDate(row.dueOn) → '05/01/2026' (en), '01.05.2026' (ru). Dates are UTC days (no zone). */
export const printDate = (d: Date | string | number | null | undefined) => (d == null ? '' : new Date(d).toLocaleDateString(LOCALE, { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC' }))
/** A day and time in APP_TZ (as set in .env), else UTC, as the pages write it. */
export const printDateTime = (d: Date | string | number | null | undefined) =>
  d == null ? '' : new Date(d).toLocaleString(LOCALE, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: process.env.APP_TZ || 'UTC' })

// Paper first: A4 with 16 mm margins, black on white, thin rules; on screen the same sheet on a grey desk.
const CSS = `
@page { size: A4; margin: 16mm; }
* { box-sizing: border-box; }
body { margin: 0; background: #eef0f3; color: #111; font: 11pt/1.45 system-ui, -apple-system, 'Segoe UI', sans-serif; }
.sheet { width: 210mm; min-height: 297mm; margin: 12mm auto; padding: 16mm; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.15); }
.bar { width: 210mm; margin: 12mm auto -6mm; display: flex; justify-content: flex-end; gap: 8px; }
.bar button { font: inherit; padding: 6px 14px; border: 1px solid #c8ccd2; background: #fff; border-radius: 6px; cursor: pointer; }
header { display: flex; justify-content: space-between; gap: 12mm; border-bottom: 1.5pt solid #111; padding-bottom: 5mm; margin-bottom: 7mm; }
.issuer strong { font-size: 12pt; }
.issuer div, .muted { color: #555; font-size: 9.5pt; }
h1 { font-size: 18pt; margin: 0 0 1mm; text-align: right; }
.date { text-align: right; color: #555; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 1.5mm 8mm; margin: 0 0 8mm; }
dt { color: #555; }
dd { margin: 0; }
table { width: 100%; border-collapse: collapse; margin-bottom: 4mm; }
thead { display: table-header-group; }
th { text-align: left; font-weight: 600; font-size: 9.5pt; border-bottom: 1pt solid #111; padding: 2mm 2mm 2mm 0; }
td { border-bottom: .5pt solid #c8ccd2; padding: 2mm 2mm 2mm 0; vertical-align: top; }
tr { break-inside: avoid; }
.right { text-align: right; padding-right: 0; }
tfoot td { border-bottom: none; font-weight: 700; padding-top: 3mm; }
.signs { display: grid; grid-template-columns: repeat(auto-fit, minmax(60mm, 1fr)); gap: 12mm; margin-top: 18mm; break-inside: avoid; }
.signs div { border-top: .75pt solid #111; padding-top: 1.5mm; color: #555; font-size: 9.5pt; }
@media print {
  body { background: #fff; }
  .sheet { width: auto; min-height: 0; margin: 0; padding: 0; box-shadow: none; }
  .bar { display: none; }
}
`

/** The whole HTML document of one print form. */
export function printPage(p: PrintForm) {
  const text = (v: PrintValue) => (v == null ? '' : String(v))
  const cell = (v: PrintValue, right?: boolean) => (right ? html`<td class="right">${text(v)}</td>` : html`<td>${text(v)}</td>`)
  const table = p.table
  return html`<!doctype html>
<html lang="${LANG}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${p.title}</title>
    <style>
      ${raw(CSS)}
    </style>
  </head>
  <body>
    <div class="bar"><button type="button" onclick="window.print()">${t('Print or save as PDF')}</button></div>
    <main class="sheet">
      <header>
        <div class="issuer">
          <strong>${p.issuer.name}</strong>
          ${p.issuer.details.map((d) => html`<div>${d}</div>`)}
        </div>
        <div>
          <h1>${p.title}</h1>
          <div class="date">${printDate(p.date)}</div>
        </div>
      </header>
      <dl>${p.fields.map((f) => html`<dt>${f.label}</dt><dd>${text(f.value) || '—'}</dd>`)}</dl>
      ${table
        ? html`<table>
            <thead>
              <tr>${table.columns.map((c) => (c.right ? html`<th class="right">${c.title}</th>` : html`<th>${c.title}</th>`))}</tr>
            </thead>
            <tbody>
              ${table.rows.map((r) => html`<tr>${r.map((v, i) => cell(v, table.columns[i]?.right))}</tr>`)}
            </tbody>
            ${table.total
              ? html`<tfoot>
                  <tr><td colspan="${Math.max(1, table.columns.length - 1)}">${table.total.label}</td><td class="right">${text(table.total.value)}</td></tr>
                </tfoot>`
              : ''}
          </table>`
        : ''}
      ${p.signatures?.length ? html`<div class="signs">${p.signatures.map((s) => html`<div>${s}</div>`)}</div>` : ''}
    </main>
  </body>
</html>`
}
