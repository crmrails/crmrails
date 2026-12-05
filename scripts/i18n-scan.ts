// Text people see must go through t() (app/i18n.ts). Run by scripts/smoke.mjs:  bun scripts/i18n-scan.ts [dir...]
// Scans the UI of template/base, template/activity, template/crm, template/payments, template/invoices, template/notifications, template/tenants and frozen/*/files: every .tsx/.ts under app/ui, transpiled by Bun so JSX
// becomes plain objects. A string with letters that is a JSX text child, or the value of title / label /
// placeholder / empty / alt, and is not inside a call (t('…')), is reported. Also checks pack.json inserts.
// Prints JSON: [{ file, text }]; exit code 1 when anything is found.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'

const root = join(import.meta.dir, '..')
const PROPS = /\b(children|title|label|placeholder|empty|alt):\s*/g
const LETTERS = /[A-Za-zА-Яа-яЁё]/

function files(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...files(full))
    else if (/\.(tsx|ts)$/.test(name) && !name.endsWith('.test.ts')) out.push(full)
  }
  return out
}

/** Read the string literal starting at code[i] (", ' or `); returns its end index and its visible text. */
function readString(code: string, i: number): { end: number; text: string } {
  const q = code[i]
  let j = i + 1
  let text = ''
  while (j < code.length && code[j] !== q) {
    if (code[j] === '\\') {
      text += code[j + 1]
      j += 2
      continue
    }
    if (q === '`' && code[j] === '$' && code[j + 1] === '{') {
      // skip the ${...} expression: only the literal parts of a template count as text
      let depth = 1
      j += 2
      while (j < code.length && depth) {
        if (code[j] === '{') depth++
        else if (code[j] === '}') depth--
        else if (code[j] === '"' || code[j] === "'" || code[j] === '`') j = readString(code, j).end
        j++
      }
      text += ' '
      continue
    }
    text += code[j]
    j++
  }
  return { end: j, text }
}

/** Strings with letters in the value expression that starts at `from`, outside any call or object. */
function literalsIn(code: string, from: number): string[] {
  const found: string[] = []
  const stack: string[] = []
  for (let i = from; i < code.length; i++) {
    const ch = code[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const s = readString(code, i)
      // A value compared against (mode === "signup") or a path ("/shop/p/") is not text people read.
      const compared = /[=!]=\s*$/.test(code.slice(Math.max(0, i - 6), i)) || /^\s*[=!]==?/.test(code.slice(s.end + 1, s.end + 6))
      if (!compared && !s.text.startsWith('/') && !stack.some((b) => b === '(' || b === '{') && LETTERS.test(s.text)) found.push(s.text)
      i = s.end
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') stack.push(ch)
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (!stack.length) break
      stack.pop()
    } else if (ch === ',' && !stack.length) break
    else if (ch === '\n' && !stack.length && /^\s*\w+:/.test(code.slice(i + 1, i + 80))) break
  }
  return found
}

const transpiler = new Bun.Transpiler({ loader: 'tsx', target: 'browser' })
const problems: { file: string; text: string }[] = []
// With folders as arguments, only those are scanned (the smoke test checks that a bad file is caught).
const only = process.argv.slice(2)
const uiDirs = only.length
  ? only
  : [join(root, 'template', 'base', 'app', 'ui'), join(root, 'template', 'activity', 'app', 'ui'), join(root, 'template', 'crm', 'app', 'ui'), join(root, 'template', 'payments', 'app', 'ui'), join(root, 'template', 'invoices', 'app', 'ui'), join(root, 'template', 'notifications', 'app', 'ui'), join(root, 'template', 'tenants', 'base', 'app', 'ui'), ...readdirSync(join(root, 'frozen')).map((p) => join(root, 'frozen', p, 'files', 'app', 'ui'))]
for (const file of uiDirs.flatMap(files)) {
  let code = ''
  try {
    code = transpiler.transformSync(readFileSync(file, 'utf8'))
  } catch (e) {
    problems.push({ file: relative(root, file), text: `cannot parse: ${String(e).split('\n')[0]}` })
    continue
  }
  for (const m of code.matchAll(PROPS)) {
    for (const text of literalsIn(code, m.index! + m[0].length)) problems.push({ file: relative(root, file), text: text.trim() })
  }
}
// Lines packs insert into pages (pages.ts entries, contact tabs).
for (const pack of only.length ? [] : readdirSync(join(root, 'frozen'))) {
  const path = join(root, 'frozen', pack, 'pack.json')
  if (!existsSync(path)) continue
  for (const ins of JSON.parse(readFileSync(path, 'utf8')).inserts ?? []) {
    if (!String(ins.file).startsWith('app/ui')) continue
    for (const m of String(ins.line).matchAll(/\b(title|label|placeholder|empty):\s*(['"`])((?:\\.|(?!\2).)*)\2/g)) {
      if (LETTERS.test(m[3])) problems.push({ file: `frozen/${pack}/pack.json`, text: m[3] })
    }
  }
}
console.log(JSON.stringify(problems, null, 1))
process.exit(problems.length ? 1 : 0)
