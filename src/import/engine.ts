// crmrails import engine. Run by `crmrails import` as: bun <crmrails>/src/import/engine.ts <app root> <options JSON>
// with cwd = app root, so bun loads the app's .env. Reads rows from a file (CSV, XLSX, JSON) or a REST API
// (page, offset, cursor or next-link pagination; throttling; retries with backoff), maps them with the config
// and upserts them into the app's table by (externalSource, externalId). Each page is one transaction; after it
// commits, the position is saved to the state file so a second run continues from there.
// Prints one JSON line after MARK. Nothing here is copied into the app.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { ENV_PLACEHOLDER, TRANSFORMS } from './config.mjs'

const MARK = '@@crmrails-import@@'
const FILE_BATCH = 200
const MAX_REJECTS = 1000
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

type Json = any
type Spec = string | { path?: string; template?: string; value?: unknown; transform?: string | string[]; map?: Record<string, unknown>; default?: unknown; ref?: string; source?: string }
type Reject = { externalId: string | null; at: string; reason: string }
type Counts = { created: number; updated: number; unchanged: number; rejected: number }
type Position = Record<string, unknown>
type Page = { rows: Json[]; label: string; firstRow?: number; next: Position | null; absent?: string }
type Options = {
  entity: string
  mode: 'api' | 'file'
  config: Json
  configDir: string
  dryRun: boolean
  saveTokens: boolean
  owner: string | null
  org: string | null
  statePath: string
  state: { next: Position; label: string; counts: Counts; pages: number; rejects: Reject[] } | null
  stateBase: Record<string, unknown>
}

const root = process.argv[2]
const opts: Options = JSON.parse(process.argv[3])
const stats = { pages: 0, requests: 0, retries: 0, rateLimited: 0, tokenRefreshes: 0 }
/** .env variables this run rewrote (only with --save-tokens). */
const envUpdated: string[] = []
let written = false
/** The page being read or written, for "stopped at". */
let current = ''

class Fatal extends Error {}

// ---------------------------------------------------------------------------- values

/** a.b.0.c, a.b[0].c; a key that itself contains dots or spaces ("E-mail", "Client ID") is found first. */
function get(obj: Json, path: string | undefined): Json {
  if (path === undefined || path === '') return obj
  if (obj == null) return undefined
  if (typeof obj === 'object' && path in obj) return obj[path]
  let cur = obj
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (cur == null) return undefined
    cur = cur[part]
  }
  return cur
}

function toNumber(v: Json): number {
  if (typeof v === 'number') return v
  let s = String(v).replace(/[\s ']/g, '')
  if (/^-?\d+,\d+$/.test(s)) s = s.replace(',', '.')
  else s = s.replace(/,/g, '')
  const n = Number(s)
  if (s === '' || Number.isNaN(n)) throw new Error(`"${v}" is not a number`)
  return n
}

/** Numbers: below 100000 = an Excel day number, below 1e11 = Unix seconds, else milliseconds. Also dd.mm.yyyy. */
function toDate(v: Json): Date {
  if (v instanceof Date) return v
  let d: Date
  const num = typeof v === 'number' ? v : /^\d+(\.\d+)?$/.test(String(v).trim()) ? Number(v) : null
  if (num !== null) d = num < 100000 ? new Date(Math.round((num - 25569) * 86400000)) : new Date(num < 1e11 ? num * 1000 : num)
  else {
    const s = String(v).trim()
    const ru = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/)
    d = ru ? new Date(`${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`) : new Date(s)
  }
  if (Number.isNaN(d.getTime())) throw new Error(`"${v}" is not a date`)
  return d
}

function toBool(v: Json): boolean {
  if (typeof v === 'boolean') return v
  const s = String(v).trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on', 'да', 'x'].includes(s)) return true
  if (['0', 'false', 'no', 'n', 'off', 'нет', ''].includes(s)) return false
  throw new Error(`"${v}" is not yes/no`)
}

function transform(name: string, v: Json): Json {
  if (v === undefined || v === null) return v
  switch (name) {
    case 'trim':
      return typeof v === 'string' ? v.trim() : v
    case 'lower':
      return String(v).toLowerCase()
    case 'upper':
      return String(v).toUpperCase()
    case 'number':
      return v === '' ? null : toNumber(v)
    case 'int':
      return v === '' ? null : Math.round(toNumber(v))
    case 'cents':
      return v === '' ? null : Math.round(toNumber(v) * 100)
    case 'date':
      return v === '' ? null : toDate(v)
    case 'bool':
      return toBool(v)
    case 'string':
      return typeof v === 'object' ? JSON.stringify(v) : String(v)
    case 'digits':
      return String(v).replace(/[^\d+]/g, '')
    case 'first':
      return Array.isArray(v) ? v[0] : v
    case 'join':
      return Array.isArray(v) ? v.filter((x) => x != null && x !== '').join(', ') : v
    case 'abs':
      return v === '' ? null : Math.abs(toNumber(v))
    case 'sign':
      return v === '' ? null : toNumber(v) < 0 ? '-' : '+'
  }
  throw new Error(`unknown transform "${name}" (use ${TRANSFORMS.join(', ')})`)
}

function valueOf(raw: Json, spec: Spec, field: string): Json {
  if (typeof spec === 'string') return get(raw, spec)
  let v: Json
  if ('value' in spec) v = spec.value
  else if (spec.template !== undefined) {
    v = spec.template
      .replace(/\{([^}]+)\}/g, (_, p) => {
        const x = get(raw, p.trim())
        return x == null ? '' : String(x)
      })
      .replace(/\s+/g, ' ')
      .trim()
  } else v = get(raw, spec.path)
  for (const t of [spec.transform ?? []].flat()) v = transform(t, v)
  if (spec.map && v != null && v !== '') {
    const key = String(v)
    if (key in spec.map) v = spec.map[key]
    else if (spec.default !== undefined) v = spec.default
    else throw new Error(`${field}: "${key}" is not in "map" (${Object.keys(spec.map).join(', ')})`)
  }
  if ((v === undefined || v === null || v === '') && spec.default !== undefined) v = spec.default
  return v
}

// ---------------------------------------------------------------------------- files

function parseCsv(text: string): Json[] {
  text = text.replace(/^﻿/, '')
  const firstLine = text.slice(0, (text.indexOf('\n') + 1 || text.length + 1) - 1).replace(/"[^"]*"/g, '')
  const counts = [';', ',', '\t'].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])
  const delim = counts[0][0]
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') quoted = false
      else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === delim) {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return toObjects(rows)
}

/** First row = column names; fully empty rows are skipped. */
function toObjects(rows: Json[][]): Json[] {
  const nonEmpty = rows.filter((r) => r.some((c) => c !== '' && c != null))
  if (!nonEmpty.length) return []
  const seen = new Map<string, number>()
  const header = nonEmpty[0].map((h) => {
    const name = String(h ?? '').trim() || 'column'
    const n = (seen.get(name) ?? 0) + 1
    seen.set(name, n)
    return n === 1 ? name : `${name} ${n}`
  })
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])))
}

/** Files of a zip archive (stored or deflated): enough for .xlsx. */
function unzip(buf: Buffer): Map<string, Buffer> {
  let eocd = buf.length - 22
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Fatal('the .xlsx file is not a zip archive; save it again from Excel or export CSV')
  const files = new Map<string, Buffer>()
  let p = buf.readUInt32LE(eocd + 16)
  for (let i = buf.readUInt16LE(eocd + 10); i > 0; i--) {
    const method = buf.readUInt16LE(p + 10)
    const size = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extra = buf.readUInt16LE(p + 30)
    const comment = buf.readUInt16LE(p + 32)
    const local = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const data = buf.subarray(start, start + size)
    if (method === 0) files.set(name, data)
    else if (method === 8) files.set(name, inflateRawSync(data))
    p += 46 + nameLen + extra + comment
  }
  return files
}

const xmlText = (s: string) =>
  s
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

function parseXlsx(buf: Buffer, sheet?: string): Json[] {
  const files = unzip(buf)
  const read = (name: string) => files.get(name)?.toString('utf8') ?? ''
  const shared = [...read('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => xmlText([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')))
  const sheets = [...read('xl/workbook.xml').matchAll(/<sheet\b[^>]*?name="([^"]*)"[^>]*?r:id="([^"]*)"/g)].map((m) => ({ name: xmlText(m[1]), rid: m[2] }))
  const rels = Object.fromEntries([...read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*?Id="([^"]*)"[^>]*?Target="([^"]*)"/g)].map((m) => [m[1], m[2]]))
  const pick = sheet ? sheets.find((s) => s.name === sheet) : sheets[0]
  if (!pick) throw new Fatal(`no sheet "${sheet}" in the workbook; sheets: ${sheets.map((s) => s.name).join(', ')}`)
  const target = String(rels[pick.rid] ?? 'worksheets/sheet1.xml').replace(/^\/?xl\//, '').replace(/^\//, '')
  const xml = read(`xl/${target}`)
  const rows: Json[][] = []
  for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: Json[] = []
    for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = c[1].match(/\br="([A-Z]+)\d+"/)?.[1] ?? ''
      const col = ref ? [...ref].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length
      const type = c[1].match(/\bt="(\w+)"/)?.[1]
      const v = c[2]?.match(/<v>([\s\S]*?)<\/v>/)?.[1]
      let value: Json = ''
      if (type === 's') value = shared[Number(v)] ?? ''
      else if (type === 'inlineStr') value = xmlText(c[2]?.match(/<is>([\s\S]*?)<\/is>/)?.[1] ?? '')
      else if (type === 'str' || type === 'e') value = xmlText(v ?? '')
      else if (type === 'b') value = v === '1'
      else if (v !== undefined) value = Number(v)
      row[col] = value
    }
    rows.push(Array.from(row, (x) => x ?? ''))
  }
  return toObjects(rows)
}

function readFileRows(cfg: Json): { rows: Json[]; from: string } {
  const path = isAbsolute(cfg.file) ? cfg.file : join(opts.configDir, cfg.file)
  if (!existsSync(path)) throw new Fatal(`file not found: ${cfg.file}`)
  const ext = extname(path).toLowerCase()
  let rows: Json[]
  if (ext === '.xlsx') rows = parseXlsx(readFileSync(path), cfg.sheet)
  else if (ext === '.json') {
    const data = JSON.parse(readFileSync(path, 'utf8'))
    const list = cfg.items ? get(data, cfg.items) : data
    if (!Array.isArray(list)) throw new Fatal(`${cfg.file}: no array ${cfg.items ? `at "${cfg.items}"` : 'at the top'}; ${isObjectLike(data) ? `keys: ${Object.keys(data).slice(0, 10).join(', ')}; ` : ''}pass --items <path> (or "items" in the config)`)
    rows = list
  } else if (['.csv', '.tsv', '.txt'].includes(ext)) rows = parseCsv(readFileSync(path, 'utf8'))
  else throw new Fatal(`cannot read ${ext || 'this'} files; use .csv, .tsv, .xlsx or .json (old .xls: save as .xlsx or CSV)`)
  return { rows, from: `file ${cfg.file}` }
}

const isObjectLike = (v: Json) => !!v && typeof v === 'object' && !Array.isArray(v)

async function* filePages(cfg: Json, start: Position | null): AsyncGenerator<Page> {
  const { rows } = readFileRows(cfg)
  for (let at = Number(start?.row ?? 0); at < rows.length || (at === 0 && !rows.length); at += FILE_BATCH) {
    const chunk = rows.slice(at, at + FILE_BATCH)
    const end = at + chunk.length
    current = `rows ${at + 2}-${end + 1}`
    yield { rows: chunk, label: `rows ${at + 2}-${end + 1}`, firstRow: at + 2, next: end < rows.length ? { row: end } : null }
    if (!rows.length) return
  }
}

// ---------------------------------------------------------------------------- REST API

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Fatal(`${name} is not set: add ${name}=<value> to .env (ask the user for it; never write it in the config)`)
  return v
}

/** Set NAME=value lines in the app's .env, keeping every other line as it is. */
function writeEnv(updates: Record<string, string>) {
  const path = join(root, '.env')
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
  for (const [name, value] of Object.entries(updates)) {
    const at = lines.findIndex((l) => l.replace(/^export\s+/, '').startsWith(`${name}=`))
    if (at >= 0) lines[at] = `${name}=${value}`
    else {
      if (lines.length && lines[lines.length - 1] === '') lines.pop()
      lines.push(`${name}=${value}`, '')
    }
    if (!envUpdated.includes(name)) envUpdated.push(name)
  }
  writeFileSync(path, lines.join('\n'))
}

type Client = ReturnType<typeof makeClient>

function makeClient(cfg: Json) {
  const auth = cfg.auth ?? { type: 'none' }
  const rate = cfg.rateLimit ?? {}
  const minGap = rate.perSecond ? 1000 / rate.perSecond : rate.perMinute ? 60000 / rate.perMinute : 0
  const retry = { times: 5, baseMs: 500, maxMs: 30000, maxWaitMs: 120000, timeoutMs: 30000, ...(cfg.retry ?? {}) }
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'crmrails-import', ...(cfg.headers ?? {}) }
  if (auth.type === 'bearer') headers.authorization = `Bearer ${env(auth.env)}`
  if (auth.type === 'header') headers[auth.name] = env(auth.env)
  if (auth.type === 'basic') headers.authorization = `Basic ${Buffer.from(`${env(auth.userEnv)}:${env(auth.passwordEnv)}`).toString('base64')}`
  const queryAuth = auth.type === 'query' ? { name: auth.name as string, value: env(auth.env) } : null
  // {NAME} in baseUrl / endpoint comes from .env and never shows in messages or in the saved position.
  const secrets = new Map<string, string>()
  const fill = (s: string) =>
    s.replace(ENV_PLACEHOLDER, (_, name) => {
      const v = env(name)
      secrets.set(v, `{${name}}`)
      return v
    })
  const hide = (s: string) => [...secrets].reduce((acc, [v, p]) => acc.split(v).join(p), s)
  const unhide = (s: string) => [...secrets].reduce((acc, [v, p]) => acc.split(p).join(v), s)
  const base = fill(String(cfg.baseUrl).replace(/\/$/, ''))
  const host = new URL(base).host
  let accessToken: string | null = auth.type === 'oauth2' && auth.accessTokenEnv ? process.env[auth.accessTokenEnv] || null : null
  let last = 0

  const shown = (url: URL) => {
    const u = new URL(url)
    if (queryAuth) u.searchParams.delete(queryAuth.name)
    return hide(u.toString())
  }

  /** OAuth2: a new access token from tokenUrl, with the client id, secret and refresh token from .env. */
  async function refresh(reason: string) {
    const bodyEnv: Record<string, string> = auth.bodyEnv ?? {}
    const refreshEnv = bodyEnv.refresh_token ?? null
    if (refreshEnv && !opts.saveTokens) {
      throw new Fatal(
        `${reason}; a new one is issued for the refresh token in ${refreshEnv}, and many services (amoCRM among them) then accept only the new refresh token, so it must be saved to .env. Ask the user whether crmrails may update ${[auth.accessTokenEnv, refreshEnv].filter(Boolean).join(' and ')} in .env; after a yes run the same command with --save-tokens`,
      )
    }
    const fields: Record<string, string> = { ...(auth.body ?? {}) }
    for (const [k, name] of Object.entries(bodyEnv)) fields[k] = env(name)
    const json = auth.format === 'json'
    let res: Response | null = null
    let lastError = ''
    for (let attempt = 0; attempt <= retry.times && !res; attempt++) {
      if (attempt > 0) await sleep(backoff(attempt - 1))
      try {
        const r = await fetch(fill(auth.tokenUrl), {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded', 'user-agent': 'crmrails-import' },
          body: json ? JSON.stringify(fields) : new URLSearchParams(fields).toString(),
          signal: AbortSignal.timeout(retry.timeoutMs),
        })
        if (RETRY_STATUS.has(r.status)) lastError = `HTTP ${r.status}`
        else res = r
      } catch (e) {
        lastError = `network error: ${(e as Error).message}`
      }
    }
    if (!res) throw new Fatal(`the token endpoint ${hide(fill(auth.tokenUrl))} failed ${retry.times + 1} times (${lastError})`)
    const text = await res.text()
    let answer: Json = null
    try {
      answer = JSON.parse(text)
    } catch {}
    const token = answer?.access_token
    if (!res.ok || typeof token !== 'string' || !token) {
      throw new Fatal(
        `the token endpoint ${auth.tokenUrl} answered HTTP ${res.status}${res.ok ? ' without access_token' : `: ${text.slice(0, 200)}`}; check ${Object.values(bodyEnv).join(', ')} in .env${refreshEnv ? ` (an expired or already used refresh token: the user authorizes the integration again in the service and puts the new one in ${refreshEnv})` : ''}`,
      )
    }
    accessToken = token
    stats.tokenRefreshes++
    const updates: Record<string, string> = {}
    if (auth.accessTokenEnv) updates[auth.accessTokenEnv] = token
    if (refreshEnv && typeof answer.refresh_token === 'string' && answer.refresh_token && answer.refresh_token !== process.env[refreshEnv]) updates[refreshEnv] = answer.refresh_token
    for (const [k, v] of Object.entries(updates)) process.env[k] = v
    if (opts.saveTokens && Object.keys(updates).length) writeEnv(updates)
  }

  async function request(url: URL, init: { method?: string; body?: Json; headers?: Record<string, string> } = {}): Promise<{ body: Json; headers: Headers }> {
    if (url.host !== host) throw new Fatal(`the API sent a next link to another host (${url.host}); credentials are only sent to ${host}`)
    if (queryAuth && !url.searchParams.has(queryAuth.name)) url.searchParams.set(queryAuth.name, queryAuth.value)
    const method = init.method ?? 'GET'
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body)
    if (auth.type === 'oauth2' && !accessToken) await refresh(`no access token${auth.accessTokenEnv ? ` in ${auth.accessTokenEnv}` : ''}`)
    let refreshed = false
    let lastError = ''
    for (let attempt = 0; attempt <= retry.times; attempt++) {
      if (attempt > 0) stats.retries++
      const wait = last + minGap - Date.now()
      if (wait > 0) await sleep(wait)
      last = Date.now()
      stats.requests++
      const h: Record<string, string> = { ...headers, ...(init.headers ?? {}) }
      if (accessToken) h.authorization = `Bearer ${accessToken}`
      if (payload !== undefined) h['content-type'] = 'application/json'
      let res: Response
      try {
        res = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(retry.timeoutMs) })
      } catch (e) {
        lastError = `network error: ${hide((e as Error).message)}`
        await sleep(backoff(attempt))
        continue
      }
      if (res.ok) {
        const text = await res.text()
        try {
          return { body: text ? JSON.parse(text) : null, headers: res.headers }
        } catch {
          throw new Fatal(`${shown(url)} did not answer JSON: ${hide(text.slice(0, 120))}`)
        }
      }
      const text = hide((await res.text().catch(() => '')).slice(0, 200))
      // An expired OAuth2 access token: get a new one once and ask again.
      if (res.status === 401 && auth.type === 'oauth2' && !refreshed) {
        refreshed = true
        await refresh(`the access token was refused (HTTP 401 from ${shown(url)})`)
        attempt--
        continue
      }
      if (!RETRY_STATUS.has(res.status)) {
        const hint = res.status === 401 || res.status === 403 ? `; check the key in .env and "auth" in the config` : res.status === 404 ? '; check "baseUrl" and "endpoint"' : ''
        throw new Fatal(`HTTP ${res.status} from ${method === 'GET' ? '' : `${method} `}${shown(url)}: ${text}${hint}`)
      }
      if (res.status === 429) stats.rateLimited++
      lastError = `HTTP ${res.status}: ${text}`
      await sleep(Math.min(retryAfter(res.headers) ?? backoff(attempt), retry.maxWaitMs))
    }
    throw new Fatal(`${shown(url)} failed ${retry.times + 1} times (${lastError})`)
  }

  /** Exponential, with jitter: baseMs, 2×, 4× … up to maxMs. */
  function backoff(attempt: number) {
    return Math.min(retry.baseMs * 2 ** attempt, retry.maxMs) * (0.75 + Math.random() * 0.5)
  }
  return { request, shown, fill, hide, unhide, base }
}

/** Retry-After in seconds or as an HTTP date → milliseconds. */
function retryAfter(h: Headers): number | null {
  const v = h.get('retry-after')
  if (!v) return null
  const s = Number(v)
  if (!Number.isNaN(s)) return Math.max(0, s * 1000)
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now())
}

/** rel="next" from a Link header. */
function linkNext(h: Headers): string | null {
  for (const part of (h.get('link') ?? '').split(',')) {
    const m = part.match(/<([^>]+)>\s*;.*\brel="?next"?/)
    if (m) return m[1]
  }
  return null
}

/** Set a.b.c in an object, making the objects on the way. */
function setPath(obj: Json, path: string, value: Json) {
  const parts = path.split('.')
  let cur = obj
  for (const p of parts.slice(0, -1)) cur = isObjectLike(cur[p]) ? cur[p] : (cur[p] = {})
  cur[parts[parts.length - 1]] = value
}

/** {parent} in the strings of a request body → the parent row's external id. */
function withParent(v: Json, parent: string | null): Json {
  if (parent === null) return v
  if (typeof v === 'string') return v === '{parent}' ? parent : v.split('{parent}').join(parent)
  if (Array.isArray(v)) return v.map((x) => withParent(x, parent))
  if (isObjectLike(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withParent(x, parent)]))
  return v
}

/** The pages of one list endpoint (GET or POST; the page, offset or cursor in the query or the body). */
async function* listPages(client: Client, cfg: Json, ent: Json, start: Position | null, parent: string | null = null, prefix = ''): AsyncGenerator<Page> {
  const p = { style: 'none', ...(cfg.pagination ?? {}), ...(ent.pagination ?? {}) }
  const itemsPath: string | undefined = ent.items ?? p.items ?? cfg.items
  const method = String(ent.method ?? 'GET').toUpperCase()
  const inBody = (p.in ?? (method === 'POST' ? 'body' : 'query')) === 'body'
  const endpoint = client.fill(parent === null ? ent.endpoint : String(ent.endpoint).split('{parent}').join(encodeURIComponent(parent)))
  let pos: Position = start ?? (p.style === 'page' ? { page: p.start ?? 1 } : p.style === 'offset' ? { offset: 0 } : p.style === 'link' ? { url: null, n: 1 } : {})
  while (true) {
    let url = new URL(client.base + endpoint)
    const body = method === 'POST' ? withParent(structuredClone(ent.body ?? {}), parent) : undefined
    const put = (k: string, v: Json) => (inBody ? setPath(body, k, v) : url.searchParams.set(k, String(v)))
    if (p.style === 'link' && pos.url) url = new URL(client.unhide(String(pos.url)), client.base + '/')
    else {
      for (const [k, v] of Object.entries(ent.query ?? {})) url.searchParams.set(k, String(withParent(v, parent)))
      if (p.size && p.sizeParam) put(p.sizeParam, p.size)
      if (p.style === 'page') put(p.param ?? 'page', Number(pos.page))
      if (p.style === 'offset') put(p.param ?? 'offset', Number(pos.offset))
      if (p.style === 'cursor' && pos.cursor !== undefined) put(p.param ?? 'cursor', pos.cursor)
    }
    const label = prefix + (p.style === 'page' ? `page ${pos.page}` : p.style === 'offset' ? `offset ${pos.offset}` : p.style === 'cursor' ? `cursor ${pos.cursor ?? '(first)'}` : p.style === 'link' ? `page ${pos.n}` : 'the only page')
    current = label
    const { body: answer, headers } = await client.request(url, { method, body })
    const items = itemsPath ? get(answer, itemsPath) : answer
    if (!Array.isArray(items)) {
      // An empty answer (HTTP 204 after the last page) and an absent per-parent list (a deal without comments) are empty pages.
      if (answer === null || (parent !== null && (items === undefined || items === null))) {
        yield { rows: [], label, next: null, absent: answer === null ? '' : Object.keys(answer).slice(0, 10).join(', ') }
        return
      }
      const keys = isObjectLike(answer) ? Object.keys(answer).slice(0, 10).join(', ') : typeof answer
      throw new Fatal(`${label}: no list ${itemsPath ? `at "${itemsPath}"` : 'at the top of the answer'} (answer has: ${keys}); set "items" in the config to the path of the list`)
    }
    let next: Position | null = null
    if (p.style === 'page' && items.length && !(p.size && items.length < p.size)) next = { page: Number(pos.page) + 1 }
    if (p.style === 'offset' && items.length && !(p.size && items.length < p.size)) next = { offset: Number(pos.offset) + items.length }
    if (p.style === 'cursor') {
      const c = get(answer, p.next)
      if (c !== undefined && c !== null && c !== '' && c !== false) next = { cursor: c }
    }
    if (p.style === 'link') {
      const n = p.next === 'header' ? linkNext(headers) : get(answer, p.next)
      // Saved to the state file: a token in the link stays out of it.
      if (n) {
        const u = new URL(String(n), client.base + '/')
        if (cfg.auth?.type === 'query') u.searchParams.delete(cfg.auth.name)
        next = { url: client.hide(u.toString()), n: Number(pos.n) + 1 }
      }
    }
    yield { rows: items, label, next }
    if (!next) return
    pos = next
  }
}

/** An entity's pages; with "forEach" one list per imported parent row, each row carrying the parent's id as $parent. */
async function* apiPages(client: Client, cfg: Json, ent: Json, start: Position | null, parents: string[] | null): AsyncGenerator<Page> {
  if (!parents) return yield* listPages(client, cfg, ent, start)
  const from = start?.parent !== undefined ? parents.indexOf(String(start.parent)) : 0
  // A wrong "items" path would read every parent as empty: stop when no answer had the list at all.
  let found = 0
  let absent = ''
  for (let i = Math.max(0, from); i < parents.length; i++) {
    const inner = i === from && start?.inner ? (start.inner as Position) : null
    for await (const page of listPages(client, cfg, ent, inner, parents[i], `${ent.forEach} ${parents[i]}, `)) {
      if (page.absent === undefined) found++
      else absent = page.absent
      yield {
        ...page,
        rows: page.rows.map((r) => (isObjectLike(r) ? { ...r, $parent: parents[i] } : r)),
        next: page.next ? { parent: parents[i], inner: page.next, label: page.label } : i + 1 < parents.length ? { parent: parents[i + 1] } : null,
      }
    }
  }
  if (!found && absent) throw new Fatal(`no answer had a list ${ent.items ? `at "${ent.items}"` : 'at the top'} (an answer has: ${absent}); set "items" to the path of the list`)
}

// ---------------------------------------------------------------------------- database

async function main() {
  const client = await import(join(root, 'app', 'db', 'client.ts'))
  client.runMigrations()
  const db = client.db
  const sqlite = db.$client
  sqlite.exec('PRAGMA busy_timeout = 5000')
  const schema = await import(join(root, 'app', 'db', 'schema.ts'))
  const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
  const core = await import(Bun.resolveSync('drizzle-orm/sqlite-core', root + '/'))
  const { and, eq, asc, getTableColumns, getTableName, is } = orm

  const tables = new Map<string, Json>()
  for (const [name, v] of Object.entries(schema)) {
    if (!is(v, core.SQLiteTable)) continue
    tables.set(name, v)
    tables.set(getTableName(v), v)
  }
  const tableOf = (name: string) => {
    const t = tables.get(name)
    if (!t) throw new Fatal(`no table "${name}" in app/db (tables: ${[...new Set([...tables.values()].map((t) => getTableName(t)))].join(', ')})`)
    const cols = getTableColumns(t)
    if (!cols.externalSource || !cols.externalId) throw new Fatal(`table ${name} has no externalSource/externalId columns: run bunx crmrails add external ${name}, then import again`)
    return { table: t, cols }
  }

  const cfg = opts.config
  const source: string = String(cfg.source)
  const ent = cfg.entities[opts.entity]
  const { table, cols } = tableOf(opts.entity)

  // Who owns the new rows: --owner <email>, else the first admin. In an app with organizations the rows go to
  // the organization of --org <slug> (owner: its first admin) or of --owner; every lookup stays inside it.
  const ownerKey = cols.ownerId ? 'ownerId' : cols.createdBy ? 'createdBy' : null
  const users = schema.users
  const tenant = !!schema.organizations && !!getTableColumns(users).orgId
  let orgId: number | null = null
  if (tenant) {
    if (!cols.orgId) throw new Fatal(`table ${opts.entity} has no orgId column; in an app with organizations every imported table needs one`)
    if (!opts.org && !opts.owner) throw new Fatal('this app has organizations: pass --org <slug> (the code shown under the menu) or --owner <email>')
    if (opts.org) {
      const org = db.select().from(schema.organizations).where(eq(schema.organizations.slug, opts.org)).get()
      if (!org) throw new Fatal(`no organization with the code ${opts.org}`)
      orgId = org.id
    }
  } else if (opts.org) throw new Fatal('--org is for apps with organizations (crmrails create --tenants); this one has none')
  const sameOrg = (column: Json) => (orgId === null ? undefined : eq(column, orgId))
  let ownerId: number | null = null
  if (ownerKey || tenant) {
    const u = opts.owner
      ? db.select().from(users).where(and(eq(users.email, opts.owner.toLowerCase()), tenant ? sameOrg(users.orgId) : undefined)).get()
      : db.select().from(users).where(and(eq(users.role, 'admin'), tenant ? sameOrg(users.orgId) : undefined)).orderBy(asc(users.id)).get()
    if (!u) throw new Fatal(opts.owner ? `no user with e-mail ${opts.owner}${opts.org ? ` in organization ${opts.org}` : ''}` : 'there are no users yet: start the app (bun run dev), create the first account, then import')
    ownerId = u.id
    if (tenant) orgId = u.orgId
  }
  const inOrg = (t: Json) => (orgId === null ? undefined : eq(t.orgId, orgId))

  // The source rows (files are read whole; APIs page by page).
  const fileSource = opts.mode === 'file'
  const from = fileSource ? `file ${cfg.file}` : `api ${String(cfg.baseUrl).replace(/\/$/, '')}${ent.endpoint}`
  const api = fileSource ? null : makeClient({ ...cfg, headers: { ...(cfg.headers ?? {}), ...(ent.headers ?? {}) }, rateLimit: ent.rateLimit ?? cfg.rateLimit, retry: { ...(cfg.retry ?? {}), ...(ent.retry ?? {}) } })
  // "forEach": one list per row of an imported parent table (comments of each deal), by the parent's external id.
  let parents: string[] | null = null
  if (ent.forEach) {
    if (fileSource) throw new Fatal('"forEach" is for APIs; a file already has every row')
    const { table: pt } = tableOf(ent.forEach)
    parents = db.select({ ext: pt.externalId }).from(pt).where(and(eq(pt.externalSource, source), inOrg(pt))).orderBy(asc(pt.id)).all().map((r: Json) => String(r.ext))
    if (!parents.length) throw new Fatal(`no ${ent.forEach} imported from ${source} yet: import ${ent.forEach} first, then ${opts.entity}`)
  }
  const pages = fileSource ? filePages(cfg, opts.state?.next ?? null) : apiPages(api!, cfg, ent, opts.state?.next ?? null, parents)

  const SKIP = new Set(['id', 'externalSource', 'externalId', 'ownerId', 'createdBy', 'createdAt', 'updatedAt', 'orgId'])
  let fields: Record<string, Spec> | null = ent.fields ?? null
  let idPath: string | null = ent.id ?? null
  const ignored: string[] = []

  /** A file without a config: columns named like the table's fields (any case, spaces or _); "amount" fills amountCents. */
  function autoMap(sample: Json) {
    const norm = (s: string) => s.toLowerCase().replace(/[\s_-]/g, '')
    const byName = new Map<string, string>()
    for (const [key, col] of Object.entries<Json>(cols)) {
      // File fields (JSON columns) are uploaded on the record page, never filled from a column of a file.
      if (SKIP.has(key) || /Id$/.test(key) || col.dataType === 'json') continue
      byName.set(norm(key), key)
      byName.set(norm(col.name), key)
      if (key.endsWith('Cents')) byName.set(norm(key.slice(0, -5)), key)
    }
    fields = {}
    for (const header of Object.keys(sample ?? {})) {
      const key = byName.get(norm(header))
      if (idPath === null && norm(header) === 'id') idPath = header
      if (header === idPath) continue
      if (!key) {
        ignored.push(header)
        continue
      }
      fields[key] = key.endsWith('Cents') && norm(header) !== norm(key) ? { path: header, transform: 'cents' } : header
    }
    if (idPath === null) throw new Fatal('the file has no "id" column: pass --id <column> (a column unique per row, e.g. Email) so that a second run updates rows instead of adding them again')
    if (!Object.keys(fields).length) throw new Fatal(`no column of the file matches a field of ${opts.entity} (${Object.keys(cols).filter((k) => !SKIP.has(k)).join(', ')}); write an import config with "fields"`)
  }

  function checkFields() {
    for (const [key, spec] of Object.entries(fields!)) {
      if (!cols[key]) throw new Fatal(`field "${key}" is not a column of ${opts.entity} (columns: ${Object.keys(cols).filter((k) => !SKIP.has(k)).join(', ')})`)
      if (typeof spec === 'object' && spec.ref) tableOf(spec.ref)
    }
  }

  // Owner per row: the source's responsible user → the app user with the same e-mail ("users" map, "users": "email",
  // or "usersFrom" the source's user list). Unmapped owners fall back to --owner (or the first admin) and are reported.
  const ownerSpec: Json = ownerKey && isObjectLike(ent.fields?.[ownerKey]) ? ent.fields[ownerKey] : null
  if (ent.fields && !ownerKey && Object.values<Json>(ent.fields).some((f) => isObjectLike(f) && (f.users !== undefined || f.usersFrom !== undefined))) throw new Fatal(`${opts.entity} has no owner column (it is shared): remove the owner mapping`)
  if (ownerKey && ent.fields?.[ownerKey] !== undefined && !(ownerSpec && (ownerSpec.users !== undefined || ownerSpec.usersFrom !== undefined))) throw new Fatal(`"${ownerKey}" holds a user of this app: map the source's users with "users" or "usersFrom", e.g. "${ownerKey}": { "path": "responsible_user_id", "users": { "123": "anna@firm.ru" } }`)
  const owners = { mapped: 0, fallback: 0, fromLink: 0, unmapped: [] as { source: string; email?: string; reason: string; rows: number }[], ...(opts.state as Json)?.owners }
  let sourceEmails: Map<string, string> | null = null
  if (ownerSpec?.usersFrom) {
    const uf = ownerSpec.usersFrom
    sourceEmails = new Map()
    const usersClient = makeClient({ ...cfg, headers: { ...(cfg.headers ?? {}), ...(uf.headers ?? {}) } })
    for await (const page of listPages(usersClient, cfg, uf, null, null, 'source users, ')) {
      for (const u of page.rows) {
        const id = get(u, uf.id ?? 'id')
        const email = get(u, uf.email ?? 'email')
        if (id != null && typeof email === 'string' && email.includes('@')) sourceEmails.set(String(id), email)
      }
    }
  }
  const appUsers = new Map<string, number | null>()
  const appUser = (email: string) => {
    const e = email.trim().toLowerCase()
    if (!appUsers.has(e)) appUsers.set(e, db.select({ id: users.id }).from(users).where(and(eq(users.email, e), tenant ? sameOrg(users.orgId) : undefined)).get()?.id ?? null)
    return appUsers.get(e)!
  }
  function ownerOf(raw: Json): { id: number } | { miss: { source: string; email?: string; reason: string } } {
    const { users: map, usersFrom, ...spec } = ownerSpec
    const v = valueOf(raw, spec, ownerKey!)
    if (v === undefined || v === null || v === '') return { miss: { source: '(empty)', reason: `no value at "${spec.path}"` } }
    const key = String(v)
    const email = map === 'email' ? key : isObjectLike(map) && key in map ? map[key] : sourceEmails?.get(key)
    if (!email) return { miss: { source: key, reason: isObjectLike(map) && !sourceEmails ? 'not in "users"' : 'no e-mail for this user in the source' } }
    const id = appUser(email)
    return id ? { id } : { miss: { source: key, email, reason: 'no user with this e-mail in the app: add the user, then import again' } }
  }
  function noteMiss(m: { source: string; email?: string; reason: string }) {
    const seen = owners.unmapped.find((x: Json) => x.source === m.source)
    if (seen) seen.rows++
    else if (owners.unmapped.length < MAX_REJECTS) owners.unmapped.push({ ...m, rows: 1 })
  }
  // Without a mapping a child row belongs to the owner of the row it links to, as in the app (crmrails.json ownerFrom).
  const appConfig = existsSync(join(root, 'crmrails.json')) ? JSON.parse(readFileSync(join(root, 'crmrails.json'), 'utf8')) : {}
  const ownerFromKey: string | null = !ownerSpec && ownerKey === 'ownerId' ? (appConfig.entities?.[opts.entity]?.ownerFrom ?? null) : null
  const linkOwners = new Map<string, number | null>()
  function linkedOwner(id: number): number | null {
    const spec: Json = ent.fields?.[ownerFromKey!]
    if (!isObjectLike(spec) || !spec.ref) return null
    const k = `${spec.ref}\u0000${id}`
    if (!linkOwners.has(k)) {
      const { table: t, cols: c } = tableOf(spec.ref)
      linkOwners.set(k, c.ownerId ? (db.select({ o: t.ownerId }).from(t).where(eq(t.id, id)).get()?.o ?? null) : null)
    }
    return linkOwners.get(k)!
  }
  // "opening": one row per item of a stock or debt snapshot, stored as opening:<id>; a second run replaces it.
  const opening = ent.opening === true
  const seenOpening = new Set<string>()

  const refCache = new Map<string, number | null>()
  function refId(spec: Json, value: Json, field: string): number | null {
    if (value === undefined || value === null || value === '') return null
    const src = spec.source ?? source
    const k = `${spec.ref}\u0000${src}\u0000${value}`
    if (!refCache.has(k)) {
      const { table: t } = tableOf(spec.ref)
      refCache.set(k, db.select({ id: t.id }).from(t).where(and(eq(t.externalSource, src), eq(t.externalId, String(value)), inOrg(t))).get()?.id ?? null)
    }
    const id = refCache.get(k)
    if (id == null) throw new Error(`${field}: ${spec.ref} with external id ${value} (source ${src}) is not imported; import ${spec.ref} first`)
    return id
  }

  function coerce(key: string, v: Json): Json {
    if (v === undefined) return undefined
    if (v === null || v === '') return null
    const col = cols[key]
    switch (col.columnType) {
      case 'SQLiteTimestamp':
        return toDate(v)
      case 'SQLiteBoolean':
        return toBool(v)
      case 'SQLiteInteger': {
        const n = toNumber(v)
        if (!Number.isInteger(n)) throw new Error(`${key}: ${v} is not a whole number${key.endsWith('Cents') ? ' (add "transform": "cents")' : ''}`)
        return n
      }
      case 'SQLiteReal':
      case 'SQLiteNumeric':
        return toNumber(v)
      case 'SQLiteText': {
        const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
        if (col.enumValues?.length && !col.enumValues.includes(s)) throw new Error(`${key}: "${s}" is not one of ${col.enumValues.join(', ')} (add "map" to the field)`)
        return s
      }
    }
    return v
  }

  const same = (a: Json, b: Json) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b)
  const dryCreated = new Set<string>()

  /** One source row → created | updated | unchanged; throws with the reason to reject it. */
  type Owner = { by: 'mapped' | 'fallback' | 'fromLink'; miss?: { source: string; email?: string; reason: string } } | null
  function upsert(raw: Json): { result: keyof Counts; ext: string; owner: Owner } {
    // "id" is a path, or a template when one id is not unique ("{item}/{store}").
    const extRaw = idPath!.includes('{') ? valueOf(raw, { template: idPath! }, 'id') : get(raw, idPath!)
    if (extRaw === undefined || extRaw === null || extRaw === '') throw Object.assign(new Error(`no id at "${idPath}"`), { ext: null })
    const ext = (opening ? 'opening:' : '') + String(extRaw)
    try {
      if (opening && seenOpening.has(ext)) throw new Error(`a second opening row for ${extRaw} in this snapshot; make "id" unique per row, e.g. "{item.id}/{store.id}"`)
      const values: Record<string, Json> = {}
      for (const [key, spec] of Object.entries(fields!)) {
        if (key === ownerKey && ownerSpec) continue
        const v = valueOf(raw, spec, key)
        values[key] = typeof spec === 'object' && spec.ref ? refId(spec, v, key) : coerce(key, v)
      }
      let owner: Owner = null
      let rowOwner = ownerId
      if (ownerSpec) {
        const o = ownerOf(raw)
        if ('id' in o) {
          rowOwner = o.id
          owner = { by: 'mapped' }
        } else owner = { by: 'fallback', miss: o.miss }
      } else if (ownerFromKey && typeof values[ownerFromKey] === 'number') {
        const o = linkedOwner(values[ownerFromKey])
        if (o !== null) {
          rowOwner = o
          owner = { by: 'fromLink' }
        }
      }
      const existing = db.select().from(table).where(and(eq(cols.externalSource, source), eq(cols.externalId, ext), inOrg(table))).get()
      if (existing) {
        const changes: Record<string, Json> = Object.fromEntries(Object.entries(values).filter(([k, v]) => v !== undefined && !same(existing[k], v)))
        // A mapped owner follows the source; a fallback never takes a row from the owner it has.
        if (ownerKey && (owner?.by === 'mapped' || (owner?.by === 'fromLink' && ownerFromKey! in changes)) && existing[ownerKey] !== rowOwner) changes[ownerKey] = rowOwner
        if (!Object.keys(changes).length) return { result: 'unchanged', ext, owner }
        for (const [k, v] of Object.entries(changes)) if (v === null && cols[k].notNull) throw new Error(`${k} is required but empty in the source`)
        db.update(table).set(changes).where(eq(cols.id, existing.id)).run()
        return { result: 'updated', ext, owner }
      }
      for (const [key, col] of Object.entries<Json>(cols)) {
        if (!col.notNull || col.hasDefault || col.primary || key === ownerKey || key === 'orgId' || key === 'externalSource' || key === 'externalId') continue
        if (values[key] === undefined || values[key] === null) throw new Error(key in values ? `${key} is required but empty in the source` : `${key} is required: map it in "fields"`)
      }
      const row: Record<string, Json> = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined))
      row.externalSource = source
      row.externalId = ext
      if (ownerKey) row[ownerKey] = rowOwner
      if (orgId !== null) row.orgId = orgId
      db.insert(table).values(row).run()
      if (opts.dryRun && dryCreated.has(ext)) return { result: 'updated', ext, owner }
      if (opts.dryRun) dryCreated.add(ext)
      return { result: 'created', ext, owner }
    } catch (e) {
      throw Object.assign(e as Error, { ext })
    }
  }

  const counts: Counts = opts.state?.counts ?? { created: 0, updated: 0, unchanged: 0, rejected: 0 }
  const rejects: Reject[] = opts.state?.rejects ?? []
  stats.pages = opts.state?.pages ?? 0
  const resumedFrom = opts.state ? opts.state.label : null
  let checked = false
  try {
    for await (const page of pages) {
      if (!fields && page.rows.length) autoMap(page.rows[0])
      if (fields && !checked) {
        checkFields()
        checked = true
      }
      const before = { ...counts }
      sqlite.exec('BEGIN IMMEDIATE')
      try {
        page.rows.forEach((raw, i) => {
          sqlite.exec('SAVEPOINT row')
          try {
            const r = upsert(raw)
            counts[r.result]++
            if (opening) seenOpening.add(r.ext)
            if (r.owner) owners[r.owner.by]++
            if (r.owner?.miss) noteMiss(r.owner.miss)
            sqlite.exec('RELEASE row')
          } catch (e) {
            sqlite.exec('ROLLBACK TO row')
            sqlite.exec('RELEASE row')
            if (e instanceof Fatal) throw e
            counts.rejected++
            const cause = (e as { cause?: Error }).cause?.message
            const reason = (cause ?? (e as Error).message).replace(/^Failed query: [\s\S]*?params: [^\n]*\n?/, '').split('\n')[0].slice(0, 300)
            if (rejects.length < MAX_REJECTS) rejects.push({ externalId: (e as { ext?: string }).ext ?? null, at: page.firstRow ? `row ${page.firstRow + i}` : `${page.label}, item ${i + 1}`, reason })
          }
        })
        sqlite.exec(opts.dryRun ? 'ROLLBACK' : 'COMMIT')
      } catch (e) {
        if (sqlite.inTransaction) sqlite.exec('ROLLBACK')
        throw e
      }
      stats.pages++
      if (!opts.dryRun) {
        if (counts.created + counts.updated > before.created + before.updated) written = true
        if (page.next) {
          mkdirSync(dirname(opts.statePath), { recursive: true })
          writeFileSync(opts.statePath, JSON.stringify({ ...opts.stateBase, next: page.next, label: labelOfNext(page), counts, pages: stats.pages, rejects, owners }, null, 2))
        }
      }
      console.error(`${opts.entity}: ${page.label}: ${page.rows.length} rows (${opts.dryRun ? 'would create' : 'created'} ${counts.created}, ${opts.dryRun ? 'would update' : 'updated'} ${counts.updated}, unchanged ${counts.unchanged}, rejected ${counts.rejected} so far)`)
    }
  } catch (e) {
    if (!(e instanceof Fatal) && !(e instanceof TypeError) && !(e instanceof SyntaxError)) throw e
    return finish({ ok: false, error: (e as Error).message, stoppedAt: current }, counts, rejects, from, source, resumedFrom, ignored, extra())
  }
  if (!opts.dryRun) rmSync(opts.statePath, { force: true })
  return finish({ ok: true }, counts, rejects, from, source, resumedFrom, ignored, extra())

  /** What the report says about owners and opening rows. */
  function extra(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (ownerSpec) {
      const fallbackTo = ownerId === null ? null : db.select({ email: users.email }).from(users).where(eq(users.id, ownerId)).get()?.email
      out.owners = { mapped: owners.mapped, fallback: owners.fallback, ...(owners.fallback ? { fallbackTo } : {}), unmapped: owners.unmapped }
    } else if (owners.fromLink) out.owners = { fromLink: owners.fromLink }
    if (opening) out.opening = true
    return out
  }
}

/** What the next page is called, for "continues from …". */
function labelOfNext(page: Page): string {
  const n = page.next!
  if ('parent' in n) {
    const each = `${opts.config.entities[opts.entity].forEach} ${n.parent}`
    return n.inner ? `${each}, ${labelOfNext({ ...page, next: n.inner as Position })}` : each
  }
  if ('page' in n) return `page ${n.page}`
  if ('offset' in n) return `offset ${n.offset}`
  if ('cursor' in n) return `cursor ${n.cursor}`
  if ('row' in n) return `row ${Number(n.row) + 2}`
  if ('n' in n) return `page ${n.n}`
  return 'the next page'
}

function finish(head: Record<string, unknown>, counts: Counts, rejects: Reject[], from: string, source: string, resumedFrom: string | null, ignored: string[], extra: Record<string, unknown> = {}) {
  const out = {
    ...head,
    ...extra,
    dryRun: opts.dryRun,
    entity: opts.entity,
    source,
    from,
    ...counts,
    ...stats,
    resumedFrom,
    written,
    ...(envUpdated.length ? { envUpdated } : {}),
    ...(ignored.length ? { ignoredColumns: ignored } : {}),
    rejects,
  }
  console.log(MARK + JSON.stringify(out))
}

main().catch((e) => {
  const fatal = e instanceof Fatal
  console.log(MARK + JSON.stringify({ ok: false, error: fatal ? e.message : `${e?.stack ?? e}`, dryRun: opts.dryRun, entity: opts.entity, written, ...(envUpdated.length ? { envUpdated } : {}), rejects: [] }))
})
