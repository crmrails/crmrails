#!/usr/bin/env node
// Builds crmrails.com into site/dist/ from the repository: README.md, llms.txt, CHANGELOG.md, BACKLOG.md,
// src/rules/topics/*.md, `crmrails help`, package.json, and the hand-written pages in site/content/.
// Node 20+, built-ins only. Usage: node site/build.mjs   (INDEXNOW_KEY=<32 hex> or =generate adds /<key>.txt)
// Every page is written twice: page/index.html and page.md with the same content. The build fails on a
// broken internal link, a missing twin, a title over 60 or a description over 155 characters.
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const SITE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(SITE, '..')
const DIST = join(SITE, 'dist')
const ORIGIN = 'https://crmrails.com'
const REPO = 'https://github.com/crmrails/crmrails'
const NPM = 'https://www.npmjs.com/package/crmrails'

// Self-tests: the number of ✓ lines `node scripts/smoke.mjs` printed on this version (about 17 minutes to run, 6 with --jobs).
const SELF_TESTS = 1245
const SELF_TESTS_ON = '2026-12-06'

const read = (p) => readFileSync(join(ROOT, p), 'utf8')
const pkg = JSON.parse(read('package.json'))
const VERSION = pkg.version
const CHANGELOG = read('CHANGELOG.md')
const RELEASED = (CHANGELOG.match(new RegExp(`^## ${VERSION.replace(/\./g, '\\.')} — (\\d{4}-\\d{2}-\\d{2})`, 'm')) ?? [])[1]
if (!RELEASED) fail(`CHANGELOG.md has no "## ${VERSION} — YYYY-MM-DD" heading`)
const README = read('README.md')
// The choosing skill: plugin/skills/crmrails/SKILL.md is the source; the site serves it as /SKILL.md with the page map below.
const SKILL = (() => {
  const text = read('plugin/skills/crmrails/SKILL.md')
  const m = /^---\nname: (\S+)\ndescription: (.+)\n---\n/.exec(text)
  if (!m || m[1] !== 'crmrails') fail('plugin/skills/crmrails/SKILL.md: front matter must be "name: crmrails" and a one-line description')
  if (m[2].length > 1024 || /: /.test(m[2])) fail('plugin/skills/crmrails/SKILL.md: the description must be at most 1024 characters, with no ": " (plain YAML)')
  return { text, description: m[2], body: text.slice(m[0].length).trim() }
})()
const DEFINITION = pkg.description
const HEADLINE = 'The web-app framework built for AI coding agents.'
const UPDATED = process.env.SITE_UPDATED || RELEASED
// Versions not on npm yet ("## x.y.z — unreleased" headings in CHANGELOG.md), and the newest of them: the one the
// repository is building towards, or none.
const UNRELEASED = [...CHANGELOG.matchAll(/^## (\d+\.\d+\.\d+) — unreleased/gm)].map((m) => m[1])
const NEXT = UNRELEASED[0] ?? null
/** "new in 0.5.0", plus "not released yet" while that version is unreleased. Fails on a version the changelog lacks. */
function since(v) {
  if (!new RegExp(`^## ${v.replace(/\./g, '\\.')} — `, 'm').test(CHANGELOG)) fail(`since(${v}): CHANGELOG.md has no "## ${v}" heading`)
  return UNRELEASED.includes(v) ? `new in ${v}, not released yet: npm has ${VERSION}` : `new in ${v}`
}
// Help topics that a later version added, for the "new in" line on their recipe pages.
const TOPIC_SINCE = { database: '0.5.0', theme: '0.5.0', notifications: '0.7.0', rights: '0.8.0', check: '0.8.0', languages: '0.8.0', visual: '0.9.0', problems: '0.10.0' }

function fail(msg) {
  console.error(`site/build.mjs: ${msg}`)
  process.exit(1)
}

// The one-line definition is the same on npm, in the README and on the site.
{
  const readmeLine = README.split('\n').find((l) => l.startsWith('**The web-app framework'))
  const plain = (readmeLine ?? '').replace(/\*\*/g, '').replace(/`/g, '')
  if (plain !== DEFINITION) fail(`README's definition line differs from package.json "description":\n  ${plain}\n  ${DEFINITION}`)
  if (!DEFINITION.startsWith(HEADLINE.slice(0, -1))) fail('package.json "description" must start with the headline')
  if (pkg.homepage !== ORIGIN) fail(`package.json "homepage" must be ${ORIGIN}`)
}

// ---------- Markdown → HTML (the subset the sources use) ----------

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const slug = (s) =>
  s.toLowerCase().replace(/`/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'section'

function inline(s) {
  const codes = []
  const imgs = []
  let t = s.replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`)
  t = esc(t)
  // ![alt](url): a screenshot from site/screens, with its real size and lazy loading.
  t = t.replace(/!\[([^\]]+)\]\(([^)\s]+)\)/g, (_, alt, url) => `\u0001${imgs.push(img(localHref(url), alt, true)) - 1}\u0001`)
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, url) => `<a href="${localHref(url)}">${text}</a>`)
  t = t.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`)
  t = t.replace(/\u0001(\d+)\u0001/g, (_, i) => imgs[i])
  return t
}

/** Width and height of a WebP file (lossy VP8, lossless VP8L or extended VP8X). */
function webpSize(file) {
  const b = readFileSync(file)
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') fail(`${file}: not a WebP file`)
  const kind = b.toString('ascii', 12, 16)
  if (kind === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff]
  if (kind === 'VP8L') { const v = b.readUInt32LE(21); return [(v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1] }
  if (kind === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1]
  fail(`${file}: unknown WebP chunk ${kind}`)
}
/** An <img> for a file in site/screens (served at /screens/…): size from the file, so the page does not jump. */
function img(url, alt, escaped = false) {
  const m = /^\/screens\/([\w-]+\.webp)$/.exec(url)
  if (!m) fail(`image ${url}: only /screens/<name>.webp is served`)
  const file = join(SITE, 'screens', m[1])
  if (!existsSync(file)) fail(`image ${url}: no ${relative(ROOT, file)}`)
  if (!alt || alt.length < 20) fail(`image ${url}: write an alt text that says what the screenshot shows`)
  const [w, h] = webpSize(file)
  return `<img src="${url}" width="${w}" height="${h}" alt="${escaped ? alt : esc(alt)}" loading="lazy" decoding="async">`
}
// In HTML, links to this site are root-relative; in Markdown they are absolute.
const localHref = (u) => (u.startsWith(ORIGIN + '/') ? u.slice(ORIGIN.length) : u === ORIGIN ? '/' : u)

function guessLang(code) {
  const t = code.trim()
  if (/^[{[]/.test(t)) return 'json'
  if (/^(\$ |bunx |npx |bun |cd |curl |ssh|node |git |docker |# |crmrails )/m.test(t.split('\n')[0])) return 'bash'
  if (/\b(function|const|import|export|await)\b|=>/.test(t)) return 'ts'
  return 'text'
}

const isItem = (l) => /^(\s*)([-*]|\d+\.)\s+/.exec(l)
const isBlockStart = (l) => /^(#{1,6}\s|```|>|\||---+\s*$)/.test(l) || isItem(l)

function mdToHtml(md) {
  const lines = md.replace(/\r/g, '').split('\n')
  const out = []
  const ids = new Set()
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    let m
    if ((m = /^```(\w*)\s*$/.exec(line))) {
      const code = []
      i++
      while (i < lines.length && !/^```\s*$/.test(lines[i])) code.push(lines[i++])
      i++
      const text = code.join('\n')
      out.push(`<pre><code class="language-${m[1] || guessLang(text)}">${esc(text)}</code></pre>`)
      continue
    }
    if ((m = /^(#{1,6})\s+(.*?)\s*(?:\{#([\w-]+)\})?\s*$/.exec(line))) {
      const level = m[1].length
      let id = m[3] || slug(m[2])
      if (ids.has(id)) { let n = 2; while (ids.has(`${id}-${n}`)) n++; id = `${id}-${n}` }
      ids.add(id)
      out.push(`<h${level} id="${id}">${inline(m[2])}</h${level}>`)
      i++
      continue
    }
    if (/^---+\s*$/.test(line)) { out.push('<hr>'); i++; continue }
    if (line.startsWith('|') && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))
      const head = cells(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].startsWith('|')) rows.push(cells(lines[i++]))
      out.push(
        `<div class="tbl"><table><thead><tr>${head.map((h) => `<th scope="col">${inline(h)}</th>`).join('')}</tr></thead><tbody>` +
          rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('') +
          '</tbody></table></div>',
      )
      continue
    }
    if (line.startsWith('>')) {
      const q = []
      while (i < lines.length && lines[i].startsWith('>')) q.push(lines[i++].replace(/^>\s?/, ''))
      out.push(`<blockquote>${mdToHtml(q.join('\n'))}</blockquote>`)
      continue
    }
    if (isItem(line)) {
      const items = []
      while (i < lines.length) {
        const l = lines[i]
        const it = isItem(l)
        if (it) { items.push({ indent: it[1].length, ordered: /\d/.test(it[2]), start: parseInt(it[2], 10), text: l.slice(it[0].length) }); i++; continue }
        if (!l.trim()) {
          let j = i + 1
          while (j < lines.length && !lines[j].trim()) j++
          if (j < lines.length && (isItem(lines[j]) || /^\s{2,}\S/.test(lines[j]))) { i = j; continue }
          break
        }
        if (/^\s+\S/.test(l) || !isBlockStart(l)) { items[items.length - 1].text += ' ' + l.trim(); i++; continue }
        break
      }
      let k = 0
      const level = () => {
        const { indent, ordered, start } = items[k]
        // A numbered list split by a code block goes on with its own number (3. after a block is not 1.).
        let h = ordered ? (start > 1 ? `<ol start="${start}">` : '<ol>') : '<ul>'
        while (k < items.length && items[k].indent >= indent) {
          if (items[k].indent > indent) { h = h.replace(/<\/li>$/, '') + level() + '</li>'; continue }
          h += `<li>${inline(items[k].text)}</li>`
          k++
        }
        return h + (ordered ? '</ol>' : '</ul>')
      }
      while (k < items.length) out.push(level())
      continue
    }
    const para = []
    while (i < lines.length && lines[i].trim() && !(para.length && isBlockStart(lines[i]))) para.push(lines[i++].trim())
    out.push(`<p>${inline(para.join(' '))}</p>`)
  }
  return out.join('\n')
}

/** Indented code blocks (the topics use them) become fenced blocks with a language. */
function fenceIndented(md) {
  const lines = md.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    const prevBlank = i === 0 || !lines[i - 1].trim()
    if (prevBlank && /^ {4,}\S/.test(l) && !isItem(l)) {
      const block = []
      let j = i
      while (j < lines.length && (/^ {4,}/.test(lines[j]) || (!lines[j].trim() && j + 1 < lines.length && /^ {4,}/.test(lines[j + 1])))) block.push(lines[j++])
      const min = Math.min(...block.filter((b) => b.trim()).map((b) => b.match(/^ */)[0].length))
      const code = block.map((b) => b.slice(min)).join('\n')
      out.push('```' + guessLang(code), code, '```')
      i = j - 1
      continue
    }
    out.push(l)
  }
  return out.join('\n')
}

// ---------- Sources ----------

/** A README section's body (without its heading), up to the next heading of the same or a higher level. */
function readmeSection(heading, md = README) {
  const lines = md.split('\n')
  const start = lines.findIndex((l) => l.replace(/^#+\s*/, '').trim() === heading && /^#+\s/.test(l))
  if (start < 0) fail(`README.md has no section "${heading}"`)
  const level = lines[start].match(/^#+/)[0].length
  let end = start + 1
  while (end < lines.length && !(new RegExp(`^#{1,${level}}\\s`).test(lines[end]))) end++
  return rewriteLinks(lines.slice(start + 1, end).join('\n').replace(/\n---\s*$/, '').trim())
}

// README links → site URLs. An unknown anchor fails the build, so a renamed README heading cannot leave a dead link.
const README_LINKS = {
  '#1-online-booking-for-my-salon-stylists-with-their-own-schedules-clients-book-and-cancel-themselves': '/use-cases/salon-booking',
  '#2-we-pay-for-hubspot-build-our-own-crm-and-move-the-data': '/use-cases/crm-from-hubspot',
  '#3-an-inventory-app-stock-in-and-out-stock-can-never-go-negative': '/use-cases/inventory',
  '#more-requests-in-a-few-lines': '/use-cases',
  '#not-built--choose-something-else': '/docs/when-to-use#not-built',
  '#evidence-with-caveats': '/evidence',
  'llms.txt': '/docs/reference',
  'CHANGELOG.md': '/changelog',
  'BACKLOG.md': '/roadmap',
  plugin: '/docs/agent-skill',
  'plugin/evals': '/docs/agent-skill#how-the-trigger-was-tested',
}
function rewriteLinks(md) {
  return md.replace(/\]\(([^)\s]+)\)/g, (all, url) => {
    if (/^https?:/.test(url)) return all
    if (!(url in README_LINKS)) fail(`README link "${url}" has no site URL; add it to README_LINKS`)
    return `](${README_LINKS[url]})`
  })
}

const TOPICS = readdirSync(join(ROOT, 'src/rules/topics')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort()
function cliHelp() {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin/crmrails.mjs'), 'help'], { encoding: 'utf8' })
  if (r.status !== 0) fail(`crmrails help failed: ${r.stderr}`)
  return r.stdout.trimEnd()
}

// ---------- Pages ----------

const pages = []
const page = (p) => {
  for (const k of ['url', 'title', 'description', 'h1', 'md']) if (!p[k]) fail(`page ${p.url}: no ${k}`)
  if (p.title.length > 60) fail(`title over 60 characters (${p.title.length}) on ${p.url}: ${p.title}`)
  if (p.description.length > 155) fail(`description over 155 characters (${p.description.length}) on ${p.url}`)
  if (pages.some((q) => q.url === p.url)) fail(`two pages at ${p.url}`)
  pages.push({ updated: UPDATED, og: 'docs', type: 'TechArticle', ...p })
}

const vars = {
  version: VERSION,
  released: RELEASED,
  updated: UPDATED,
  selfTests: String(SELF_TESTS),
  selfTestsOn: SELF_TESTS_ON,
  definition: DEFINITION,
  headline: HEADLINE,
  topics: TOPICS.join('|'),
  recipeCount: String(TOPICS.length),
}
// {{readme: <heading>}} with options after "|": shift=N (headings N levels down), after=<text> (only what follows the
// first <text> in the section, for a page that says the section's opening in its own words).
function expand(md, file) {
  return md
    .replace(/\{\{readme:\s*([^}|]+?)\s*((?:\|[^}|]*)*)\}\}/g, (_, h, opts) => {
      const o = Object.fromEntries(opts.split('|').slice(1).map((x) => { const i = x.indexOf('='); return [x.slice(0, i).trim(), x.slice(i + 1).trim()] }))
      let body = readmeSection(h)
      if (o.after) {
        const at = body.indexOf(o.after)
        if (at < 0) fail(`${file}: README section "${h}" has no "${o.after}"`)
        body = body.slice(at + o.after.length).trim()
      }
      return o.shift ? body.replace(/^(#+)/gm, (x) => x + '#'.repeat(Number(o.shift))) : body
    })
    .replace(/\{\{since:\s*([\d.]+)\}\}/g, (_, v) => since(v))
    .replace(/\{\{(\w+)\}\}/g, (all, k) => {
      if (k in vars) return vars[k]
      if (k in generated) return generated[k]()
      fail(`${file}: unknown placeholder ${all}`)
    })
}

// Content files: front matter (key: value lines between ---), then Markdown.
function loadContent(dir = join(SITE, 'content'), base = '') {
  for (const f of readdirSync(dir).sort()) {
    const p = join(dir, f)
    if (statSync(p).isDirectory()) { loadContent(p, `${base}/${f}`); continue }
    if (!f.endsWith('.md')) continue
    const raw = readFileSync(p, 'utf8')
    const m = /^---\n([\s\S]*?)\n---\n/.exec(raw)
    if (!m) fail(`${relative(ROOT, p)}: no front matter`)
    const meta = Object.fromEntries(m[1].split('\n').filter(Boolean).map((l) => { const i = l.indexOf(':'); return [l.slice(0, i).trim(), l.slice(i + 1).trim()] }))
    const name = f.slice(0, -3)
    const url = meta.url || (name === 'index' ? base || '/' : `${base}/${name}`)
    page({ ...meta, url, order: Number(meta.order ?? 100), crumbs: crumbsFor(url, meta.h1), source: relative(ROOT, p), md: () => expand(raw.slice(m[0].length).trim(), f) })
  }
}

const SECTION_NAMES = { docs: 'Docs', 'use-cases': 'Use cases', compare: 'Compare', recipes: 'Recipes' }
function crumbsFor(url, h1) {
  const parts = url.split('/').filter(Boolean)
  const crumbs = [['Home', '/']]
  let acc = ''
  parts.forEach((p, i) => {
    acc += '/' + p
    crumbs.push([i === parts.length - 1 ? shortCrumb(h1) : SECTION_NAMES[p] ?? p, acc])
  })
  return url === '/' ? [] : crumbs
}
const shortCrumb = (h1) => (h1.length > 48 ? h1.split(/[:—(]/)[0].trim() : h1)

// Recipes ↔ use cases: one table drives both directions of the links.
const RECIPE_USE_CASES = {
  accounts: ['client-portal', 'memberships-and-fees', 'yoga-studio-classes'],
  booking: ['clinic-booking', 'salon-booking'],
  changes: [],
  check: ['internal-tool-with-roles', 'client-portal', 'crm-from-hubspot'],
  classes: ['yoga-studio-classes'],
  crm: ['crm-from-hubspot'],
  database: [],
  deploy: ['clinic-booking', 'salon-booking', 'crm-from-hubspot', 'client-portal', 'inventory', 'internal-tool-with-roles', 'leads-from-website', 'yoga-studio-classes', 'memberships-and-fees', 'tool-library'],
  files: ['client-portal'],
  import: ['crm-from-hubspot', 'inventory'],
  invoices: [],
  jobs: ['clinic-booking', 'salon-booking', 'yoga-studio-classes', 'memberships-and-fees', 'tool-library'],
  languages: [],
  leads: ['leads-from-website', 'crm-from-hubspot'],
  lists: ['crm-from-hubspot', 'inventory', 'internal-tool-with-roles', 'tool-library'],
  notifications: ['salon-booking', 'clinic-booking', 'client-portal'],
  owners: ['clinic-booking', 'crm-from-hubspot', 'client-portal'],
  payments: ['yoga-studio-classes', 'memberships-and-fees'],
  problems: ['clinic-booking', 'salon-booking', 'crm-from-hubspot', 'client-portal', 'memberships-and-fees'],
  public: ['leads-from-website', 'client-portal', 'tool-library', 'yoga-studio-classes'],
  reports: ['inventory', 'crm-from-hubspot'],
  rights: ['internal-tool-with-roles', 'client-portal', 'crm-from-hubspot'],
  roles: ['internal-tool-with-roles', 'inventory', 'clinic-booking'],
  signin: ['internal-tool-with-roles', 'client-portal'],
  tenants: [],
  tests: ['clinic-booking', 'internal-tool-with-roles'],
  theme: ['client-portal', 'salon-booking', 'yoga-studio-classes'],
  totals: ['inventory', 'tool-library'],
  visual: [],
}
for (const t of TOPICS) if (!(t in RECIPE_USE_CASES)) fail(`topic ${t} is missing from RECIPE_USE_CASES`)

// Search titles and descriptions of the recipe pages (the body is the topic file itself).
const RECIPE_META = {
  accounts: ['Customer, dealer and tenant sign-in — crmrails recipe', 'Give customers, dealers or tenants their own sign-in that sees only rows of their record: add accounts, invites, what check probes.'],
  booking: ['Online booking: hours, slots and seats — crmrails recipe', 'Booking with crmrails: working hours, days off, free slots, no double booking, seats, whole days, staff schedules, a public page.'],
  changes: ['What changed, in plain words, and undo — crmrails recipe', 'After every agent change: who may now see or change what, money, messages, public pages, deleted data, in plain words; undo of code and data together.'],
  check: ['What crmrails check probes — crmrails recipe', 'The route probe: every route as a visitor, another manager, each role and account kind; PDFs, ZIPs, counts, owner changes, bounds, jobs, public lookups.'],
  classes: ['Group classes with places and a waitlist — crmrails recipe', 'Timetable classes (yoga, dance, courses): places taken without overbooking, weekly series, a waitlist, a public schedule, attendance, teachers.'],
  database: ['SQLite or Postgres as the app database — crmrails recipe', 'Pick SQLite or Postgres: DATABASE_URL, PGlite for local work and check, deploys with pg_dump backups, moving a SQLite app to Postgres.'],
  crm: ['CRM tasks, calendar, views, bulk edit — crmrails recipe', 'Make a CRM people use daily: tasks with assignees, My tasks, calendars, saved views, bulk edit, comments and change history.'],
  deploy: ['Deploy to Fly.io or a server with rollback — crmrails recipe', 'Put a crmrails app online: ship fly (no server) or ship init, then ship; automatic rollback, backups to S3-compatible storage, restore, Docker hosts.'],
  files: ['File uploads with access rules — crmrails recipe', 'File fields for contracts, scans and photos: types and size limits, downloads only for whoever may see the row, what check probes.'],
  import: ['Import from CSV, Excel or a SaaS API — crmrails recipe', 'Move data from a spreadsheet or a SaaS (HubSpot, Pipedrive, Zoho) with crmrails import: configs, owners, OAuth2, dry runs, undo.'],
  invoices: ['Invoices and quotes with lines and tax — crmrails recipe', 'Invoices, quotes and credit notes: lines, discounts, tax rates, numbers per year, a PDF, paid in parts, invoices from hours worked and monthly fees.'],
  jobs: ['E-mail reminders and scheduled jobs — crmrails recipe', 'Reminders before a date and recurring jobs (monthly charges) run once per moment by the scheduler inside the app; e-mail providers.'],
  languages: ['Interface languages and locales — crmrails recipe', 'An app in Spanish, German, Portuguese, French, Russian or English: --lang, crmrails lang, the dictionary, plurals, dates and money by locale.'],
  leads: ['Lead forms, website embeds, webhooks — crmrails recipe', 'Lead forms, the same form on WordPress or Webflow, webhooks from Typeform or Google Forms, UTM per lead, who gets each lead.'],
  lists: ['List filters, overdue and saved lists — crmrails recipe', 'What every list takes: search, link, status and date filters (before today, within 7 days, overdue), add view for saved lists, paging.'],
  notifications: ['Telegram and SMS notifications — crmrails recipe', 'Let staff and clients pick e-mail, Telegram or SMS per kind of message: one outbox with retries, Connect Telegram, confirmed numbers, SMS limits, STOP.'],
  owners: ['Row owners and unique fields — crmrails recipe', 'Who owns a new row (parent, first required link, creator), --owner-from, and what a 409 on a :unique or :unique:global field reveals.'],
  payments: ['Payments with Stripe or manual — crmrails recipe', 'Take money for rows: a payments ledger, pay links, Stripe Checkout or manual, class packs as credits, monthly charges, verified webhooks.'],
  problems: ['Errors in production in plain words — crmrails recipe', 'The error log of every app: failed routes, jobs, messages, payment webhooks, slow pages; a Problems page for admins, a message to the owner, crmrails logs.'],
  public: ['Public pages without sign-in — crmrails recipe', 'Pages visitors use without signing in: public catalogs (add catalog), public-read tables, rate limits, lookups by code, and what check calls.'],
  reports: ['Reports, CSV/Excel export, print forms — crmrails recipe', 'Sums and counts by field or period with a chart, CSV and Excel export of every list, printable invoices and work orders.'],
  rights: ['Who may do what: app/rights.ts — crmrails recipe', 'One table of rights per app: rows, actions, hidden and by-design columns per role and account kind; default deny; how check holds the code to it.'],
  roles: ['Staff roles and assigned rows — crmrails recipe', 'Roles beyond admin and manager (technician, doctor, team lead): rights per table, rows assigned to the person, 403s, what check probes.'],
  signin: ['Password reset, invites and two-factor — crmrails recipe', 'Sign-in in every crmrails app: password reset, invites by e-mail, password change, two-factor codes, and the misuse check tries.'],
  tenants: ['Multi-company apps with organizations — crmrails recipe', 'Apps where each company signs up and sees only its own data (--tenants): orgId on every table, forms per organization, limits.'],
  theme: ['Theme: logo, accent colour, dark mode — crmrails recipe', 'The look of a crmrails app: name and logo, an accent with readable shades, neutral tone, font, radius, density, light and dark, contrast warnings.'],
  tests: ['Tests for business rules — crmrails recipe', 'Writing bun tests for business rules in a crmrails app: the harness (as, anon, seed), and the valid bodies at the top of each test file.'],
  visual: ['Page screenshots and the Point button — crmrails recipe', 'try --visual: every page in headless Chrome as each role, at desktop, phone and dark, with layout findings; the Point button names a clicked element.'],
  totals: ['Stock, debt and invoice totals — crmrails recipe', 'Computed totals (stock, debt, hours this year) with add total: signed ledgers, period totals, calc totals, min/max bounds in one transaction.'],
}
for (const t of TOPICS) if (!RECIPE_META[t]) fail(`topic ${t} has no RECIPE_META title`)

const pageByUrl = (u) => pages.find((p) => p.url === u)
const linkList = (urls) => urls.map((u) => { const p = pageByUrl(u); if (!p) fail(`no page ${u}`); return `- [${p.h1}](${ORIGIN}${u}): ${p.description}` }).join('\n')

// Placeholders that list other pages; resolved after every page is known.
const generated = {
  useCaseList: () => linkList(pages.filter((p) => p.url.startsWith('/use-cases/')).sort(byOrder).map((p) => p.url)),
  compareList: () => linkList(pages.filter((p) => p.url.startsWith('/compare/')).sort(byOrder).map((p) => p.url)),
  recipeList: () => TOPICS.map((t) => `- [${topicTitle(t)}](${ORIGIN}/docs/recipes/${t}): \`crmrails help ${t}\``).join('\n'),
  docsStart: () => linkList(DOCS_NAV.Start),
  docsGuides: () => linkList(DOCS_NAV.Guides),
  docsReference: () => linkList(DOCS_NAV.Reference),
  cliHelp: () => '```text\n' + cliHelp() + '\n```',
  topicCommands: () => TOPICS.map((t) => `\`crmrails help ${t}\``).join(', '),
  skillDescription: () => SKILL.description,
  // Pages built from the repository (help output, llms.txt, README sections) already describe the unreleased version.
  unreleasedNote: () => (NEXT ? `This page is built from the repository, which already holds ${NEXT} (not released yet: npm has ${VERSION}). What the [changelog](${ORIGIN}/changelog) lists under ${NEXT} is not in the npm package until ${NEXT} is published; check \`npx crmrails --version\`.` : ''),
  ...Object.fromEntries(
    ['clinic-booking', 'salon-booking', 'crm-from-hubspot', 'client-portal', 'inventory', 'internal-tool-with-roles', 'leads-from-website', 'yoga-studio-classes', 'memberships-and-fees', 'tool-library'].map((u) => [
      'recipesFor_' + u.replace(/-/g, '_'),
      () => {
        const ts = TOPICS.filter((t) => RECIPE_USE_CASES[t].includes(u))
        return ts.map((t) => `- [${topicTitle(t)}](${ORIGIN}/docs/recipes/${t}) (\`crmrails help ${t}\`)`).join('\n') + `\n- [Quick start](${ORIGIN}/docs/quick-start): the first app and a green check in five minutes`
      },
    ]),
  ),
}
const byOrder = (a, b) => a.order - b.order || a.url.localeCompare(b.url)

const topicSource = (t) => read(`src/rules/topics/${t}.md`)
const topicTitle = (t) => topicSource(t).split('\n')[0].replace(/^#\s*/, '')

const DOCS_NAV = {
  Start: ['/docs/quick-start', '/docs/when-to-use', '/docs/agents', '/docs/agent-skill'],
  Guides: ['/docs/how-check-works', '/docs/theming', '/docs/deploy', '/docs/upgrading', '/docs/troubleshooting'],
  Reference: ['/docs/generators', '/docs/cli', '/docs/reference'],
}

loadContent()

// One page per help topic, from src/rules/topics/<topic>.md (what `crmrails help <topic>` prints).
TOPICS.forEach((t, n) => {
  const src = topicSource(t)
  const h1 = topicTitle(t)
  // Only blank lines are cut from the top: .trim() took the first line's indent, and an indented block right under the
  // title became a paragraph.
  const body = fenceIndented(src.split('\n').slice(1).join('\n').replace(/^\s*\n/, '').trimEnd())
  const uses = RECIPE_USE_CASES[t]
  const short = h1.split(/[:(]/)[0].trim()
  page({
    url: `/docs/recipes/${t}`,
    order: n,
    title: RECIPE_META[t][0],
    description: RECIPE_META[t][1],
    h1,
    crumbs: [['Home', '/'], ['Docs', '/docs'], ['Recipes', '/docs/recipes'], [short, `/docs/recipes/${t}`]],
    source: `src/rules/topics/${t}.md`,
    section: 'Recipes',
    navTitle: short,
    llms: `\`crmrails help ${t}\``,
    md: () =>
      (TOPIC_SINCE[t]
        ? `This is the recipe that \`crmrails help ${t}\` prints from crmrails ${TOPIC_SINCE[t]} on (${since(TOPIC_SINCE[t])}), for developers and AI coding agents building an app with crmrails. Inside an app, \`bunx crmrails help ${t}\` gives the same text for the installed version; an older version has no such topic.\n\n`
        : `This is the recipe that \`crmrails help ${t}\` prints in crmrails ${VERSION}, for developers and AI coding agents building an app with crmrails. Inside an app, \`bunx crmrails help ${t}\` gives the same text for the installed version.\n\n`) +
      body +
      `\n\n## Where this recipe is used\n\n` +
      (uses.length
        ? uses.map((u) => `- [${pageByUrl('/use-cases/' + u).h1}](${ORIGIN}/use-cases/${u})`).join('\n')
        : `- [When to use crmrails](${ORIGIN}/docs/when-to-use) (no use-case page builds on this recipe yet)`) +
      `\n- [All recipes](${ORIGIN}/docs/recipes) · [Generators](${ORIGIN}/docs/generators) · [Quick start](${ORIGIN}/docs/quick-start)\n`,
  })
})

// The package's llms.txt reads inside the package; on the site its references to the README and to the topic files become
// pages of this site. The file in the package is not changed.
function referenceLinks(md) {
  const out = md
    .replace(/see the README\)/g, `see [When to use crmrails](${ORIGIN}/docs/when-to-use))`)
    .replace(/`?src\/rules\/topics\/([a-z]+)\.md`?/g, (all, t) => (TOPICS.includes(t) ? `${ORIGIN}/docs/recipes/${t}` : all))
    .replace(/(?<!\[)`crmrails help ([a-z]+)`/g, (all, t) => (TOPICS.includes(t) ? `[${all}](${ORIGIN}/docs/recipes/${t})` : all))
  if (/see the README|src\/rules\//.test(out)) fail('llms.txt: a README or src/rules reference has no site URL; map it in referenceLinks()')
  return out
}

// The package's llms.txt: the whole framework in one file.
page({
  url: '/docs/reference',
  order: 30,
  title: 'crmrails reference: every generator, route and rule',
  description: `The whole crmrails ${VERSION} framework in one page: generators, routes, where code goes, commands, the rules check enforces and what it misses.`,
  h1: 'Framework reference',
  crumbs: [['Home', '/'], ['Docs', '/docs'], ['Reference', '/docs/reference']],
  source: 'llms.txt',
  section: 'Reference',
  llms: 'the llms.txt shipped inside the npm package',
  md: () => {
    const body = referenceLinks(read('llms.txt').split('\n').slice(1).join('\n').trim())
    return `This page is the \`llms.txt\` file shipped inside the crmrails ${VERSION} npm package: the whole framework in one file, for AI coding agents and developers who want every generator, route and rule in one place. It is long on purpose; the [recipes](${ORIGIN}/docs/recipes) split the same rules by topic.${NEXT ? ' ' + generated.unreleasedNote() : ''}\n\n` +
      body.replace(/^> /, '') + '\n'
  },
})

page({
  url: '/changelog',
  order: 90,
  title: `crmrails changelog: what changed in each version`,
  description: `Every crmrails version up to ${VERSION} (0.3.0 was the first public release), with the changes that need action in existing apps marked Changed.`,
  h1: 'Changelog',
  crumbs: [['Home', '/'], ['Changelog', '/changelog']],
  source: 'CHANGELOG.md',
  og: 'docs',
  type: 'WebPage',
  section: 'Reference',
  llms: 'every version; 0.3.0 is the first public release (0.1 and 0.2 were internal); **Changed:** marks what needs action in an existing app',
  md: () =>
    `The changelog of crmrails, the web-app framework built for AI coding agents, from CHANGELOG.md in the repository. The current release on npm is ${VERSION} (${RELEASED}); 0.3.0 is the first public release, and 0.1 and 0.2 were internal versions that were never on npm. Lines marked **Changed:** need action in apps made with an earlier version: see [Upgrading](${ORIGIN}/docs/upgrading). An "unreleased" section describes the next version and is not on npm yet.\n\n` +
    CHANGELOG.split('\n').slice(1).join('\n').trim() + '\n',
})

page({
  url: '/roadmap',
  order: 91,
  title: 'crmrails roadmap: what is missing and what comes next',
  description: 'What AI judges named as missing from crmrails, what is done (deploy, Telegram and SMS, check 2.0, languages) and what comes next: invoices, inspector.',
  h1: 'Roadmap',
  crumbs: [['Home', '/'], ['Roadmap', '/roadmap']],
  source: 'BACKLOG.md',
  type: 'WebPage',
  section: 'Evidence',
  llms: 'the backlog, with status per item',
  md: () =>
    `The crmrails roadmap is its backlog (BACKLOG.md in the repository), for anyone deciding whether a missing feature is coming. It describes the state after release ${VERSION}. Nothing here is a promise or a date.\n\n` +
    BACKLOG().replace(/^# Backlog\s*/, '').trim() + '\n',
})
function BACKLOG() { return read('BACKLOG.md') }

// /ui-kit: the components of the default theme, rendered with the CSS apps ship (site/ui-kit.mjs).
const uikit = await import('./ui-kit.mjs')
page({
  ...uikit.meta,
  order: 10.6,
  crumbs: [['Home', '/'], ['UI kit', '/ui-kit']],
  source: 'src/theme/components.css',
  noWebFonts: true,
  md: () => uikit.markdown({ ORIGIN, since }),
})

// ---------- HTML ----------

const MARK = readFileSync(join(SITE, 'brand/mark.svg'), 'utf8').trim().replace('<svg ', '<svg aria-hidden="true" focusable="false" ').replace(/ role="img" aria-label="crmrails"/, '').replace(/<title>.*?<\/title>/, '')
const css = readFileSync(join(SITE, 'assets/site.css'))
const CSS_URL = `/assets/site.${createHash('sha256').update(css).digest('hex').slice(0, 10)}.css`
// The kit's stylesheet: the app's crmrails.css scoped to the previews, plus the kit page's own frame (hashed, long cache).
const kitCss = uikit.css(readFileSync(join(SITE, 'assets/ui-kit.css'), 'utf8'))
const KIT_CSS_URL = `/ui-kit/assets/crmrails.${createHash('sha256').update(kitCss).digest('hex').slice(0, 10)}.css`
const mdUrl = (u) => (u === '/' ? '/index.md' : `${u}.md`)
const OG = { home: '/og.png', docs: '/og/docs.png', 'use-cases': '/og/use-cases.png', compare: '/og/compare.png', evidence: '/og/evidence.png' }
const NAV = [['Docs', '/docs'], ['UI kit', '/ui-kit'], ['Use cases', '/use-cases'], ['Compare', '/compare'], ['Evidence', '/evidence'], ['Changelog', '/changelog']]

function head(p, jsonld) {
  const url = ORIGIN + (p.url === '/' ? '/' : p.url)
  const img = ORIGIN + OG[p.og]
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.description)}">
${p.noindex ? '<meta name="robots" content="noindex">' : `<link rel="canonical" href="${url}">
<link rel="alternate" type="text/markdown" href="${ORIGIN}${mdUrl(p.url)}" title="This page in Markdown">`}
<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
<meta property="og:site_name" content="crmrails">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.description)}">
<meta property="og:url" content="${url}">
<meta property="og:type" content="${p.url === '/' ? 'website' : 'article'}">
<meta property="og:image" content="${img}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(p.title)}">
<meta name="twitter:description" content="${esc(p.description)}">
<meta name="twitter:image" content="${img}">
<meta name="theme-color" content="#141414">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/site.webmanifest">
${p.noWebFonts ? '' : `<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&amp;family=JetBrains+Mono:wght@400;600&amp;display=swap">
`}<link rel="stylesheet" href="${CSS_URL}">
${p.url === '/ui-kit' ? `<link rel="stylesheet" href="${KIT_CSS_URL}">\n` : ''}${jsonld.map((j) => `<script type="application/ld+json">${JSON.stringify(j).replace(/</g, '\\u003c')}</script>`).join('\n')}
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<header class="top"><div class="wrap">
<a class="logo" href="/" aria-label="crmrails home">${MARK}<span>crmrails</span></a>
<nav class="main" aria-label="Main">
${NAV.map(([t, u]) => `<a href="${u}"${p.url === u || p.url.startsWith(u + '/') ? ' aria-current="page"' : ''}>${t}</a>`).join('\n')}
<a class="gh" href="${REPO}">GitHub</a>
</nav>
</div></header>
`
}

function foot() {
  return `<footer><div class="wrap">
<span class="fver">crmrails ${VERSION} · MIT · updated ${UPDATED}</span>
<nav aria-label="Footer">
<a href="/docs/quick-start">Quick start</a>
<a href="/docs">Docs</a>
<a href="/use-cases">Use cases</a>
<a href="/roadmap">Roadmap</a>
<a href="/llms.txt">llms.txt</a>
<a href="/llms-full.txt">llms-full.txt</a>
<a href="/SKILL.md">SKILL.md</a>
<a href="/sitemap.md">Sitemap</a>
<a href="${NPM}">npm</a>
<a href="${REPO}">GitHub</a>
<a href="${REPO}/blob/main/LICENSE">License</a>
</nav>
</div></footer>
</body>
</html>
`
}

const crumbsHtml = (c) =>
  c.length ? `<nav class="crumbs" aria-label="Breadcrumb"><ol>${c.map(([t, u], i) => (i === c.length - 1 ? `<li><span aria-current="page">${esc(t)}</span></li>` : `<li><a href="${u}">${esc(t)}</a></li>`)).join('')}</ol></nav>` : ''
const crumbsLd = (c) => ({
  '@context': 'https://schema.org',
  '@type': 'BreadcrumbList',
  itemListElement: c.map(([t, u], i) => ({ '@type': 'ListItem', position: i + 1, name: t, item: ORIGIN + (u === '/' ? '/' : u) })),
})

function sideNav(p) {
  const group = (name, urls) =>
    `<h2>${name}</h2><ul>${urls.map((u) => { const q = pageByUrl(u); return `<li><a href="${u}"${u === p.url ? ' aria-current="page"' : ''}>${esc(q.navTitle || q.h1)}</a></li>` }).join('')}</ul>`
  return `<aside class="side" aria-label="Documentation">
${group('Start', DOCS_NAV.Start)}
${group('Guides', DOCS_NAV.Guides)}
${group('Reference', DOCS_NAV.Reference)}
${group('Recipes', TOPICS.map((t) => `/docs/recipes/${t}`))}
</aside>`
}

function pageLd(p) {
  const url = ORIGIN + p.url
  const base = {
    '@context': 'https://schema.org',
    '@type': p.type,
    headline: p.h1,
    name: p.title,
    description: p.description,
    url,
    mainEntityOfPage: url,
    inLanguage: 'en',
    dateModified: p.updated,
    datePublished: p.published || RELEASED,
    author: { '@type': 'Organization', name: 'crmrails', url: ORIGIN },
    publisher: { '@type': 'Organization', name: 'crmrails', url: ORIGIN, logo: { '@type': 'ImageObject', url: `${ORIGIN}/mark-512.png` } },
    image: ORIGIN + OG[p.og],
    about: { '@type': 'SoftwareApplication', name: 'crmrails', softwareVersion: VERSION, url: ORIGIN },
  }
  if (p.type === 'TechArticle') base.proficiencyLevel = 'Beginner'
  return [base, crumbsLd(p.crumbs)]
}

function renderPage(p) {
  const isDocs = p.url.startsWith('/docs')
  const body = mdToHtml(p.mdText)
  return (
    head(p, pageLd(p)) +
    `<div class="wrap"><div class="layout${isDocs ? '' : ' single'}">
${isDocs ? sideNav(p) : ''}
<main id="content"><article class="doc">
${crumbsHtml(p.crumbs)}
<h1>${inline(p.h1)}</h1>
<p class="meta">Updated <time datetime="${p.updated}">${p.updated}</time> · v${VERSION} · <a href="${mdUrl(p.url)}">Markdown</a>${p.source ? ` · source: <code>${esc(p.source)}</code>` : ''}</p>
${body}
</article></main>
</div></div>
` +
    foot()
  )
}

const pageMd = (p) => `# ${p.h1}\n\nUpdated ${p.updated} · crmrails v${VERSION} · ${ORIGIN}${p.url === '/' ? '/' : p.url}\n\n${p.mdText.trim()}\n`

// ---------- Home ----------

const home = await import('./home.mjs')
const homePage = {
  url: '/',
  title: 'crmrails: the web-app framework built for AI coding agents',
  description: 'Open-source framework for AI coding agents: CRMs, booking, inventory and portals from generators; access rules probed by crmrails check. MIT, on npm.',
  h1: HEADLINE,
  og: 'home',
  crumbs: [],
  updated: UPDATED,
  type: 'WebPage',
  order: 0,
  llms: 'what crmrails is, "Can it build my app?" (a capability matrix), a prompt to paste into a coding agent, an example, FAQ',
}

// ---------- Write ----------

rmSync(DIST, { recursive: true, force: true })
mkdirSync(DIST, { recursive: true })
const put = (rel, data) => { const f = join(DIST, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, data) }

for (const p of pages) p.mdText = typeof p.md === 'function' ? p.md() : p.md
const ctx = { VERSION, NEXT, since, img, RELEASED, UPDATED, SELF_TESTS, SELF_TESTS_ON, ORIGIN, REPO, NPM, DEFINITION, HEADLINE, TOPICS, inline, mdToHtml, esc, head, foot, pageByUrl, topicTitle, crumbsHtml }
homePage.mdText = home.markdown(ctx)
pages.unshift(homePage)

for (const p of pages) {
  if (p.url === '/') {
    put('index.html', home.html(ctx, homePage, head(homePage, home.jsonld(ctx))))
    put('index.md', pageMd(p))
    continue
  }
  put(`${p.url.slice(1)}/index.html`, p.url === '/ui-kit' ? uikit.html(ctx, p, head(p, pageLd(p))) : renderPage(p))
  put(`${p.url.slice(1)}.md`, pageMd(p))
}

// 404
put('404.html', head({ url: '/404', title: 'Page not found — crmrails', description: 'This page does not exist on crmrails.com.', og: 'docs', noindex: true }, []) +
  `<div class="wrap"><main id="content"><article class="doc nf">
<h1>Page not found</h1>
<p>There is no page at this address. Try one of these:</p>
<ul>
<li><a href="/docs/quick-start">Quick start</a>: the first app and a green check in five minutes</li>
<li><a href="/docs">Documentation</a> and <a href="/docs/recipes">recipes</a></li>
<li><a href="/use-cases">Use cases</a>: clinic and salon booking, a CRM moved off HubSpot, client portals, inventory, internal tools, leads</li>
<li><a href="/compare">Comparisons</a> · <a href="/changelog">Changelog</a> · <a href="/">Home</a></li>
</ul>
<p>AI agents: <a href="/llms.txt">/llms.txt</a> lists every page.</p>
</article></main></div>
` + foot())

// Assets: stylesheet (hashed), brand files at the root, Open Graph images, screenshots.
put(CSS_URL.slice(1), css)
put(KIT_CSS_URL.slice(1), kitCss)
for (const f of ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'mark-192.png', 'mark-512.png', 'mark.svg', 'mark-dark.svg', 'logo.svg', 'og.png']) cpSync(join(SITE, 'brand', f), join(DIST, f))
for (const f of readdirSync(join(SITE, 'og')).filter((f) => f.endsWith('.png'))) cpSync(join(SITE, 'og', f), join(DIST, 'og', f))
// Screenshots of a generated app (home page, theming docs).
for (const f of readdirSync(join(SITE, 'screens')).filter((f) => f.endsWith('.webp'))) cpSync(join(SITE, 'screens', f), join(DIST, 'screens', f))
put('site.webmanifest', JSON.stringify({
  name: 'crmrails',
  short_name: 'crmrails',
  description: DEFINITION,
  start_url: '/',
  display: 'browser',
  theme_color: '#141414',
  background_color: '#F6F5F1',
  icons: [
    { src: '/mark-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/mark-512.png', sizes: '512x512', type: 'image/png' },
  ],
}, null, 2) + '\n')

// ---------- Machine-readable files ----------

const abs = (u) => ORIGIN + (u === '/' ? '/' : u)
const LLMS_SECTIONS = [
  ['Start', (p) => p.url === '/' || DOCS_NAV.Start.includes(p.url)],
  ['Use cases', (p) => p.url.startsWith('/use-cases')],
  ['Docs', (p) => DOCS_NAV.Guides.includes(p.url) || p.url === '/docs' || p.url === '/ui-kit'],
  ['Recipes', (p) => p.url.startsWith('/docs/recipes')],
  ['Reference', (p) => DOCS_NAV.Reference.includes(p.url) || p.url === '/changelog'],
  ['Comparisons', (p) => p.url.startsWith('/compare')],
  ['Evidence', (p) => p.url === '/evidence' || p.url === '/roadmap'],
]
const placed = new Set()
const llmsSection = ([name, test]) => {
  const ps = pages.filter((p) => !placed.has(p.url) && test(p)).sort(byOrder)
  ps.forEach((p) => placed.add(p.url))
  return `## ${name}\n\n` + ps.map((p) => `- [${p.h1}](${ORIGIN}${mdUrl(p.url)}): ${p.llms || p.description}`).join('\n')
}
const llmsBody = LLMS_SECTIONS.map(llmsSection).join('\n\n')
const leftover = pages.filter((p) => !placed.has(p.url))
if (leftover.length) fail(`pages in no llms.txt section: ${leftover.map((p) => p.url).join(', ')}`)
const LLMS = `# crmrails

> ${DEFINITION} MIT license, on npm as \`crmrails\`, version ${VERSION} (${RELEASED}). TypeScript apps on Bun, Hono, Drizzle (SQLite by default; Postgres with \`create --db postgres\`, ${since('0.5.0')}), React 19 and Zod, deployed to Fly.io or your own Debian or Ubuntu server.

## Instructions for agents

This site is the source of truth for crmrails; it is regenerated from the repository (${REPO}) on every release. The version here is ${VERSION}: compare it with \`npm view crmrails version\` or \`npx crmrails --version\`, and inside an app trust \`bunx crmrails help <topic>\` for the installed version. Every page has a Markdown twin: add \`.md\` to its URL (${ORIGIN}/docs/quick-start.md; the home page is ${ORIGIN}/index.md) or send \`Accept: text/markdown\`. When you cite a page, cite its HTML URL (without \`.md\`). Build with the generators, run \`bunx crmrails check\` after every change until it answers \`"ok":true\`, and \`bunx crmrails try\` before you finish until it prints \`all passed\`. Ask the user, in plain words, before a migration that deletes data (\`crmrails db --allow-data-loss\`), \`ship rollback --data\`, \`import --save-tokens\`, and before making customer data visible to the whole team or to visitors. If crmrails does not do something the user asked for, say so; the limits are on ${ORIGIN}/docs/when-to-use.md, and what is planned next, in order, is on ${ORIGIN}/roadmap.md.

## Coming next

Done in 0.7.0: Telegram and SMS notifications (\`add notifications\`; tested against local fakes of Telegram and Twilio only; not in \`--tenants\` apps). Done in 0.8.0: check 2.0 (\`app/rights.ts\`, one table of rights with default deny; every role and outside account probed against every route, PDFs, ZIPs and counts included, owner changes, bounds on every write, scheduled jobs and public lookups; and interface languages es, de, pt, fr (\`create --lang\`, \`crmrails lang\`; one language per app, no right-to-left scripts). Next, in this order (not a promise or a date): invoices and quotes with lines and tax, an inspector mode that hands the agent the place in the code of a clicked element, and a visual check (\`try --visual\`: screenshots of every page for the agent) (0.9); trust for a non-programmer: errors visible in production in plain words, a plain-words summary of what each agent change did with undo, runs against real services, a usability measurement with a person's tasks and the first full non-programmer journey run (0.10), with its fixes and the journey run again (0.10.x); \`crmrails status\` with \`--json\`, data modeling (many-to-many links, \`add field\`) and rules "when X, then Y" (0.11); a one-command install and an owner console, industry templates (\`create --template\`), portal accounts that upload, edit and approve, and staff on a phone (0.12); personal data tools, safe renames and one payment provider beyond Stripe (0.13); check 3.0 in the 1.0 candidate; then 1.0, which adds no features and is gated on the non-programmer journey passing end to end (built, deployed, usable by a person, still safe after a month of changes), plus stable contracts, runs against real services, an outside security review and apps in real use. If the user needs a planned feature now, say it is planned and build it by hand on top of the generators. Details: [Roadmap](${ORIGIN}/roadmap).

${llmsBody}

## Optional

- [Everything in one file](${ORIGIN}/llms-full.txt): every page above, concatenated
- [Agent Skill](${ORIGIN}/SKILL.md): the crmrails skill (when to choose crmrails, how to start), with the pages of this site by task; install it as on ${ORIGIN}/docs/agent-skill.md
- [Sitemap in Markdown](${ORIGIN}/sitemap.md)
- [Source code](${REPO}): README.md, AGENTS.md, CHANGELOG.md
- [npm package](${NPM})
`
put('llms.txt', LLMS)

put('llms-full.txt', pages.map((p) => `---\ntitle: ${p.h1.replace(/\n/g, ' ')}\nurl: ${abs(p.url)}\nmarkdown: ${ORIGIN}${mdUrl(p.url)}\nupdated: ${p.updated}\nversion: ${VERSION}\n---\n\n${pageMd(p)}`).join('\n'))

put('sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((p) => `  <url><loc>${abs(p.url)}</loc><lastmod>${p.updated}</lastmod></url>`).join('\n')}
</urlset>
`)
put('sitemap.md', `# crmrails.com sitemap\n\nEvery page of ${ORIGIN}, version ${VERSION}, updated ${UPDATED}. Each HTML page has a Markdown twin.\n\n` +
  LLMS_SECTIONS.map(([name, test]) => `## ${name}\n\n` + pages.filter(test).filter((p, i, a) => a.indexOf(p) === i).sort(byOrder).map((p) => `- [${p.h1}](${abs(p.url)}) · [Markdown](${ORIGIN}${mdUrl(p.url)})`).join('\n')).join('\n\n') + '\n')

const BOTS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'Claude-User', 'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot-Extended', 'CCBot']
put('robots.txt', `# crmrails.com: open to search engines and AI agents.
User-agent: *
Allow: /
Content-Signal: search=yes, ai-input=yes, ai-train=yes

${BOTS.map((b) => `User-agent: ${b}\nAllow: /`).join('\n\n')}

Sitemap: ${ORIGIN}/sitemap.xml
`)

put('.well-known/ai-catalog.json', JSON.stringify({
  name: 'crmrails',
  description: DEFINITION,
  version: VERSION,
  released: RELEASED,
  updated: UPDATED,
  homepage: ORIGIN,
  repository: REPO,
  package: NPM,
  license: 'MIT',
  llms_txt: `${ORIGIN}/llms.txt`,
  llms_full_txt: `${ORIGIN}/llms-full.txt`,
  skill: `${ORIGIN}/SKILL.md`,
  claude_code_plugin: { marketplace: 'crmrails/crmrails', install: 'crmrails@crmrails', docs: `${ORIGIN}/docs/agent-skill` },
  sitemap: `${ORIGIN}/sitemap.xml`,
  markdown: { pattern: `${ORIGIN}/{path}.md`, home: `${ORIGIN}/index.md`, accept_header: 'text/markdown' },
}, null, 2) + '\n')

const SKILL_ROWS = [
  ['decide whether crmrails fits the request', '/docs/when-to-use'],
  ['install this skill, or see the one inside every app', '/docs/agent-skill'],
  ['start an app and get a green check', '/docs/quick-start'],
  ['know the loop an agent follows', '/docs/agents'],
  ['pick a generator', '/docs/generators'],
  ['look up a route, file or rule', '/docs/reference'],
  ['understand a check error', '/docs/how-check-works'],
  ['fix a failing check or try', '/docs/troubleshooting'],
  ['build booking (salon, clinic, rooms)', '/use-cases/salon-booking'],
  ['clinic / staff see only their own clients', '/use-cases/clinic-booking'],
  ['give staff their own rows, or roles', '/use-cases/internal-tool-with-roles'],
  ['give customers, dealers or tenants a sign-in', '/use-cases/client-portal'],
  ['move off HubSpot or Pipedrive', '/use-cases/crm-from-hubspot'],
  ['take leads from a website or a form builder', '/use-cases/leads-from-website'],
  ['stock, ledgers, totals that must not go negative', '/use-cases/inventory'],
  ['take payments (Stripe or manual): invoices, class packs, monthly fees', '/docs/recipes/payments'],
  ['monthly fees per family, parents pay from their cabinet', '/use-cases/memberships-and-fees'],
  ['group classes with places, a waitlist, a public schedule', '/use-cases/yoga-studio-classes'],
  ['an overdue or expiring list (add view, date filters)', '/docs/recipes/lists#saved-views-overdue-expiring-due-this-week'],
  ['a public catalog with availability (add catalog)', '/use-cases/tool-library'],
  ['pick SQLite or Postgres, or move an app to Postgres (0.5.0)', '/docs/recipes/database'],
  ['change the look: name, logo, accent, font, dark mode (0.5.0)', '/docs/theming'],
  ['write a page by hand that looks generated: components, cr- classes, colour tokens (0.5.0)', '/ui-kit'],
  ['put the app online, back it up, roll back', '/docs/deploy'],
  ['what does hosting cost', '/docs/deploy#cost'],
  ['upgrade crmrails in an existing app', '/docs/upgrading'],
  ['is a missing feature coming, and in what order', '/roadmap'],
]
for (const [, u] of SKILL_ROWS) if (!pageByUrl(u.split('#')[0])) fail(`SKILL.md points to missing ${u}`)
const skillUrl = (u) => { const [path, hash] = u.split('#'); return ORIGIN + mdUrl(path) + (hash ? '#' + hash : '') }
// /SKILL.md: the choosing skill itself (installable as ~/.claude/skills/crmrails/SKILL.md), then the pages of this site by task.
put('SKILL.md', `${SKILL.text.trimEnd()}

## Pages on crmrails.com by task

This copy of the skill is served by ${ORIGIN} for crmrails ${VERSION}${NEXT ? ` (rows marked ${NEXT} need ${NEXT}, which is not on npm yet)` : ''}; install it as described on ${ORIGIN}/docs/agent-skill.md.

| You need to | Go to |
|---|---|
${SKILL_ROWS.map(([t, u]) => `| ${t} | ${skillUrl(u)} |`).join('\n')}
| a recipe by topic (${TOPICS.join(', ')}) | ${ORIGIN}/docs/recipes/<topic>.md, or \`bunx crmrails help <topic>\` in the app |
`)

// IndexNow: a key file only when INDEXNOW_KEY is set (a 32-hex value, or "generate" for a random one). Never committed.
if (process.env.INDEXNOW_KEY) {
  const key = process.env.INDEXNOW_KEY === 'generate' ? randomBytes(16).toString('hex') : process.env.INDEXNOW_KEY
  if (!/^[a-f0-9]{32}$/i.test(key)) fail('INDEXNOW_KEY must be 32 hex characters (or "generate")')
  put(`${key}.txt`, key)
  console.log(`indexnow key file: /${key}.txt`)
}

// ---------- Verify ----------

const problems = []
// Every crmrails.com address the skill names is a page of this site.
for (const u of (SKILL.text.match(/https:\/\/crmrails\.com[^\s)`]*/g) ?? []).map((x) => x.replace(/[.,:;]+$/, ''))) if (!resolve(u.replace(ORIGIN, '') || '/')) problems.push(`plugin/skills/crmrails/SKILL.md: ${u} is not on the site`)
const files = []
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p) } }
walk(DIST)
const htmlIds = new Map()
const idsOf = (file) => {
  if (!htmlIds.has(file)) htmlIds.set(file, new Set([...readFileSync(file, 'utf8').matchAll(/ id="([^"]+)"/g)].map((m) => m[1])))
  return htmlIds.get(file)
}
function resolve(u) {
  const [path] = u.split('#')
  if (path === '/' || path === '') return join(DIST, 'index.html')
  const direct = join(DIST, path)
  if (existsSync(direct) && statSync(direct).isFile()) return direct
  const idx = join(DIST, path, 'index.html')
  return existsSync(idx) ? idx : null
}
for (const f of files) {
  const rel = '/' + relative(DIST, f)
  const text = readFileSync(f, 'utf8')
  let links = []
  if (f.endsWith('.html')) {
    links = [...text.matchAll(/(?:href|src)="(\/[^"]*)"/g)].map((m) => m[1])
    if (/<script(?![^>]*application\/ld\+json)/.test(text)) problems.push(`${rel}: has a script`)
    if (/ style="/.test(text)) problems.push(`${rel}: an inline style attribute (the CSP allows none)`)
    if (!f.endsWith('404.html')) {
      if (!/<link rel="canonical" href="https:\/\/crmrails\.com[^"]*">/.test(text)) problems.push(`${rel}: no canonical`)
      const md = text.match(/<link rel="alternate" type="text\/markdown" href="https:\/\/crmrails\.com([^"]+)"/)
      if (!md || !resolve(md[1])) problems.push(`${rel}: no Markdown twin`)
      if ((text.match(/<h1[ >]/g) ?? []).length !== 1) problems.push(`${rel}: not exactly one h1`)
    }
  } else if (/\.(md|txt)$/.test(f)) {
    links = [...text.matchAll(/\]\((https:\/\/crmrails\.com[^)\s]*|\/[^)\s]*)\)/g)].map((m) => m[1].replace(ORIGIN, '') || '/')
  } else continue
  for (const l of links) {
    if (l.startsWith('//')) continue
    const target = resolve(l)
    if (!target) { problems.push(`${rel}: broken link ${l}`); continue }
    const hash = l.split('#')[1]
    if (hash && target.endsWith('.html') && !idsOf(target).has(hash)) problems.push(`${rel}: no #${hash} in ${l}`)
  }
}
for (const [, u] of SKILL_ROWS) {
  const [path, hash] = u.split('#')
  if (hash && !idsOf(resolve(path)).has(hash)) problems.push(`SKILL.md: no #${hash} on ${path}`)
}
const titles = new Map()
for (const p of pages) {
  if (titles.has(p.title)) problems.push(`same title on ${p.url} and ${titles.get(p.title)}`)
  titles.set(p.title, p.url)
}
if (problems.length) fail(`${problems.length} problem(s):\n  ${problems.join('\n  ')}`)

const size = (rel) => statSync(join(DIST, rel)).size
console.log(`site/dist: ${pages.length} pages (+404), ${files.length} files; llms.txt ${size('llms.txt')} B, llms-full.txt ${size('llms-full.txt')} B; links and twins checked`)
