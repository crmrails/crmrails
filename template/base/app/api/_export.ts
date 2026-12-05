// Lists as files: CSV and Excel (.xlsx), written here without libraries. Each generated list has
// GET /api/<plural>/export?format=csv|xlsx&<the list's filters>: the same owner filter and filters as the list (listWhere).
//   return sendTable(c, f.format, 'cars', rows, [
//     { title: t('Name'), value: (r) => r.name },
//     { title: t('Added'), value: (r) => r.createdAt, kind: 'datetime' },
//   ])
// kind: 'money' takes units (priceCents / 100) and writes a number with two decimals.
// Dates are UTC days; times are shown in APP_TZ when it is set (as in .env), else in UTC.
// Columns app/rights.ts hides from the person's role come out empty.
import type { Context } from 'hono'
import { hiddenFields, strip } from './_rights'

export type Cell = string | number | boolean | Date | null | undefined
export type ExportColumn<T> = { title: string; value: (row: T) => Cell; kind?: 'money' | 'date' | 'datetime' }
export type ExportFormat = 'csv' | 'xlsx'

/** The most rows one export returns; a bigger table is exported in parts with the filters. */
export const EXPORT_MAX = 10_000

/** A moment as wall-clock time in APP_TZ (or UTC), returned as a Date whose UTC fields are that time. */
function wallClock(d: Date): Date {
  const zone = process.env.APP_TZ
  if (!zone) return d
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  )
  return new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)))
}

/** A cell as text: dates as 2026-05-01, times as 2026-05-01 10:30, booleans as true/false. */
function asText(v: Cell, kind?: ExportColumn<unknown>['kind']): string {
  if (v == null) return ''
  if (v instanceof Date) {
    const iso = (kind === 'datetime' ? wallClock(v) : v).toISOString()
    return kind === 'datetime' ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10)
  }
  if (kind === 'money' && typeof v === 'number') return v.toFixed(2)
  return String(v)
}

/**
 * CSV (comma, double quotes, CRLF) with a byte-order mark so Excel reads UTF-8. A text cell that starts with
 * = + - @ gets a leading ' so a spreadsheet does not run it as a formula.
 */
export function toCsv<T>(rows: T[], columns: ExportColumn<T>[]): string {
  const cell = (s: string) => {
    const safe = typeof s === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
  }
  const lines = [columns.map((c) => cell(c.title)).join(',')]
  for (const r of rows) lines.push(columns.map((c) => cell(asText(c.value(r), c.kind))).join(','))
  return '﻿' + lines.join('\r\n') + '\r\n'
}

const xml = (s: string) =>
  s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** A, B, …, Z, AA, AB… */
function columnName(i: number): string {
  let s = ''
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s
  return s
}

// Cell styles of styles.xml below: 1 bold header, 2 date, 3 date and time, 4 money (#,##0.00).
const STYLE = { header: 1, date: 2, datetime: 3, money: 4 } as const

function sheetXml<T>(rows: T[], columns: ExportColumn<T>[]): string {
  const out: string[] = []
  const text = (ref: string, s: string, style = 0) => `<c r="${ref}" t="inlineStr"${style ? ` s="${style}"` : ''}><is><t xml:space="preserve">${xml(s)}</t></is></c>`
  out.push(`<row r="1">${columns.map((c, i) => text(`${columnName(i)}1`, c.title, STYLE.header)).join('')}</row>`)
  rows.forEach((r, n) => {
    const line = n + 2
    const cells = columns.map((c, i) => {
      const ref = `${columnName(i)}${line}`
      const v = c.value(r)
      if (v == null || v === '') return ''
      if (v instanceof Date) {
        // Excel counts days from 1899-12-30; a time is the fraction of the day.
        const at = c.kind === 'datetime' ? wallClock(v) : v
        return `<c r="${ref}" s="${c.kind === 'datetime' ? STYLE.datetime : STYLE.date}"><v>${at.getTime() / 86_400_000 + 25_569}</v></c>`
      }
      if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"${c.kind === 'money' ? ` s="${STYLE.money}"` : ''}><v>${v}</v></c>`
      if (typeof v === 'boolean') return `<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`
      return text(ref, String(v))
    })
    out.push(`<row r="${line}">${cells.join('')}</row>`)
  })
  const cols = columns.map((_, i) => `<col min="${i + 1}" max="${i + 1}" width="18" customWidth="1"/>`).join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${cols}</cols><sheetData>${out.join('')}</sheetData></worksheet>`
  )
}

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts>' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="5">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'

/** A zip archive with the files stored as they are (no compression): enough for .xlsx, and no library. */
function zip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = new TextEncoder().encode(f.name)
    const crc = Bun.hash.crc32(f.data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(4, 20, true)
    local.setUint16(6, 0x0800, true) // file names in UTF-8
    local.setUint16(8, 0, true) // stored
    local.setUint16(10, 0, true)
    local.setUint16(12, 0x21, true) // 1980-01-01
    local.setUint32(14, crc, true)
    local.setUint32(18, f.data.length, true)
    local.setUint32(22, f.data.length, true)
    local.setUint16(26, name.length, true)
    local.setUint16(28, 0, true)
    parts.push(new Uint8Array(local.buffer), name, f.data)
    const entry = new DataView(new ArrayBuffer(46))
    entry.setUint32(0, 0x02014b50, true)
    entry.setUint16(4, 20, true)
    entry.setUint16(6, 20, true)
    entry.setUint16(8, 0x0800, true)
    entry.setUint16(10, 0, true)
    entry.setUint16(12, 0, true)
    entry.setUint16(14, 0x21, true)
    entry.setUint32(16, crc, true)
    entry.setUint32(20, f.data.length, true)
    entry.setUint32(24, f.data.length, true)
    entry.setUint16(28, name.length, true)
    entry.setUint32(42, offset, true)
    central.push(new Uint8Array(entry.buffer), name)
    offset += 30 + name.length + f.data.length
  }
  const size = central.reduce((n, p) => n + p.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, files.length, true)
  end.setUint16(10, files.length, true)
  end.setUint32(12, size, true)
  end.setUint32(16, offset, true)
  const all = [...parts, ...central, new Uint8Array(end.buffer)]
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of all) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** One worksheet named `sheet`, the column titles in bold on a frozen first row. */
export function toXlsx<T>(sheet: string, rows: T[], columns: ExportColumn<T>[]): Uint8Array {
  const enc = (s: string) => new TextEncoder().encode(s)
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  const name = xml(sheet.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31) || 'Sheet1')
  return zip([
    {
      name: '[Content_Types].xml',
      data: enc(
        head +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
          '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
          '</Types>',
      ),
    },
    {
      name: '_rels/.rels',
      data: enc(head + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    },
    {
      name: 'xl/workbook.xml',
      data: enc(head + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${name}" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: enc(
        head +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
          '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
          '</Relationships>',
      ),
    },
    { name: 'xl/worksheets/sheet1.xml', data: enc(sheetXml(rows, columns)) },
    { name: 'xl/styles.xml', data: enc(STYLES) },
  ])
}

/** The rows as a download: <name>-<today>.csv or .xlsx. */
export function sendTable<T>(c: Context, format: ExportFormat, name: string, rows: T[], columns: ExportColumn<T>[]): Response {
  const hide = hiddenFields(c.req.raw)
  if (hide.length) rows = rows.map((r) => strip(r, hide) as T)
  const file = `${name}-${new Date().toISOString().slice(0, 10)}.${format}`
  c.header('content-disposition', `attachment; filename="${file}"`)
  if (format === 'xlsx') {
    c.header('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    return c.body(toXlsx(name, rows, columns).buffer as ArrayBuffer)
  }
  c.header('content-type', 'text/csv; charset=utf-8')
  return c.body(toCsv(rows, columns))
}
