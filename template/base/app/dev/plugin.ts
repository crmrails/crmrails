// Development only. Bun's dev server loads this through bunfig.toml ([serve.static] plugins): every JSX element of
// app/ui gets data-cr="<file>:<line> <Component> [<table>]", where it was written, for the Point button
// (app/dev/inspector.ts, added to main.tsx here) and for crmrails try --visual. With NODE_ENV=production it does nothing,
// so production bundles carry neither the marks nor the inspector. You rarely need to change this file.
import type { BunPlugin } from 'bun'
import { existsSync, readFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

const ROOT = join(import.meta.dir, '..', '..')
// Elements that take no extra props: React warns about any on a Fragment.
const SKIP = new Set(['Fragment', 'StrictMode', 'Suspense', 'Profiler'])
const ID = /[A-Za-z0-9_$]/
const BEFORE_EXPRESSION = new Set(['', '(', ',', '=', ':', '?', '[', '{', ';', '!', '&', '|', '+', '-', '*', '%', '~', '^', '=>', 'return', 'yield', 'await', 'case', 'default', 'typeof', 'void', 'delete', 'in', 'of', 'new', 'else', 'do', 'throw'])

/** Where each JSX tag name ends (`<div|`, `<Button|`) in a .tsx file, skipping strings, comments, regexes and generics. */
export function jsxTags(src: string): { at: number; name: string }[] {
  const tags: { at: number; name: string }[] = []
  const n = src.length
  let last = ''
  const quoted = (i: number) => {
    const q = src[i]
    let j = i + 1
    while (j < n && src[j] !== q && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1
    return j + 1
  }
  const template = (i: number): number => {
    let j = i + 1
    while (j < n && src[j] !== '`') {
      if (src[j] === '\\') j += 2
      else if (src[j] === '$' && src[j + 1] === '{') j = js(j + 2, true) + 1
      else j++
    }
    return j + 1
  }
  const regex = (i: number) => {
    let j = i + 1
    let inClass = false
    while (j < n && src[j] !== '\n') {
      if (src[j] === '\\') j++
      else if (src[j] === '[') inClass = true
      else if (src[j] === ']') inClass = false
      else if (src[j] === '/' && !inClass) break
      j++
    }
    j++
    while (j < n && /[a-z]/.test(src[j])) j++
    return j
  }
  /** JS code from i to the unmatched '}' (when inBraces) or the end; returns that index. */
  function js(i: number, inBraces: boolean): number {
    let depth = 0
    last = ''
    while (i < n) {
      const c = src[i]
      const next = src[i + 1] ?? ''
      if (/\s/.test(c)) {
        i++
        continue
      }
      if (c === '/' && (next === '/' || next === '*')) {
        const end = src.indexOf(next === '/' ? '\n' : '*/', i + 2)
        i = end < 0 ? n : end + (next === '/' ? 0 : 2)
        continue
      }
      if (c === '"' || c === "'" || c === '`' || (c === '/' && BEFORE_EXPRESSION.has(last))) {
        i = c === '`' ? template(i) : c === '/' ? regex(i) : quoted(i)
        last = 'value'
        continue
      }
      // A tag where an expression starts; `<T extends …>` and `<T,>` are generics.
      if (c === '<' && BEFORE_EXPRESSION.has(last) && /[A-Za-z>]/.test(next) && !/^<[A-Za-z_$][\w$]*\s*(extends\b|,|=)/.test(src.slice(i, i + 80))) {
        i = element(i)
        last = 'value'
        continue
      }
      if (ID.test(c)) {
        let j = i
        while (j < n && ID.test(src[j])) j++
        last = /\d/.test(c) ? 'value' : src.slice(i, j)
        i = j
        continue
      }
      if (c === '}' && depth === 0 && inBraces) return i
      if (c === '{' || c === '(' || c === '[') depth++
      if (c === '}' || c === ')' || c === ']') depth--
      last = c === '=' && next === '>' ? '=>' : c
      i += last === '=>' ? 2 : 1
    }
    return n
  }
  /** A JSX element at src[i] === '<'; returns the index after it. */
  function element(i: number): number {
    i++
    if (src[i] === '>') return children(i + 1)
    let j = i
    while (j < n && /[A-Za-z0-9_$.:-]/.test(src[j])) j++
    const name = src.slice(i, j)
    if (!SKIP.has(name) && !name.includes('.')) tags.push({ at: j, name })
    i = j
    while (i < n) {
      const c = src[i]
      if (c === '/' && src[i + 1] === '>') return i + 2
      if (c === '>') return children(i + 1)
      if (c === '{') i = js(i + 1, true) + 1
      else if (c === '"' || c === "'") i = quoted(i)
      else if (c === '<') i = element(i)
      else i++
    }
    return n
  }
  /** Children up to and including the closing tag. */
  function children(i: number): number {
    while (i < n) {
      if (src[i] === '<' && src[i + 1] === '/') return src.indexOf('>', i) < 0 ? n : src.indexOf('>', i) + 1
      if (src[i] === '<') i = element(i)
      else if (src[i] === '{') i = js(i + 1, true) + 1
      else i++
    }
    return n
  }
  js(0, false)
  return tags
}

type Entities = Record<string, { singular?: string }>
const pascal = (s: string) => s.replace(/(^|[-_\s])(\w)/g, (_, __, c: string) => c.toUpperCase())

/** The table a page belongs to, by its file or component name (Clients.tsx, ClientCard → clients). */
function tableOf(entities: Entities, file: string, component: string): string {
  let best = ''
  let size = 0
  for (const [plural, e] of Object.entries(entities)) {
    for (const name of [pascal(plural), pascal(e.singular ?? '')]) {
      if (name && name.length > size && (basename(file, '.tsx').includes(name) || component.startsWith(name))) {
        best = plural
        size = name.length
      }
    }
  }
  return best
}

/** The file with data-cr on every JSX element; the file as it was when the result would not compile. */
export function mark(code: string, file: string): string {
  let entities: Entities = {}
  try {
    entities = JSON.parse(readFileSync(join(ROOT, 'crmrails.json'), 'utf8')).entities ?? {}
  } catch {}
  const lineStarts = [0]
  for (let i = 0; i < code.length; i++) if (code[i] === '\n') lineStarts.push(i + 1)
  const lineOf = (at: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= at) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
  const components = [...code.matchAll(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+([A-Z]\w*)|const\s+([A-Z]\w*)\s*(?::[^=\n]+)?=)/gm)].map((m) => ({ at: m.index ?? 0, name: m[1] ?? m[2] }))
  let out = code
  for (const tag of jsxTags(code).reverse()) {
    const component = components.filter((c) => c.at < tag.at).at(-1)?.name ?? ''
    const table = tableOf(entities, file, component)
    out = `${out.slice(0, tag.at)} data-cr="${file}:${lineOf(tag.at)}${component ? ` ${component}` : ''}${table ? ` ${table}` : ''}"${out.slice(tag.at)}`
  }
  try {
    new Bun.Transpiler({ loader: 'tsx' }).transformSync(out)
    return out
  } catch {
    return code
  }
}

const plugin: BunPlugin = {
  name: 'crmrails-inspector',
  setup(build) {
    if (process.env.NODE_ENV === 'production' || !existsSync(join(ROOT, 'app', 'ui'))) return
    build.onLoad({ filter: /[\\/]app[\\/]ui[\\/].+\.tsx$/ }, async ({ path }) => {
      const file = relative(ROOT, path).split('\\').join('/')
      const code = mark(await Bun.file(path).text(), file)
      return { contents: file === 'app/ui/main.tsx' ? `import '../dev/inspector'\n${code}` : code, loader: 'tsx' }
    })
  },
}

export default plugin
