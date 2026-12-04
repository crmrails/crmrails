// The test helpers of app/test/harness.ts write to the database, so they are async: as('manager'), seed(table, …) and
// newOrg() are awaited. Generators build tests from many small templates; this pass awaits every call of those helpers in a
// test file they wrote, so no template can forget one:
//   const a = as('manager')               → const a = await as('manager')
//   seed(clients, { ownerId: a.user.id }).id → (await seed(clients, { ownerId: a.user.id })).id
// Calls that are awaited already are left alone, so the pass can run over a file twice.

const HELPERS = ['as', 'seed', 'newOrg']

/** Index of the quote that ends the string starting at `i` (template literals: their ${…} parts are skipped whole). */
function stringEnd(text, i) {
  const q = text[i]
  for (i++; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\') i++
    else if (ch === q) return i
    else if (q === '`' && ch === '$' && text[i + 1] === '{') {
      i = closeOf(text, i + 1, '{', '}')
      if (i < 0) return text.length
    }
  }
  return text.length
}

/** Index of the bracket that closes the one at `open`, skipping strings; -1 when none. */
function closeOf(text, open, left = '(', right = ')') {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') i = stringEnd(text, i)
    else if (ch === left) depth++
    else if (ch === right && --depth === 0) return i
  }
  return -1
}

/** Awaits every call of the harness helpers in `code` (a test file). */
export function awaitHelpers(code, helpers = HELPERS) {
  const re = new RegExp(`(?<![\\w$])(${helpers.join('|')})\\(`, 'g')
  let out = ''
  let last = 0
  for (const m of code.matchAll(re)) {
    if (m.index < last) continue
    // a method of something else (x.seed()), but a spread (...seed()) is a call
    if (code[m.index - 1] === '.' && code.slice(m.index - 3, m.index) !== '...') continue
    const before = code.slice(Math.max(0, m.index - 12), m.index)
    if (/\bfunction\s*\*?\s*$/.test(before)) continue
    const lineStart = code.lastIndexOf('\n', m.index) + 1
    if (/^\s*(import|export)\b/.test(code.slice(lineStart, m.index)) || /\/\/[^\n]*$/.test(code.slice(lineStart, m.index))) continue
    const open = m.index + m[1].length
    const close = closeOf(code, open)
    if (close < 0) continue
    const accessed = /^\s*[.[]/.test(code.slice(close + 1))
    // `await as(…)` is complete; `await as(…).request(…)` awaits the request of a promise, so the call gets its own await.
    if (/\bawait\s*$/.test(before) && !accessed) continue
    const call = `${m[1]}(${awaitHelpers(code.slice(open + 1, close), helpers)})`
    out += code.slice(last, m.index) + (accessed ? `(await ${call})` : `await ${call}`)
    last = close + 1
  }
  return out + code.slice(last)
}

/** The end of the body of a function whose `{` is at `open`, or of a one-line arrow body starting at `from`. */
function bodyEnd(text, from) {
  const open = text.slice(from).match(/^\s*\{/)
  if (open) return closeOf(text, from + open[0].length - 1, '{', '}')
  let i = from
  let depth = 0
  for (; i < text.length; i++) {
    const ch = text[i]
    if (ch === "'" || ch === '"' || ch === '`') i = stringEnd(text, i)
    else if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) {
      if (depth === 0) return i
      depth--
    } else if (ch === '\n' && depth === 0) return i
  }
  return i
}

/**
 * A whole test file: harness calls awaited, then every helper of the file that now awaits becomes async and its calls are
 * awaited too, until nothing changes. `ReturnType<typeof helper>` of an async helper becomes Awaited<…>.
 */
export function awaitTestFile(code) {
  // Every test body may await.
  code = code.replace(/(\b(?:test|it)\((?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`)\s*,\s*)\(\)\s*=>/g, '$1async () =>')
  const names = new Set(HELPERS)
  for (let round = 0; round < 6; round++) {
    code = awaitHelpers(code, [...names])
    let grew = false
    const defs = [...code.matchAll(/(^|\n)([ \t]*)(?:export\s+)?(?:(function)\s+(\w+)\s*(?:<[^>]*>)?\(|(?:const|let)\s+(\w+)\s*=\s*(?=\())/g)]
    for (const m of defs.reverse()) {
      const name = m[4] ?? m[5]
      const at = m.index + m[1].length
      let paren = code.indexOf('(', at + m[0].length - m[1].length - 1)
      if (m[5]) paren = at + m[0].length - m[1].length
      const close = closeOf(code, paren)
      if (close < 0) continue
      const rest = code.slice(close + 1)
      let bodyFrom
      if (m[3]) {
        const brace = rest.match(/^[^{]*\{/)
        if (!brace) continue
        bodyFrom = close + 1 + brace[0].length - 1
      } else {
        const arrow = rest.match(/^\s*(?::\s*[^=]+?)?\s*=>/)
        if (!arrow) continue
        bodyFrom = close + 1 + arrow[0].length
      }
      const end = bodyEnd(code, bodyFrom)
      const body = code.slice(bodyFrom, end)
      // an await inside a nested function of its own does not count
      const own = body.replace(/(?:async\s+)?\([^()]*\)\s*=>\s*\{[\s\S]*?\n\s*\}/g, '')
      const head = code.slice(at, paren)
      if (!/\bawait\b/.test(own) || /\basync\b/.test(head)) continue
      code = m[3] ? code.slice(0, at) + code.slice(at).replace(/function/, 'async function') : code.slice(0, paren) + 'async ' + code.slice(paren)
      if (!names.has(name)) {
        names.add(name)
        grew = true
      }
    }
    if (!grew) break
  }
  for (const n of names) code = code.replace(new RegExp(`(?<!Awaited<)ReturnType<typeof ${n}>`, 'g'), `Awaited<ReturnType<typeof ${n}>>`)
  return awaitHelpers(code, [...names])
}
