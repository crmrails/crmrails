// Leads from outside the app (recipe: crmrails help leads):
//   ensureLeads / leadTable — template/leads: where each lead came from (UTM, referrer, page), who gets it (LEAD_RULES, then
//                             FORM_ASSIGN) and the e-mail to that person; add form, add embed and add hook use it.
//   crmrails add embed <form path> --allow a.com,b.com — the form of `crmrails add form` on other sites: a script tag or an
//                             iframe, a CORS allowlist (no wildcards), the form's rate limit and honeypot.
//   crmrails add hook <source> --to <entity> — an incoming webhook (Typeform, Webflow, Google Forms, any JSON or form POST):
//                             a secret in the URL from .env, rate limit, a repeated delivery stored once, a log for admins;
//                             fields mapped by imports/<source>.json, the format and code of crmrails import.
import { DEFAULT_ACCENT, accentFamily } from '../lib/theme.mjs'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyDir, findRoot, listFiles, loadConfig, saveConfig, writeJSON } from '../lib/project.mjs'
import { addTexts } from '../lib/i18n.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { ensureActivity, findTable, labelOf, lit, localeKeys, sampleOf } from './entity.mjs'

const LEADS_DIR = join(FRAMEWORK_ROOT, 'template', 'leads')
const HOOKS_DIR = join(FRAMEWORK_ROOT, 'template', 'hooks')
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())
const envName = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()

// Russian for the texts of template/leads and template/hooks (the other languages: src/locales).
export const RU = {
  Source: 'Источник',
  'Came through': 'Пришёл через',
  Referrer: 'Откуда перешли',
  Page: 'Страница',
  'Added by the team, not through a form or a webhook': 'Добавлен командой, не через форму или вебхук',
  'Webhook log': 'Журнал вебхуков',
  'No deliveries yet': 'Доставок пока не было',
  Status: 'Статус',
  Record: 'Запись',
  stored: 'сохранено',
  duplicate: 'повтор',
  skipped: 'пропущено',
  rejected: 'отклонено',
  Details: 'Подробности',
  When: 'Когда',
  'Could not send the form, try again later': 'Не удалось отправить форму, попробуйте позже',
  'record not found': 'Запись не найдена',
  'delivery too large': 'Слишком большая доставка',
  'the body is not valid JSON': 'Тело запроса — не JSON',
  'the delivery was not stored; the reason is in the webhook log': 'Доставка не сохранена; причина в журнале вебхуков',
  'this site may not send this form': 'Этому сайту нельзя отправлять эту форму',
}

function translate(root, keys) {
  addTexts(root, { known: Object.fromEntries(keys.map((k) => [k, RU[k] ?? null])) })
}

const migrateLine = (root) => (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit')) ? `migration: ${generateMigration(root).message}` : 'next: bunx crmrails db')

/** copyDir skips files that exist; a file of the app with the same name would leave the template half there. */
function refuseTaken(root, dir) {
  const taken = listFiles(dir).filter((rel) => existsSync(join(root, rel)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist in the app; rename them, then run this again`)
}

/** template/leads in the app: lead_sources, _leads.ts, the /api/lead-sources route and the Source tab. True when it was added now. */
export function ensureLeads(root) {
  if (existsSync(join(root, 'app', 'api', '_leads.ts'))) return false
  if (loadConfig(root).tenants) throw new Error('lead sources are not built for apps with organizations yet')
  if (findTable(root, 'leadSources')) throw new Error('app/db already has a table named leadSources; rename it, or add app/api/_leads.ts by hand')
  refuseTaken(root, LEADS_DIR)
  copyDir(LEADS_DIR, root)
  for (const ins of [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './lead-sources'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { leadSourceRoutes } from './lead-sources'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/lead-sources', leadSourceRoutes)` },
  ]) {
    insertAtMarker(root, ins)
  }
  translate(root, ['Source', 'Came through', 'Referrer', 'Page', 'Added by the team, not through a form or a webhook', 'When', 'record not found'])
  return true
}

/** template/hooks in the app: hook_deliveries, _hooks.ts, _mapping.ts and the admin's /#/hook-log. True when added now. */
function ensureHooks(root) {
  if (existsSync(join(root, 'app', 'api', '_hooks.ts'))) return false
  if (findTable(root, 'hookDeliveries')) throw new Error('app/db already has a table named hookDeliveries; rename it first')
  refuseTaken(root, HOOKS_DIR)
  copyDir(HOOKS_DIR, root)
  const pagesText = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  for (const ins of [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './hook-deliveries'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { hookLogRoutes } from './hook-log'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/hook-log', hookLogRoutes)` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { HookLog } from './pages/HookLog'` },
    { file: 'app/ui/pages.ts', marker: pagesText.includes('// crmrails:pages-end') ? 'pages-end' : 'pages', line: `{ path: '/hook-log', title: t('Webhook log'), component: HookLog, role: 'admin' },` },
  ]) {
    insertAtMarker(root, ins)
  }
  translate(root, ['Webhook log', 'No deliveries yet', 'Status', 'Record', 'stored', 'duplicate', 'skipped', 'rejected', 'Details', 'Source', 'When', 'delivery too large', 'the body is not valid JSON', 'the delivery was not stored; the reason is in the webhook log'])
  return true
}

/** Rows of <plural> can come from outside: whoever sees a row reads its source, and its page gets a Source tab. */
export function leadTable(root, plural) {
  const config = loadConfig(root)
  const singular = config.entities?.[plural]?.singular
  insertAtMarker(root, { file: 'app/api/lead-sources.ts', marker: 'lead-imports', line: `import { ${plural} } from '../db/schema'` })
  insertAtMarker(root, { file: 'app/api/lead-sources.ts', marker: 'lead-tables', line: `${plural},` })
  const card = singular && join(root, 'app', 'ui', 'pages', `${pascal(singular)}Card.tsx`)
  if (!card || !existsSync(card) || !readFileSync(card, 'utf8').includes(`// crmrails:${singular}-tabs`)) return null
  insertAtMarker(root, { file: `app/ui/pages/${pascal(singular)}Card.tsx`, marker: `${singular}-imports`, line: `import { LeadSource } from './LeadSource'` })
  insertAtMarker(root, { file: `app/ui/pages/${pascal(singular)}Card.tsx`, marker: `${singular}-tabs`, line: `{ key: 'source', title: t('Source'), content: <LeadSource entity="${plural}" id={r.id} /> },` })
  return `app/ui/pages/${pascal(singular)}Card.tsx`
}

// ---------------------------------------------------------------------------- add embed

const EMBED_USAGE = `usage: crmrails add embed <form path> --allow mysite.com,other.com
  <form path>: a form made by crmrails add form (its --path, e.g. contact-us)
  --allow: the sites the form may be shown on; a bare host allows https://host and https://www.host,
           a full origin (http://localhost:8080) only itself. No wildcards.`

/** --allow a.com,http://localhost:8080 → ['https://a.com', 'https://www.a.com', 'http://localhost:8080'] */
export function parseAllow(list) {
  const out = []
  for (const raw of String(list ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (raw.includes('*')) throw new Error(`--allow ${raw}: no wildcards; name each site (a.com, shop.a.com)`)
    if (/^https?:\/\//i.test(raw)) {
      let url
      try {
        url = new URL(raw)
      } catch {
        throw new Error(`--allow ${raw}: not a URL`)
      }
      out.push(url.origin)
      continue
    }
    const host = raw.replace(/\/.*$/, '').toLowerCase()
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(host)) throw new Error(`--allow ${raw}: give a site like mysite.com or a full origin like http://localhost:8080`)
    out.push(`https://${host}`)
    if (!host.startsWith('www.') && host.split('.').length === 2) out.push(`https://www.${host}`)
  }
  if (!out.length) throw new Error(EMBED_USAGE)
  return [...new Set(out)]
}

function parseOptions(argv, names, usage) {
  const out = { positional: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      out.positional.push(a)
      continue
    }
    if (!names.includes(opt)) throw new Error(`unknown option ${a}\n${usage}`)
    out[opt] = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
  }
  return out
}

export async function addEmbed(argv, { root = findRoot(), snapshot = true, quiet = false } = {}) {
  const opts = parseOptions(argv, ['allow'], EMBED_USAGE)
  const path = opts.positional[0]
  if (!path || !opts.allow) throw new Error(EMBED_USAGE)
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add embed is not built for apps with organizations yet')
  const form = config.forms?.[path]
  if (!form) throw new Error(`no form at ${path}; make it first: crmrails add form <plural> [field...] --path ${path} (have: ${Object.keys(config.forms ?? {}).join(', ') || 'none'})`)
  const origins = parseAllow(opts.allow)
  const Comp = pascal(camel(path))
  const formFile = join(root, 'app', 'api', `form-${path}.ts`)
  const formText = existsSync(formFile) ? readFileSync(formFile, 'utf8') : ''
  if (!formText.includes(`export async function save${Comp}(`)) throw new Error(`app/api/form-${path}.ts has no save${Comp}(): it was made by an older crmrails or edited. Remove the form (its three files and lines in app/api/index.ts, app/ui/pages.ts) and run crmrails add form again`)
  const entity = config.entities[form.entity]
  const fields = form.fields.map((k) => entity.fields.find((f) => f.key === k)).filter(Boolean)
  const pick = fields.find((f) => f.type === 'ref')
  if (pick) throw new Error(`the form at ${path} has a list to pick from (${pick.name}); a form on another site cannot show it yet. Make a form without it: crmrails add form ${form.entity} <fields> --path ${path}-site`)

  const apiRel = `app/api/embed-${path}.ts`
  const testRel = `app/test/embed-${path}.test.ts`
  const originsLine = `export const ORIGINS = [${origins.map(lit).join(', ')}]`
  const snap = snapshot ? takeSnapshot(root, `before add embed ${path}`) : null
  const existed = existsSync(join(root, apiRel))
  if (existed) {
    // A second run changes the list only; the rest of the file may have been edited.
    const text = readFileSync(join(root, apiRel), 'utf8')
    if (!/^export const ORIGINS = \[.*\]$/m.test(text)) throw new Error(`${apiRel} has no "export const ORIGINS = [...]" line to rewrite; put the sites there by hand`)
    writeFileSync(join(root, apiRel), text.replace(/^export const ORIGINS = \[.*\]$/m, originsLine))
  } else {
    writeFileSync(join(root, apiRel), embedApi({ path, Comp, fields, entity, originsLine, singular: entity.singular, theme: config.theme }))
    writeFileSync(join(root, testRel), embedTest({ path, plural: form.entity, fields }))
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${camel(path)}Embed } from './embed-${path}'` })
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/embed/${path}', ${camel(path)}Embed)` })
    translate(root, ['Could not send the form, try again later', 'this site may not send this form'])
  }
  const fresh = loadConfig(root)
  fresh.embeds = { ...fresh.embeds, [path]: { form: path, allow: origins } }
  saveConfig(root, fresh)

  const base = 'https://<your app>'
  const out = [`${existed ? 'changed the sites of' : 'added'} the form /#/${path} for other sites: ${origins.join(', ')} (CORS allowlist; EMBED_ORIGINS in .env adds more)`]
  out.push(`  script <script src="${base}/api/embed/${path}/form.js" async></script>`)
  out.push(`  iframe <iframe src="${base}/api/embed/${path}/frame" style="width:100%;height:520px;border:0"></iframe>`)
  out.push(`         paste one of them into an HTML or embed-code block of the page (WordPress, Webflow, Wix, Squarespace); <your app> = APP_URL`)
  out.push(`  posts  POST /api/embed/${path}: another site's Origin gets 403; 5 sends per 10 min per IP; hidden "website" field = bot; UTM, referrer and page are kept`)
  if (!existed) out.push(`  files  ${apiRel} ${testRel}`)
  if (snap) out.push(`snapshot: ${snap}`)
  out.push('next: bunx crmrails check')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

const EMBED_TYPES = { text: 'text', email: 'email', int: 'int', money: 'money', date: 'date', datetime: 'datetime', enum: 'enum', bool: 'bool' }

function enumConst(singular, f) {
  const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()
  return `${snake(singular)}_${snake(f.name)}`
}

function embedApi({ path, Comp, fields, entity, originsLine, singular, theme }) {
  // The app's accent (crmrails theme) at the time of add embed: the button colour on other sites.
  const accent = accentFamily({ ...(theme ?? {}) }).light.accent ?? DEFAULT_ACCENT
  const enums = fields.filter((f) => f.type === 'enum').map((f) => enumConst(singular, f))
  const spec = fields.map((f) => {
    const values = f.type === 'enum' ? `, values: ${enumConst(singular, f)}.map((v) => ({ value: v, label: t(v) }))` : ''
    return `  { key: '${f.key}', label: t(${lit(labelOf(f))}), type: '${EMBED_TYPES[f.type]}', required: ${!!f.required && f.type !== 'bool'}${values} },`
  })
  const L = []
  L.push(`// crmrails:public — the form /#/${path} on other sites. GET /api/embed/${path}/form.js draws it where the script tag is,`)
  L.push(`// GET /api/embed/${path}/frame is the same form for an <iframe>, POST /api/embed/${path} takes it.`)
  L.push(`// crmrails:embed ${path}`)
  L.push(`// Generated by \`crmrails add embed\`. The request is saved by save${Comp} from ./form-${path} (owner, e-mail, UTM).`)
  L.push(`import { Hono } from 'hono'`)
  L.push(`import { cors } from 'hono/cors'`)
  L.push(`import { createMiddleware } from 'hono/factory'`)
  L.push(`import { HTTPException } from 'hono/http-exception'`)
  if (enums.length) L.push(`import { ${enums.join(', ')} } from '../db/schema'`)
  L.push(`import { t } from '../i18n'`)
  L.push(`import { rateLimit } from './_guard'`)
  L.push(`import { allowedOrigin, embedOrigins } from './_leads'`)
  L.push(`import { body } from './_validate'`)
  L.push(`import { ${camel(path)}Fields, save${Comp} } from './form-${path}'`)
  L.push('')
  L.push(`// The sites this form may be shown on (CORS allowlist, no wildcards). \`bunx crmrails add embed ${path} --allow a.com,b.com\``)
  L.push(`// rewrites this line; EMBED_ORIGINS in .env adds more for every form (full origins, e.g. https://staging.example.com).`)
  L.push(originsLine)
  L.push('')
  L.push(`const FIELDS = [`)
  L.push(...spec)
  L.push(`]`)
  L.push(`const TEXT = { send: t('Send'), thanks: t('We got your request and will contact you soon.'), failed: t('Could not send the form, try again later') }`)
  L.push('')
  L.push(`/** The page's script: plain DOM, no framework. It posts the fields, the hidden "website" field and where the visitor came from. */`)
  L.push(`const SCRIPT = \`(function () {`)
  L.push(`  var me = document.currentScript, base = me && me.src ? new URL(me.src).origin : location.origin`)
  L.push(`  var F = \${JSON.stringify(FIELDS).replace(/</g, '\\\\u003c')}, T = \${JSON.stringify(TEXT).replace(/</g, '\\\\u003c')}`)
  L.push(`  var form = document.createElement('form')`)
  L.push(`  form.className = 'crmrails-form'`)
  L.push(`  F.forEach(function (f) {`)
  L.push(`    var label = document.createElement('label'), input`)
  L.push(`    label.style.cssText = 'display:block;margin:0 0 16px;font-size:13px;font-weight:500'`)
  L.push(`    label.appendChild(document.createTextNode(f.label + (f.required ? ' *' : '')))`)
  L.push(`    if (f.type === 'enum') {`)
  L.push(`      input = document.createElement('select')`)
  L.push(`      ;(f.required ? [] : [{ value: '', label: '—' }]).concat(f.values).forEach(function (v) {`)
  L.push(`        var o = document.createElement('option')`)
  L.push(`        o.value = v.value`)
  L.push(`        o.textContent = v.label`)
  L.push(`        input.appendChild(o)`)
  L.push(`      })`)
  L.push(`    } else {`)
  L.push(`      input = document.createElement('input')`)
  L.push(`      input.type = { email: 'email', int: 'number', money: 'number', date: 'date', datetime: 'datetime-local', bool: 'checkbox' }[f.type] || 'text'`)
  L.push(`      if (f.type === 'money') input.step = '0.01'`)
  L.push(`    }`)
  L.push(`    input.name = f.key`)
  L.push(`    input.required = f.required`)
  L.push(`    if (f.type !== 'bool') input.style.cssText = 'display:block;width:100%;box-sizing:border-box;height:40px;padding:0 12px;margin-top:6px;font:inherit;font-size:15px;border:1px solid #848b97;border-radius:6px;background:#fff;color:#14171c'`)
  L.push(`    label.appendChild(input)`)
  L.push(`    form.appendChild(label)`)
  L.push(`  })`)
  L.push(`  var hp = document.createElement('input')`)
  L.push(`  hp.name = 'website'`)
  L.push(`  hp.tabIndex = -1`)
  L.push(`  hp.autocomplete = 'off'`)
  L.push(`  hp.setAttribute('aria-hidden', 'true')`)
  L.push(`  hp.style.cssText = 'position:absolute;left:-9999px'`)
  L.push(`  form.appendChild(hp)`)
  L.push(`  var button = document.createElement('button')`)
  L.push(`  button.type = 'submit'`)
  L.push(`  button.textContent = T.send`)
  L.push(`  button.style.cssText = 'height:40px;padding:0 16px;font:inherit;font-size:15px;font-weight:500;border:0;border-radius:6px;background:${accent};color:#fff;cursor:pointer'`)
  L.push(`  form.appendChild(button)`)
  L.push(`  var message = document.createElement('p')`)
  L.push(`  form.appendChild(message)`)
  L.push(`  function source() {`)
  L.push(`    var q = new URLSearchParams(location.search), s = {}, framed = window.top !== window.self`)
  L.push(`    ;['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'].forEach(function (k) {`)
  L.push(`      if (q.get(k)) s[k] = q.get(k).slice(0, 300)`)
  L.push(`    })`)
  L.push(`    if (document.referrer) s.referrer = document.referrer.slice(0, 2000)`)
  L.push(`    s.page = (framed ? document.referrer : location.href).slice(0, 2000) || undefined`)
  L.push(`    return s`)
  L.push(`  }`)
  L.push(`  form.addEventListener('submit', function (e) {`)
  L.push(`    e.preventDefault()`)
  L.push(`    button.disabled = true`)
  L.push(`    message.textContent = ''`)
  L.push(`    var data = { website: hp.value, source: source() }`)
  L.push(`    F.forEach(function (f) {`)
  L.push(`      var el = form.elements.namedItem(f.key), v = f.type === 'bool' ? el.checked : el.value`)
  L.push(`      if (v === '') return void (data[f.key] = null)`)
  L.push(`      if (f.type === 'int') v = Number(v)`)
  L.push(`      if (f.type === 'money') v = Math.round(Number(v) * 100)`)
  L.push(`      if (f.type === 'datetime') v = new Date(v).toISOString()`)
  L.push(`      data[f.key] = v`)
  L.push(`    })`)
  L.push(`    fetch(base + '/api/embed/${path}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })`)
  L.push(`      .then(function (r) {`)
  L.push(`        return r.json().then(function (b) {`)
  L.push(`          if (!r.ok || !b.ok) throw new Error(typeof b.error === 'string' ? b.error : T.failed)`)
  L.push(`          form.textContent = T.thanks`)
  L.push(`        })`)
  L.push(`      })`)
  L.push(`      .catch(function (err) {`)
  L.push(`        // A TypeError is the browser refusing the request (offline, or a site that is not listed): no server message.`)
  L.push(`        message.textContent = err instanceof TypeError || !err.message ? T.failed : err.message`)
  L.push(`        button.disabled = false`)
  L.push(`      })`)
  L.push(`  })`)
  L.push(`  if (me && me.parentNode && me.parentNode !== document.head) me.parentNode.insertBefore(form, me.nextSibling)`)
  L.push(`  else document.body.appendChild(form)`)
  L.push(`})()\``)
  L.push('')
  L.push(`const FRAME = \`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font-family:ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:20px;color:#14171c;margin:16px}input:focus-visible,select:focus-visible,button:focus-visible{outline:2px solid ${accent};outline-offset:2px}</style></head><body><script>\${SCRIPT}</script></body></html>\``)
  L.push('')
  L.push(`/** Posts only from a listed site or from this app's own frame page; anything else (or no Origin) gets 403. */`)
  L.push(`const fromListedSite = createMiddleware(async (c, next) => {`)
  L.push(`  if (!allowedOrigin(c.req.header('origin'), ORIGINS, c.req.url)) throw new HTTPException(403, { message: 'this site may not send this form' })`)
  L.push(`  await next()`)
  L.push(`})`)
  L.push('')
  L.push(`export const ${camel(path)}Embed = new Hono()`)
  L.push(`  .use('*', cors({ origin: (origin, c) => allowedOrigin(origin, ORIGINS, c.req.url), allowMethods: ['POST'], maxAge: 600 }))`)
  L.push(`  .get('/form.js', (c) => c.body(SCRIPT, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' }))`)
  L.push(`  .get('/frame', (c) => c.html(FRAME, 200, { 'content-security-policy': \`frame-ancestors 'self' \${embedOrigins(ORIGINS).join(' ')}\` }))`)
  L.push(`  .post('/', rateLimit({ max: 5, windowSec: 600 }), fromListedSite, body(${camel(path)}Fields), async (c) => c.json({ ok: await save${Comp}(c.req.valid('json'), 'embed:${path}') }))`)
  return L.join('\n') + '\n'
}

function embedTest({ path, plural, fields }) {
  const sample = `{ ${fields.filter((f) => f.required || f.unique).map((f) => `${f.key}: ${sampleOf(f, 1)}`).join(', ')} }`
  const T = []
  T.push(`// The form /#/${path} on other sites: tests written by \`crmrails add embed\`. crmrails check runs them.`)
  T.push(`import { expect, test } from 'bun:test'`)
  T.push(`import { and, desc, eq } from 'drizzle-orm'`)
  T.push(`import { api } from '../api'`)
  T.push(`import { ORIGINS } from '../api/embed-${path}'`)
  T.push(`import { db } from '../db/client'`)
  T.push(`import { leadSources, ${plural} } from '../db/schema'`)
  T.push(`import { as } from './harness'`)
  T.push('')
  T.push(`const visitor = ${sample}`)
  T.push(`const newest = async () => (await db.select().from(${plural}).orderBy(desc(${plural}.id)).limit(1))[0]`)
  T.push(`let ips = 0`)
  T.push(`const send = (origin: string | null, json: unknown, ip = \`198.51.100.\${++ips}\`) =>`)
  T.push(`  api.request('/api/embed/${path}', { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(json) }, { ip })`)
  T.push('')
  T.push(`test('a listed site sends the form; the row keeps where the visitor came from', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  const res = await send(ORIGINS[0], { ...visitor, source: { utm_source: 'test-ads', utm_campaign: 'spring', page: \`\${ORIGINS[0]}/landing\` } })`)
  T.push(`  expect(res.status).toBe(200)`)
  T.push(`  expect(res.headers.get('access-control-allow-origin')).toBe(ORIGINS[0])`)
  T.push(`  expect(await res.json()).toEqual({ ok: true })`)
  // The source row of this entity: a form made with --also records one for the linked row too.
  T.push(`  const row = (await newest())!`)
  T.push(`  const [source] = await db.select().from(leadSources).where(and(eq(leadSources.entity, '${plural}'), eq(leadSources.rowId, row.id)))`)
  T.push(`  expect([source.entity, source.rowId, source.via, source.utmSource, source.utmCampaign]).toEqual(['${plural}', row.id, 'embed:${path}', 'test-ads', 'spring'])`)
  T.push(`})`)
  T.push('')
  T.push(`test('another site, or a request without an Origin, is refused and stores nothing', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  const before = (await newest())?.id`)
  T.push(`  const res = await send('https://not-listed.example', visitor)`)
  T.push(`  expect(res.status).toBe(403)`)
  T.push(`  expect(res.headers.get('access-control-allow-origin')).toBeNull()`)
  T.push(`  expect((await send(null, visitor)).status).toBe(403)`)
  T.push(`  expect((await newest())?.id).toBe(before)`)
  T.push(`})`)
  T.push('')
  T.push(`test('the script and the frame are served; the frame may be shown only on the listed sites', async () => {`)
  T.push(`  const js = await api.request('/api/embed/${path}/form.js')`)
  T.push(`  expect(js.status).toBe(200)`)
  T.push(`  expect(js.headers.get('content-type')).toContain('javascript')`)
  T.push(`  const frame = await api.request('/api/embed/${path}/frame')`)
  T.push(`  const policy = frame.headers.get('content-security-policy') ?? ''`)
  T.push(`  expect(policy).toContain(ORIGINS[0])`)
  T.push(`  expect(policy).not.toContain('*')`)
  T.push(`})`)
  T.push('')
  T.push(`test('a bot that fills the hidden field gets ok and stores nothing', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  const before = (await newest())?.id`)
  T.push(`  expect(await (await send(ORIGINS[0], { ...visitor, website: 'spam.example' })).json()).toEqual({ ok: true })`)
  T.push(`  expect((await newest())?.id).toBe(before)`)
  T.push(`})`)
  T.push('')
  T.push(`test('one address is rate-limited after 5 sends in 10 minutes', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  let last = 0`)
  T.push(`  for (let i = 0; i < 6; i++) last = (await send(ORIGINS[0], visitor, '203.0.113.7')).status`)
  T.push(`  expect(last).toBe(429)`)
  T.push(`})`)
  return T.join('\n') + '\n'
}

// ---------------------------------------------------------------------------- add hook

const HOOK_USAGE = `usage: crmrails add hook <source> --to <entity> [--assign first-admin|round-robin]
  <source>: a short name (typeform, webflow, google-forms); the URL is /api/hooks/<source>/<secret from .env>
  --to: the entity each delivery creates (made by crmrails add entity)
  fields are mapped in imports/<source>.json, the format of crmrails import (crmrails help leads)`

/** A starter mapping: each form field from a key of the same name (email lower-cased, money in cents). */
function starterFields(entity) {
  const out = {}
  for (const f of entity.fields) {
    if (['ref', 'status', 'file'].includes(f.type)) continue
    if (f.type === 'money') out[f.key] = { path: f.name, transform: 'cents' }
    else if (f.type === 'email') out[f.key] = { path: f.name, transform: ['trim', 'lower'] }
    else out[f.key] = f.name
  }
  return out
}

function setEnv(file, name, value) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (new RegExp(`^${name}=`, 'm').test(text)) return false
  appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${name}=${value}\n`)
  return true
}

export async function addHook(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseOptions(argv, ['to', 'assign'], HOOK_USAGE)
  const source = opts.positional[0]
  if (!source || !opts.to) throw new Error(HOOK_USAGE)
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(source)) throw new Error(`<source> "${source}": lowercase letters, digits and -, e.g. typeform`)
  const assign = opts.assign ?? 'round-robin'
  if (!['first-admin', 'round-robin'].includes(assign)) throw new Error('--assign is first-admin or round-robin')
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add hook is not built for apps with organizations yet')
  const plural = opts.to
  const entity = config.entities?.[plural]
  if (!entity) throw new Error(`--to ${plural}: not an entity made by crmrails add entity (have: ${Object.keys(config.entities ?? {}).join(', ') || 'none'})`)
  if (entity.ledger || entity.parent) throw new Error(`--to ${plural}: ${entity.ledger ? 'a ledger' : `its rows need a ${entity.parent} row`}; a webhook cannot create them`)
  const link = entity.fields.find((f) => f.type === 'ref' && f.required)
  if (link) throw new Error(`--to ${plural}: it needs a link ${link.name} to ${link.ref}, which a webhook cannot know; make the link optional`)
  const hookRel = `app/api/hook-${source}.ts`
  const testRel = `app/test/hook-${source}.test.ts`
  const configRel = `imports/${source}.json`
  if (existsSync(join(root, hookRel))) throw new Error(`${hookRel} exists; edit it, or pick another <source>`)
  const secretEnv = `HOOK_${envName(source)}_SECRET`
  const router = `${camel(source)}Hook`
  const singular = entity.singular
  const ownerKey = entity.shared ? 'createdBy' : 'ownerId'

  const snap = snapshot ? takeSnapshot(root, `before add hook ${source}`) : null
  const logFrom = ensureActivity(root).from
  const leadsAdded = ensureLeads(root)
  const hooksAdded = ensureHooks(root)
  const tab = leadTable(root, plural)

  // The mapping: the user's builder sends its own names; the starter maps each field from a key of the same name.
  let configNew = false
  if (!existsSync(join(root, configRel))) {
    configNew = true
    mkdirSync(join(root, 'imports'), { recursive: true })
    writeJSON(join(root, configRel), {
      source,
      hook: { secretEnv, windowSec: 86400 },
      entities: { [plural]: { fields: starterFields(entity) } },
    })
  }
  const label = entity.label
  const subject = label ? `\`${pascal(singular)} from ${source}: \${row.${label}}\`` : lit(`${pascal(singular)} from ${source}`)
  const H = []
  H.push(`// crmrails:public — incoming webhook from ${source}: POST /api/hooks/${source}/<${secretEnv} from .env> creates a ${singular}.`)
  H.push(`// crmrails:hook ${source} ${secretEnv}`)
  H.push(`// Generated by \`crmrails add hook\`. Fields: ${configRel} (the format of crmrails import). A wrong secret answers 404;`)
  H.push(`// a repeated delivery (same "id", or the same body) is stored once; every delivery is in the admin's log /#/hook-log.`)
  H.push(`// Owner: LEAD_RULES in _leads.ts, then FORM_ASSIGN (first-admin | round-robin), '${assign}' when unset; the owner gets an e-mail.`)
  H.push(`// Answers { ok: true } only: the sender never reads anything back.`)
  H.push(`import { join } from 'node:path'`)
  H.push(`import { Hono } from 'hono'`)
  H.push(`import { HTTPException } from 'hono/http-exception'`)
  H.push(`import { getTableColumns } from 'drizzle-orm'`)
  H.push(`import { db } from '../db/client'`)
  H.push(`import { ${plural} } from '../db/schema'`)
  H.push(`import { assignMode } from './_assign'`)
  H.push(`import { clientIp, rateLimit } from './_guard'`)
  H.push(`import { loadHookConfig, readPayload, receive, secretOk } from './_hooks'`)
  H.push(`import { assignLead, notifyOwner, recordSource } from './_leads'`)
  H.push(`import { logActivity } from '${logFrom}'`)
  H.push('')
  H.push(`const config = loadHookConfig(join(import.meta.dir, '..', '..', 'imports', '${source}.json'))`)
  H.push('')
  H.push(`export const ${router} = new Hono().post('/:secret', rateLimit({ max: 60, windowSec: 60 }), async (c) => {`)
  H.push(`  if (!secretOk(c.req.param('secret'), process.env.${secretEnv})) throw new HTTPException(404, { message: 'not found' })`)
  H.push(`  const { payload, raw } = await readPayload(c.req.raw)`)
  H.push(`  let after = async () => {}`)
  H.push(`  await receive({ config, entity: '${plural}', columns: getTableColumns(${plural}), payload, raw, ip: clientIp(c) }, async (values, source, tx) => {`)
  H.push(`    const owner = await assignLead({ entity: '${plural}', ownerColumn: ${plural}.${ownerKey}, values, source, mode: assignMode(process.env.FORM_ASSIGN, '${assign}'), tx })`)
  H.push(`    // receive checked every value against the columns of ${plural}.`)
  H.push(`    const [row] = await tx`)
  H.push(`      .insert(${plural})`)
  H.push(`      .values({ ...(values as typeof ${plural}.$inferInsert), ${ownerKey}: owner.id })`)
  H.push(`      .returning()`)
  H.push(`    await logActivity(owner, '${singular}', row.id, 'created', ${subject}, tx)`)
  H.push(`    await recordSource('${plural}', row.id, 'hook:${source}', source, tx)`)
  H.push(`    after = () => notifyOwner(owner, ${subject}, '/${plural}/' + row.id, source)`)
  H.push(`    return row.id`)
  H.push(`  })`)
  H.push(`  await after()`)
  H.push(`  return c.json({ ok: true })`)
  H.push(`})`)
  writeFileSync(join(root, hookRel), H.join('\n') + '\n')
  writeFileSync(join(root, testRel), hookTest({ source, plural, entity, secretEnv, ownerKey, assign }))
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${router} } from './hook-${source}'` })
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/hooks/${source}', ${router})` })

  // The secret: a new random one in .env (and in .env.production when it exists: a different one, never printed).
  const envAdded = setEnv(join(root, '.env'), secretEnv, randomBytes(24).toString('base64url'))
  const prodAdded = existsSync(join(root, '.env.production')) && setEnv(join(root, '.env.production'), secretEnv, randomBytes(24).toString('base64url'))
  setEnv(join(root, '.env.example'), `# ${secretEnv}`, '<a long random string; the webhook URL ends with it>')

  const fresh = loadConfig(root)
  fresh.hooks = { ...fresh.hooks, [source]: { entity: plural, config: configRel, secretEnv } }
  saveConfig(root, fresh)

  const out = [`added webhook ${source} → ${plural}: POST /api/hooks/${source}/<secret> (JSON, form-encoded or multipart); answers { ok: true } only`]
  out.push(`  url    https://<your app>/api/hooks/${source}/<value of ${secretEnv} in .env${prodAdded ? '; .env.production has its own' : ''}>: paste it into the form builder's webhook settings`)
  out.push(`  map    ${configRel}${configNew ? ' (new: every field from a key of the same name; change the paths to the names the builder sends)' : ' (kept as it was)'}; crmrails help leads has examples`)
  out.push(`  guard  wrong secret 404; 60 per min per IP; the same "id" or body within hook.windowSec is stored once; log: /#/hook-log (admins)`)
  out.push(`  owner  ${assign === 'first-admin' ? 'the first admin' : 'managers in turn'} (LEAD_RULES in app/api/_leads.ts first; FORM_ASSIGN overrides); the owner gets an e-mail; UTM kept`)
  out.push(`  files  ${hookRel} ${testRel}${hooksAdded ? ' app/api/_hooks.ts app/api/_mapping.ts app/api/hook-log.ts app/db/hook-deliveries.ts' : ''}${leadsAdded ? ' app/api/_leads.ts app/api/lead-sources.ts app/db/lead-sources.ts' : ''}${tab ? ` (Source tab on ${tab})` : ''}`)
  if (envAdded) out.push(`  .env   ${secretEnv} (new random value)`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (migrate) out.push(migrateLine(root))
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

function hookTest({ source, plural, entity, secretEnv, ownerKey, assign }) {
  // What a builder sends for each required field, as code with n (a second delivery differs in every unique value).
  const sample = entity.fields
    .filter((f) => (f.required || f.unique) && !['ref', 'status', 'file'].includes(f.type))
    .map((f) => {
      const v = { money: `'12.50'`, bool: `'yes'`, int: 'String(n)', date: `'2026-05-01'`, datetime: `'2026-05-01T10:00:00Z'`, enum: lit(f.values?.[0] ?? ''), email: '`visitor${n}@example.com`' }[f.type] ?? `\`Test ${f.name} \${n}\``
      return `${JSON.stringify(f.name)}: ${v}`
    })
  const T = []
  T.push(`// The webhook from ${source}: tests written by \`crmrails add hook\`. crmrails check runs them.`)
  T.push(`// They post the starter mapping of imports/${source}.json (each field from a key of the same name); when you change`)
  T.push(`// the paths there, change \`delivery\` below to what ${source} really sends.`)
  T.push(`import { expect, test } from 'bun:test'`)
  T.push(`import { and, desc, eq } from 'drizzle-orm'`)
  T.push(`import { api } from '../api'`)
  T.push(`import { db } from '../db/client'`)
  T.push(`import { hookDeliveries, leadSources, ${plural} } from '../db/schema'`)
  T.push(`import { as } from './harness'`)
  T.push('')
  T.push(`process.env.${secretEnv} = 'test-secret-of-sixteen-chars-or-more'`)
  T.push(`const url = \`/api/hooks/${source}/\${process.env.${secretEnv}}\``)
  T.push(`const delivery = (n: number): Record<string, string> => ({ ${[...sample, `utm_source: 'test-ads'`].join(', ')} })`)
  T.push(`let ips = 0`)
  T.push(`const post = (path: string, form: Record<string, string>, ip = \`192.0.2.\${++ips}\`) =>`)
  T.push(`  api.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }, { ip })`)
  T.push(`const count = async () => (await db.select().from(${plural})).length`)
  T.push('')
  T.push(`test('a form-encoded delivery becomes a ${entity.singular} with its UTM; the answer is { ok: true } only', async () => {`)
  T.push(`  ${assign === 'first-admin' ? "as('admin')" : "as('manager')"}`)
  T.push(`  const res = await post(url, delivery(1))`)
  T.push(`  expect(res.status).toBe(200)`)
  T.push(`  expect(await res.json()).toEqual({ ok: true })`)
  T.push(`  const [row] = await db.select().from(${plural}).orderBy(desc(${plural}.id)).limit(1)`)
  T.push(`  expect(row.${ownerKey}).toBeGreaterThan(0)`)
  T.push(`  const [source] = await db.select().from(leadSources).where(and(eq(leadSources.entity, '${plural}'), eq(leadSources.rowId, row.id)))`)
  T.push(`  expect([source.via, source.utmSource]).toEqual(['hook:${source}', 'test-ads'])`)
  T.push(`})`)
  T.push('')
  T.push(`test('the same delivery twice is stored once and logged as a repeat', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  const before = await count()`)
  T.push(`  expect((await post(url, delivery(2))).status).toBe(200)`)
  T.push(`  expect((await post(url, delivery(2))).status).toBe(200)`)
  T.push(`  expect(await count()).toBe(before + 1)`)
  T.push(`  expect((await db.select().from(hookDeliveries).orderBy(desc(hookDeliveries.id)).limit(1))[0]?.status).toBe('duplicate')`)
  T.push(`})`)
  T.push('')
  T.push(`test('a wrong secret or none gets 404 and stores nothing', async () => {`)
  T.push(`  as('admin')`)
  T.push(`  const before = await count()`)
  T.push(`  expect((await post('/api/hooks/${source}/wrong-secret', delivery(3))).status).toBe(404)`)
  T.push(`  expect((await post('/api/hooks/${source}', delivery(3))).status).toBe(404)`)
  T.push(`  expect(await count()).toBe(before)`)
  T.push(`})`)
  T.push('')
  T.push(`test('one address is rate-limited after 60 deliveries a minute', async () => {`)
  T.push(`  let last = 0`)
  T.push(`  for (let i = 0; i < 61; i++) last = (await post('/api/hooks/${source}/wrong-secret', {}, '203.0.113.8')).status`)
  T.push(`  expect(last).toBe(429)`)
  T.push(`})`)
  return T.join('\n') + '\n'
}
