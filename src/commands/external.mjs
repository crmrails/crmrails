// crmrails add external <table> [<table> ...]: adds externalSource / externalId and a unique index on the pair to
// existing tables in app/db, so `crmrails import` can update rows it imported before instead of adding them again.
// (`crmrails add entity ... --external` writes the same columns into a new table.)
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot } from '../lib/project.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { CORE_IMPORT, TABLE_FN } from '../lib/dialect.mjs'

export const EXTERNAL_COMMENT = "// Where the row came from (crmrails import): the source's name and the row's id there."
export const EXTERNAL_COLUMNS = ["externalSource: text('external_source'),", "externalId: text('external_id'),"]
// In an app with organizations two organizations may import the same source ids: unique per organization.
export const externalIndex = (sql, perOrg = false) => `uniqueIndex('${sql}_external').on(${perOrg ? 't.orgId, ' : ''}t.externalSource, t.externalId)`

const BY_HAND = (name) =>
  `add these to the columns of ${name} by hand:\n    ${EXTERNAL_COMMENT}\n    ${EXTERNAL_COLUMNS.join('\n    ')}\n  and ${externalIndex('<sql name>')} to its indexes, then run bunx crmrails db`

/** Index of the bracket that closes the one at `open`; strings and comments are skipped. */
export function matchClose(text, open) {
  const pairs = { '(': ')', '{': '}', '[': ']' }
  const stack = []
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '/' && text[i + 1] === '/') i = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i)
    else if (ch === '/' && text[i + 1] === '*') i = text.indexOf('*/', i + 2) + 1
    else if (ch === "'" || ch === '"' || ch === '`') {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === '\\') i++
    } else if (pairs[ch]) stack.push(pairs[ch])
    else if (ch === ')' || ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return -1
      if (!stack.length) return i
    }
  }
  return -1
}

/** Whitespace before `at` on its line, if nothing else is there. */
function indentAt(text, at) {
  const lineStart = text.lastIndexOf('\n', at - 1) + 1
  const lead = text.slice(lineStart, at)
  return /^\s*$/.test(lead) ? lead : null
}

/** Insert `item` as the last element before the closing bracket at `close`, keeping the list's layout. */
export function appendItem(text, open, close, item) {
  const inner = text.slice(open + 1, close)
  if (!inner.includes('\n')) {
    const body = inner.trim().replace(/,$/, '')
    return text.slice(0, open + 1) + (body ? `${body}, ${item}` : item) + text.slice(close)
  }
  const closeIndent = indentAt(text, close) ?? ''
  const firstLine = inner.split('\n').find((l, i) => i > 0 && l.trim())
  const itemIndent = firstLine ? firstLine.match(/^\s*/)[0] : closeIndent + '  '
  const before = text.slice(0, close).trimEnd()
  const comma = before.endsWith(',') || before.endsWith(text[open]) ? '' : ','
  const lines = item.split('\n').map((l) => itemIndent + l)
  return `${before}${comma}\n${lines.join('\n')}\n${closeIndent}${text.slice(close)}`
}

/** The new text of `file` with the external columns added to table `name`, or throws with a fix. */
export function addExternalToTable(text, name) {
  const m = new RegExp(`export const ${name}\\s*=\\s*${TABLE_FN}\\(`).exec(text)
  if (!m) return null
  const open = m.index + m[0].length - 1
  const sql = text.slice(open).match(/^\(\s*['"`]([^'"`]+)['"`]/)?.[1]
  const objOpen = text.indexOf('{', open)
  const objClose = objOpen < 0 ? -1 : matchClose(text, objOpen)
  if (!sql || objClose < 0) throw new Error(`could not read the table ${name}; ${BY_HAND(name)}`)
  if (/\bexternalId\s*:/.test(text.slice(objOpen, objClose))) return text
  const perOrg = /\borgId\s*:/.test(text.slice(objOpen, objClose))
  text = appendItem(text, objOpen, objClose, `${EXTERNAL_COMMENT}\n${EXTERNAL_COLUMNS.join('\n')}`)

  // The third argument: (t) => [ ... ] gets one more index; without one it is added.
  const close = matchClose(text, open)
  const after = matchClose(text, text.indexOf('{', open)) + 1
  const rest = text.slice(after, close)
  const idx = externalIndex(sql, perOrg)
  const arrow = rest.match(/^\s*,\s*\(\s*(\w+)\s*\)\s*=>\s*\[/)
  if (arrow) {
    if (arrow[1] !== 't') throw new Error(`the indexes of ${name} use "${arrow[1]}" instead of "t"; ${BY_HAND(name)}`)
    const bOpen = after + arrow[0].length - 1
    text = appendItem(text, bOpen, matchClose(text, bOpen), idx)
  } else if (/^\s*,?\s*$/.test(rest)) {
    const indent = indentAt(text, close)
    const head = text.slice(0, after) + (indent !== null ? `,\n${indent}  (t) => [${idx}],\n${indent}` : `, (t) => [${idx}]`)
    text = head + text.slice(close)
  } else throw new Error(`the indexes of ${name} are written in a form crmrails does not edit; ${BY_HAND(name)}`)

  // text and uniqueIndex from drizzle-orm/sqlite-core (pg-core in a Postgres app).
  const imp = CORE_IMPORT.exec(text)
  if (!imp) throw new Error(`no import from drizzle-orm/sqlite-core next to ${name}; ${BY_HAND(name)}`)
  const names = imp[1].split(',').map((s) => s.trim()).filter(Boolean)
  for (const n of ['text', 'uniqueIndex']) if (!names.includes(n)) names.push(n)
  return text.slice(0, imp.index) + `import { ${names.join(', ')} } from 'drizzle-orm/${imp[2]}-core'` + text.slice(imp.index + imp[0].length)
}

export async function addExternal(tables) {
  if (!tables.length) throw new Error('usage: crmrails add external <table> [<table> ...]   e.g. crmrails add external companies contacts deals')
  const root = findRoot()
  const dir = join(root, 'app', 'db')
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts'))
  const plan = []
  for (const name of tables) {
    const file = files.find((f) => new RegExp(`export const ${name}\\s*=\\s*${TABLE_FN}\\(`).test(readFileSync(join(dir, f), 'utf8')))
    if (!file) throw new Error(`no table "${name}" in app/db (write the name as in "export const <name> = sqliteTable(")`)
    plan.push({ name, file })
  }
  const snap = takeSnapshot(root, `before add external ${tables.join(' ')}`)
  const changed = []
  for (const { name, file } of plan) {
    const path = join(dir, file)
    const before = readFileSync(path, 'utf8')
    const after = addExternalToTable(before, name)
    if (after === before) continue
    writeFileSync(path, after)
    changed.push(`${name} (app/db/${file})`)
  }
  const out = [changed.length ? `added externalSource, externalId and a unique index on the pair to: ${changed.join(', ')}` : 'every table listed has the columns already', `snapshot: ${snap} (undo with "crmrails undo")`]
  if (changed.length && hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
  else if (changed.length) out.push('next: bunx crmrails db')
  out.push('next: write imports/<service>.json and run bunx crmrails import <table> imports/<service>.json --dry-run')
  console.log(out.join('\n'))
  return 0
}
