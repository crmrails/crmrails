// Import configs (imports/<service>.json): the shape `crmrails import` reads, and the rules `crmrails check` holds them to.
import { SECRET_PATTERNS } from '../lib/secrets.mjs'

export const TRANSFORMS = ['trim', 'lower', 'upper', 'number', 'int', 'cents', 'date', 'bool', 'string', 'digits', 'first', 'join']
export const PAGINATION = ['none', 'page', 'offset', 'cursor', 'link']
export const AUTH = ['none', 'bearer', 'header', 'query', 'basic']
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/
// A key with one of these names holds a credential; its value belongs in .env.
const CREDENTIAL_KEY = /^(token|accesstoken|refreshtoken|apikey|key|secret|clientsecret|password|passwd|pass|authorization|bearer|cookie|credentials?)$/
const CREDENTIAL_HEADER = /authorization|api-?key|token|secret|cookie|session/i
const CREDENTIAL_QUERY = /^(token|access_token|api_?key|apikey|key|secret|password|sig|signature)$/i
const ENV_FIX = 'put the value in .env (NAME=value, ask the user for it) and name only the variable in the config: "auth": { "type": "bearer", "env": "NAME" }'

/** A JSON object with "entities" is an import config; anything else is data. */
export const isImportConfig = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && !!v.entities && typeof v.entities === 'object'

/** 1-based line of the first `"key"` in the JSON text (1 when not found). */
export function lineOfKey(text, key) {
  if (!key) return 1
  const at = text.indexOf(`"${key}"`)
  return at < 0 ? 1 : text.slice(0, at).split('\n').length
}

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** Everything wrong with an import config: [{ key, message, fix }]; `key` locates the line. */
export function importConfigProblems(config, text = JSON.stringify(config, null, 2)) {
  const out = []
  const add = (key, message, fix) => out.push({ key, message, fix })

  for (const [re, what] of SECRET_PATTERNS) {
    const m = text.match(re)
    if (m) out.push({ key: null, at: m.index, message: `${what} written in the config`, fix: ENV_FIX })
  }
  // Credentials under any key, except inside field mappings (their keys are column names).
  const walk = (v, depth) => {
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1))
    if (!isObj(v)) return
    for (const [k, x] of Object.entries(v)) {
      if (k === 'fields' || k === 'map') continue
      if (CREDENTIAL_KEY.test(k.toLowerCase().replace(/[-_]/g, '')) && typeof x === 'string' && x.trim()) add(k, `"${k}" holds a value; secrets never go in the config`, ENV_FIX)
      walk(x, depth + 1)
    }
  }
  walk(config, 0)

  if (!isImportConfig(config)) {
    add(null, 'not an import config: it needs "entities"', 'see "Recipe: move data out of a SaaS" in AGENTS.md')
    return out
  }
  if (config.source !== undefined && !/^[\w.-]{1,60}$/.test(String(config.source))) add('source', '"source" must be a short name (letters, digits, _ . -)', 'e.g. "source": "pipedrive"')
  const api = config.baseUrl !== undefined
  if (api === (config.file !== undefined)) add(null, 'the config needs either "baseUrl" (a REST API) or "file" (a CSV, XLSX or JSON file)', 'add one of them')

  if (api) {
    let url = null
    try {
      url = new URL(String(config.baseUrl))
    } catch {
      add('baseUrl', `"baseUrl" is not a URL: ${config.baseUrl}`, 'e.g. "baseUrl": "https://api.example.com/v1"')
    }
    if (url && !/^https?:$/.test(url.protocol)) add('baseUrl', '"baseUrl" must start with https:// (or http:// for a local server)', 'fix the URL')
    if (url && (url.username || url.password)) add('baseUrl', '"baseUrl" contains a user name or password', ENV_FIX.replace('"bearer", "env": "NAME"', '"basic", "userEnv": "NAME_USER", "passwordEnv": "NAME_PASSWORD"'))
    for (const name of url ? url.searchParams.keys() : []) {
      if (CREDENTIAL_QUERY.test(name)) add('baseUrl', `"baseUrl" carries the credential parameter "${name}"`, ENV_FIX.replace('"bearer", "env": "NAME"', `"query", "name": "${name}", "env": "NAME"`))
    }
    const auth = config.auth ?? { type: 'none' }
    if (!isObj(auth) || !AUTH.includes(auth.type)) add('auth', `"auth.type" must be one of ${AUTH.join(', ')}`, 'e.g. "auth": { "type": "bearer", "env": "ACME_TOKEN" }')
    else {
      const need = { bearer: ['env'], header: ['name', 'env'], query: ['name', 'env'], basic: ['userEnv', 'passwordEnv'], none: [] }[auth.type]
      for (const k of need) {
        if (typeof auth[k] !== 'string' || !auth[k]) add('auth', `"auth" of type ${auth.type} needs "${k}"`, ENV_FIX)
        else if (k !== 'name' && !ENV_NAME.test(auth[k])) add('auth', `"auth.${k}" must be the NAME of an environment variable (A-Z, 0-9, _), not its value`, ENV_FIX)
      }
    }
  }
  const headers = (where, h) => {
    if (h === undefined) return
    if (!isObj(h)) return add('headers', `"${where}headers" must be an object`, 'e.g. "headers": { "Accept": "application/json" }')
    for (const name of Object.keys(h)) {
      if (CREDENTIAL_HEADER.test(name)) add(name, `header "${name}" carries a credential; it never goes in the config`, ENV_FIX.replace('"bearer", "env": "NAME"', `"header", "name": "${name}", "env": "NAME"`))
    }
  }
  const pagination = (where, p) => {
    if (p === undefined) return
    if (!isObj(p) || !PAGINATION.includes(p.style ?? 'none')) return add('pagination', `"${where}pagination.style" must be one of ${PAGINATION.join(', ')}`, 'e.g. "pagination": { "style": "page", "param": "page", "sizeParam": "per_page", "size": 100 }')
    if ((p.style === 'cursor' || p.style === 'link') && typeof p.next !== 'string') add('pagination', `"${where}pagination" of style ${p.style} needs "next": where the answer gives the next ${p.style === 'cursor' ? 'cursor' : 'link'}${p.style === 'link' ? ' ("header" for a Link header)' : ''}`, 'e.g. "next": "meta.next_cursor"')
    if (p.size !== undefined && !(Number.isInteger(p.size) && p.size > 0)) add('pagination', `"${where}pagination.size" must be a whole number above 0`, 'e.g. "size": 100')
  }
  headers('', config.headers)
  pagination('', config.pagination)
  const numbers = (where, obj) => {
    for (const k of ['rateLimit', 'retry']) {
      const v = obj[k]
      if (v === undefined) continue
      if (!isObj(v) || Object.values(v).some((n) => typeof n !== 'number' || !(n >= 0))) add(k, `"${where}${k}" must be an object of numbers`, k === 'rateLimit' ? 'e.g. "rateLimit": { "perSecond": 5 }' : 'e.g. "retry": { "times": 5, "baseMs": 500 }')
    }
  }
  numbers('', config)

  for (const [name, e] of Object.entries(config.entities)) {
    const where = `entities.${name}.`
    if (!isObj(e)) {
      add(name, `"${where.slice(0, -1)}" must be an object`, 'e.g. { "endpoint": "/people", "id": "id", "fields": { "name": "full_name" } }')
      continue
    }
    if (api && (typeof e.endpoint !== 'string' || !e.endpoint.startsWith('/'))) add(name, `"${where}endpoint" must be a path starting with / (added to baseUrl)`, 'e.g. "endpoint": "/people"')
    if (typeof e.id !== 'string' || !e.id) add(name, `"${where}id" must name where the record's id is in the source (e.g. "id")`, 'the id is stored in externalId, so a second run updates instead of duplicating')
    headers(where, e.headers)
    pagination(where, e.pagination)
    numbers(where, e)
    if (!isObj(e.fields) || !Object.keys(e.fields).length) {
      add(name, `"${where}fields" must map columns to source paths`, 'e.g. "fields": { "name": "full_name", "email": { "path": "emails.0.value", "transform": "lower" } }')
      continue
    }
    for (const [col, spec] of Object.entries(e.fields)) {
      if (typeof spec === 'string') continue
      if (!isObj(spec) || !['path', 'template', 'value'].some((k) => k in spec)) {
        add(col, `field "${col}" must be a path string or an object with "path", "template" or "value"`, 'e.g. "email": { "path": "emails.0.value", "transform": "lower" }')
        continue
      }
      for (const t of [spec.transform ?? []].flat()) if (!TRANSFORMS.includes(t)) add(col, `field "${col}": unknown transform "${t}"`, `use ${TRANSFORMS.join(', ')}`)
      if (spec.ref !== undefined && (typeof spec.ref !== 'string' || typeof spec.path !== 'string')) add(col, `field "${col}": "ref" needs the table name and "path" to the related record's id`, 'e.g. "companyId": { "ref": "companies", "path": "org_id" }')
      if (spec.map !== undefined && !isObj(spec.map)) add(col, `field "${col}": "map" must be an object of source value → stored value`, 'e.g. "map": { "open": "lead", "closed": "won" }')
    }
  }
  return out
}
