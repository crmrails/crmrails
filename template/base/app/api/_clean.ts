// Errors in words that may be kept and printed: no e-mail, phone or card number, token, password in a URL or value of a
// secret setting (KEY, TOKEN, SECRET, PASSWORD… in .env); a failed query keeps its shape, never its values. The error log
// (app/api/_errors.ts) stores messages cleaned here, and everything that prints an error to the console uses logError:
// the console is the platform's log (fly logs, journalctl), read by more people than the Problems page.
//   logError('[jobs] nightly failed:', e)   never console.error(e): a raw error carries the data it failed on.

/** Settings whose values never go into the log. */
const SECRET_KEYS = /KEY|TOKEN|SECRET|PASSWORD|PASS|DATABASE_URL|DSN/i

/**
 * The message without people's data and secrets: e-mails, phone and card numbers, tokens, passwords in URLs, the value
 * after password=, token=, secret=, key= (also quoted, and "name": "value"), the values of a Key (columns)=(values) detail.
 */
export function cleanMessage(text: string): string {
  // drizzle: 'Failed query: <sql>\nparams: <values>' keeps the query's shape only.
  const failed = /^Failed query: ([\s\S]*?)\nparams: [\s\S]*$/.exec(text)
  // At most 4000 characters go through the patterns below (500 are kept), so a long message is cleaned as fast as a short
  // one; a quoted value the cut opened and did not close goes whole.
  let query = failed ? failed[1].slice(0, 4000) : ''
  if ((query.match(/'/g)?.length ?? 0) % 2) query = query.slice(0, query.lastIndexOf("'"))
  let out = failed ? `Failed query: ${sqlShape(query)}` : text
  for (const [k, v] of Object.entries(process.env)) if (v && v.length >= 6 && SECRET_KEYS.test(k)) out = out.split(v).join('<secret>')
  return cut(out)
    // drizzle / Postgres: 'Key (name, address)=(Acme, 1 Main St) already exists': the columns stay, the values go.
    .replace(/\bKey \(([^()]*)\)=\((?:[^()]|\([^()]*\))*\)/g, 'Key ($1)=(<value>)')
    // password=…, token: …, "secret":"…", api_key='…': the value after such a name, of any length, quoted or not.
    .replace(/\b([\w-]*(?:password|passwd|pwd|token|secret|key))(["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi, '$1$2<secret>')
    .replace(/:\/\/[^/\s:@]+:[^@\s/]+@/g, '://<secret>@')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '<email>')
    .replace(/\b(bearer|basic|token)\s+[\w.~+/=-]+/gi, '$1 <secret>')
    .replace(/\b(sk|pk|rk|whsec|re|key|tok)_[\w-]{6,}/gi, '<secret>')
    .replace(/\b[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]{20,}\b|\b[A-Za-z0-9_-]{32,}\b/g, '<secret>')
    .replace(/\+?\d[\d ().-]{6,}\d/g, '<number>')
    .slice(0, 500)
}

/**
 * The first 4000 characters, without what the cut left half: a word it split (part of an e-mail or a token the patterns
 * no longer recognise) and a Key (columns)=(values) it left open.
 */
function cut(text: string): string {
  if (text.length <= 4000) return text
  let head = text.slice(0, 4000)
  if (!/\s/.test(text[4000])) head = head.replace(/\S+$/, '')
  const key = head.lastIndexOf('Key (')
  if (key >= 0 && !/^Key \(([^()]*)\)=\((?:[^()]|\([^()]*\))*\)/.test(head.slice(key))) head = head.slice(0, key)
  return head
}

/** A query without its values: 'text', E'text', $$text$$ and numbers become ?; identifiers ("users", t1) stay. */
export function sqlShape(text: string): string {
  return text
    .replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '?')
    .replace(/(?:\b[eE])?'(?:[^']|'')*'/g, '?')
    .replace(/(^|[^\w$."`])-?\d+(\.\d+)?(e[+-]?\d+)?\b/gi, '$1?')
    .replace(/\s+/g, ' ')
    .trim()
}

/** An error as cleaned text: its class and message, the messages of its causes, the lines of its stack in the app's files. */
export function errorText(e: unknown): string {
  const name = e instanceof Error ? e.name || 'Error' : typeof e
  const messages: string[] = []
  let x: unknown = e
  for (let depth = 0; depth < 4 && x !== undefined && x !== null; depth++) {
    messages.push(cleanMessage(x instanceof Error ? x.message : String(x)))
    x = x instanceof Error ? x.cause : undefined
  }
  const root = process.cwd() + '/'
  const stack = (typeof (e as Error)?.stack === 'string' ? (e as Error).stack! : '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at ') && !l.includes('node_modules'))
    .slice(0, 8)
    .map((l) => `    ${l.split(root).join('')}`)
  return [`${name}: ${messages[0] || '(no message)'}${messages.slice(1).map((m) => ` (cause: ${m})`).join('')}`, ...stack].join('\n')
}

/** Print an error to the console (the platform's log), cleaned. label: words and names from the code, never data. */
export function logError(label: string, e: unknown) {
  console.error(`${label} ${errorText(e)}`)
}
