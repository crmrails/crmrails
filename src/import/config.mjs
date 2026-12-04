// Import configs (imports/<service>.json): the shape `crmrails import` reads, and the rules `crmrails check` holds them to.
import { SECRET_PATTERNS } from '../lib/secrets.mjs'

export const TRANSFORMS = ['trim', 'lower', 'upper', 'number', 'int', 'cents', 'date', 'bool', 'string', 'digits', 'first', 'join', 'abs', 'sign']
export const PAGINATION = ['none', 'page', 'offset', 'cursor', 'link']
export const AUTH = ['none', 'bearer', 'header', 'query', 'basic', 'oauth2']
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/
/** {NAME} in baseUrl or endpoint: the value of NAME from .env (a webhook token in the path, an account id). */
export const ENV_PLACEHOLDER = /\{([A-Z][A-Z0-9_]*)\}/g
// A key with one of these names holds a credential; its value belongs in .env.
const CREDENTIAL_KEY = /^(token|accesstoken|refreshtoken|apikey|key|secret|clientsecret|password|passwd|pass|authorization|bearer|cookie|credentials?)$/
const CREDENTIAL_HEADER = /authorization|api-?key|token|secret|cookie|session/i
const CREDENTIAL_QUERY = /^(token|access_token|api_?key|apikey|key|secret|password|sig|signature)$/i
const OAUTH_FIX = 'e.g. "auth": { "type": "oauth2", "tokenUrl": "https://example.com/oauth2/access_token", "accessTokenEnv": "X_ACCESS_TOKEN", "body": { "grant_type": "refresh_token" }, "bodyEnv": { "client_id": "X_CLIENT_ID", "client_secret": "X_CLIENT_SECRET", "refresh_token": "X_REFRESH_TOKEN" } }'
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
      if (k === 'fields' || k === 'map' || k === 'bodyEnv') continue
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
  // A webhook config (crmrails add hook): deliveries come to the app, so there is no baseUrl or file to read.
  const hook = config.hook !== undefined
  if (hook) hookProblems(config, add)
  else if (api === (config.file !== undefined)) add(null, 'the config needs either "baseUrl" (a REST API) or "file" (a CSV, XLSX or JSON file)', 'add one of them')

  if (api) {
    let url = null
    try {
      url = new URL(String(config.baseUrl).replace(ENV_PLACEHOLDER, 'x'))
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
      const need = { bearer: ['env'], header: ['name', 'env'], query: ['name', 'env'], basic: ['userEnv', 'passwordEnv'], oauth2: ['tokenUrl'], none: [] }[auth.type]
      for (const k of need) {
        if (typeof auth[k] !== 'string' || !auth[k]) add('auth', `"auth" of type ${auth.type} needs "${k}"`, auth.type === 'oauth2' ? OAUTH_FIX : ENV_FIX)
        else if (k !== 'name' && k !== 'tokenUrl' && !ENV_NAME.test(auth[k])) add('auth', `"auth.${k}" must be the NAME of an environment variable (A-Z, 0-9, _), not its value`, ENV_FIX)
      }
      if (auth.type === 'oauth2') oauth(auth)
    }
  }
  function oauth(auth) {
    try {
      if (!/^https?:$/.test(new URL(auth.tokenUrl.replace(ENV_PLACEHOLDER, 'x')).protocol)) throw 0
    } catch {
      add('auth', `"auth.tokenUrl" is not an http(s) URL: ${auth.tokenUrl}`, OAUTH_FIX)
    }
    if (!isObj(auth.bodyEnv) || !Object.keys(auth.bodyEnv).length) add('auth', '"auth.bodyEnv" must name the .env variables sent to tokenUrl (client id, secret, refresh token)', OAUTH_FIX)
    else for (const [k, v] of Object.entries(auth.bodyEnv)) if (typeof v !== 'string' || !ENV_NAME.test(v)) add('auth', `"auth.bodyEnv.${k}" must be the NAME of an environment variable (A-Z, 0-9, _), not its value`, OAUTH_FIX)
    if (auth.body !== undefined && !isObj(auth.body)) add('auth', '"auth.body" must be an object of fixed values sent to tokenUrl', 'e.g. "body": { "grant_type": "refresh_token" }')
    if (auth.accessTokenEnv !== undefined && !ENV_NAME.test(String(auth.accessTokenEnv))) add('auth', '"auth.accessTokenEnv" must be the NAME of an environment variable', OAUTH_FIX)
    if (auth.scheme !== undefined && !/^[A-Za-z][\w-]{0,40}$/.test(String(auth.scheme))) add('auth', '"auth.scheme" must be one word, the word before the token in the Authorization header', 'e.g. "scheme": "Zoho-oauthtoken"; leave it out for Bearer')
    if (auth.format !== undefined && !['form', 'json'].includes(auth.format)) add('auth', '"auth.format" must be "form" or "json"', 'leave it out for a form-encoded token request')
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
    if (p.in !== undefined && !['query', 'body'].includes(p.in)) add('pagination', `"${where}pagination.in" must be "query" or "body"`, 'leave it out: GET pages in the query, POST in the body')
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
    if (api && !hook && (typeof e.endpoint !== 'string' || !e.endpoint.startsWith('/'))) add(name, `"${where}endpoint" must be a path starting with / (added to baseUrl)`, 'e.g. "endpoint": "/people"')
    if (!hook && (typeof e.id !== 'string' || !e.id)) add(name, `"${where}id" must name where the record's id is in the source (e.g. "id")`, 'the id is stored in externalId, so a second run updates instead of duplicating')
    if (e.method !== undefined && !['GET', 'POST'].includes(String(e.method).toUpperCase())) add(name, `"${where}method" must be GET or POST`, 'e.g. "method": "POST", "body": { "filter": {} }')
    if (e.body !== undefined && (!isObj(e.body) || String(e.method ?? 'GET').toUpperCase() !== 'POST')) add(name, `"${where}body" must be an object, sent with "method": "POST"`, 'e.g. "method": "POST", "body": { "filter": {} }')
    if (e.forEach !== undefined) {
      if (typeof e.forEach !== 'string' || !e.forEach) add(name, `"${where}forEach" must name an imported parent table`, 'e.g. "forEach": "deals", "endpoint": "/deals/{parent}/notes"')
      else if (!`${e.endpoint ?? ''}${JSON.stringify(e.body ?? {})}`.includes('{parent}')) add(name, `"${where}forEach" asks once per ${e.forEach} row, but neither "endpoint" nor "body" has {parent} (the row's external id), so every call would get the same list`, `e.g. "endpoint": "/${e.forEach}/{parent}/notes"`)
    }
    if (e.opening !== undefined && typeof e.opening !== 'boolean') add(name, `"${where}opening" must be true or false`, '"opening": true = one opening row per item of a stock or debt snapshot')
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
      if (spec.users !== undefined || spec.usersFrom !== undefined) {
        const fix = 'e.g. "ownerId": { "path": "responsible_user_id", "users": { "123": "anna@example.com" } }, or "usersFrom": { "endpoint": "/users", "id": "id", "email": "email" }, or "users": "email" when the source gives the e-mail'
        if (col !== 'ownerId' && col !== 'createdBy') add(col, `field "${col}": "users" and "usersFrom" map the source's users to the owner; use them on "ownerId"`, fix)
        if (typeof spec.path !== 'string') add(col, `field "${col}": owner mapping needs "path" to the source's user id or e-mail`, fix)
        if (spec.users !== undefined && spec.users !== 'email' && (!isObj(spec.users) || Object.values(spec.users).some((v) => typeof v !== 'string' || !v.includes('@')))) add(col, `field "${col}": "users" must be "email" or an object of source user id → e-mail of a user of this app`, fix)
        if (spec.usersFrom !== undefined && (!api || !isObj(spec.usersFrom) || typeof spec.usersFrom.endpoint !== 'string' || !spec.usersFrom.endpoint.startsWith('/'))) add(col, `field "${col}": "usersFrom" needs "endpoint" (the source's list of users; API configs only)`, fix)
      }
    }
  }
  return out
}

export const LEAD_SOURCE_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'referrer', 'page']
const HOOK_FIX = 'e.g. "hook": { "secretEnv": "HOOK_TYPEFORM_SECRET", "windowSec": 86400 } (crmrails help leads)'

/** What a webhook config (imports/<source>.json with "hook") must hold, besides what every import config must. */
function hookProblems(config, add) {
  const h = config.hook
  if (config.baseUrl !== undefined || config.file !== undefined) add('hook', 'a webhook config has no "baseUrl" or "file": deliveries come to the app', 'remove them, or keep the import and the webhook in two files')
  if (!isObj(h)) return add('hook', '"hook" must be an object', HOOK_FIX)
  if (typeof h.secretEnv !== 'string' || !ENV_NAME.test(h.secretEnv)) add('hook', '"hook.secretEnv" must be the NAME of the .env variable that holds the secret of the URL', HOOK_FIX)
  if (h.windowSec !== undefined && !(Number.isInteger(h.windowSec) && h.windowSec > 0 && h.windowSec <= 2592000)) add('hook', '"hook.windowSec" must be a whole number of seconds, 1 to 2592000 (30 days)', 'e.g. "windowSec": 86400: the same delivery within a day is stored once')
  if (h.skip !== undefined && (!isObj(h.skip) || Object.values(h.skip).some((v) => typeof v !== 'string'))) add('hook', '"hook.skip" must be an object of path → value; a delivery matching all of them is answered ok and not stored', 'e.g. "skip": { "test": "test" } for a test ping')
  const names = Object.keys(config.entities)
  if (names.length !== 1) add('entities', `a webhook fills one table; "entities" has ${names.length}`, 'one receiver per table: crmrails add hook <source> --to <table>')
  for (const [name, e] of Object.entries(config.entities)) {
    if (!isObj(e)) continue
    for (const k of ['endpoint', 'forEach', 'opening', 'method', 'body', 'pagination', 'items']) if (e[k] !== undefined) add(name, `"entities.${name}.${k}" is for imports; a webhook gets one record per delivery`, `remove "${k}"`)
    if (e.id !== undefined && (typeof e.id !== 'string' || !e.id)) add(name, `"entities.${name}.id" must name where the delivery's id is (a repeat with the same id is stored once)`, 'e.g. "id": "tranid"; without it, a repeat is a delivery with the same body')
    for (const [col, spec] of Object.entries(isObj(e.fields) ? e.fields : {})) {
      if (isObj(spec) && (spec.ref !== undefined || spec.users !== undefined || spec.usersFrom !== undefined)) add(col, `field "${col}": "ref", "users" and "usersFrom" need imported rows; a webhook does not take them`, 'the owner comes from LEAD_RULES and FORM_ASSIGN (app/api/_leads.ts)')
    }
    if (e.leadSource !== undefined) {
      if (!isObj(e.leadSource)) add(name, `"entities.${name}.leadSource" must map ${LEAD_SOURCE_KEYS.join(', ')} to paths in the delivery`, 'e.g. "leadSource": { "utm_source": "extra.utm.source", "page": "extra.href" }')
      else for (const k of Object.keys(e.leadSource)) if (!LEAD_SOURCE_KEYS.includes(k)) add(name, `"entities.${name}.leadSource.${k}": not one of ${LEAD_SOURCE_KEYS.join(', ')}`, 'remove it, or map it in "fields"')
    }
  }
}
