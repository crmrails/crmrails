// /ui-kit: every component of the default theme, rendered with the CSS a crmrails app ships (src/lib/theme.mjs
// frameworkCss(): tokens.json + components.css), scoped to the preview boxes. The site allows no scripts and no inline
// styles, so the controls (mode, accent, neutral, radius, density) are radio buttons read by :has() selectors.
// Accent presets are derived at build time by accentFamily(), the function `crmrails theme --accent` uses.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TOKENS, DEFAULT_ACCENT, KNOBS, accentFamily, colours, contrast, frameworkCss } from '../src/lib/theme.mjs'

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const PRESETS = [
  ['cobalt', 'Cobalt (default)', DEFAULT_ACCENT],
  ['rose', 'Rose', '#e11d48'],
  ['teal', 'Teal', '#0f766e'],
  ['violet', 'Violet', '#7c3aed'],
  ['amber', 'Amber', '#d97706'],
]
const SYSTEM_SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'

// ---------- CSS: the shipped stylesheet, scoped ----------

function fail(msg) {
  console.error(`site/ui-kit.mjs: ${msg}`)
  process.exit(1)
}

/** Rules of a stylesheet, with each style rule's selector list passed through `map` (null drops a selector). */
function scope(css, map) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, '')
  let i = 0
  const block = () => {
    let out = ''
    while (i < src.length) {
      const open = src.indexOf('{', i)
      const close = src.indexOf('}', i)
      if (close !== -1 && (open === -1 || close < open)) { i = close + 1; return out }
      if (open === -1) break
      const prelude = src.slice(i, open).trim()
      i = open + 1
      if (/^@(media|supports)/.test(prelude)) { out += `${prelude} {\n${block()}}\n`; continue }
      if (/^@keyframes/.test(prelude)) {
        let depth = 1
        const start = i
        while (depth && i < src.length) { if (src[i] === '{') depth++; else if (src[i] === '}') depth--; i++ }
        out += `${prelude} {${src.slice(start, i - 1)}}\n`
        continue
      }
      const end = src.indexOf('}', i)
      const body = src.slice(i, end).trim()
      i = end + 1
      const sels = prelude.split(/,(?![^(]*\))/).map((s) => map(s.trim())).filter(Boolean)
      if (sels.length) out += `${[...new Set(sels)].join(', ')} { ${body.replace(/\s*\n\s*/g, ' ')} }\n`
    }
    return out
  }
  return block()
}

// Token blocks: :root → the preview box; data-theme / data-neutral / data-radius / data-density on <html> → the radio
// button of that knob, checked inside .uk.
function tokenSelector(sel) {
  const has = []
  let rest = sel
  if (rest.includes(':root:not([data-theme="light"]):not([data-theme="dark"])')) {
    has.push('#uk-m-auto')
    rest = rest.replace(':root:not([data-theme="light"]):not([data-theme="dark"])', '')
  } else if (rest.startsWith('[data-theme="dark"]')) {
    has.push('#uk-m-dark')
    rest = rest.replace('[data-theme="dark"]', '')
  }
  rest = rest.replace(/^:root/, '').replace(/\[data-(neutral|radius|density)="(\w+)"\]/g, (_, k, v) => { has.push(`#uk-${k[0]}-${v}`); return '' })
  if (rest) fail(`token selector "${sel}" is not one the kit knows; teach tokenSelector() about it`)
  return has.length ? `.uk${has.map((h) => `:has(${h}:checked)`).join('')} .ukp` : '.ukp'
}

// Component rules: every selector under .ukp; html/body/:root are the preview box itself.
function componentSelector(sel) {
  if (sel === 'html[data-theme="dark"]') return null
  if (/^(html|body|:root)$/.test(sel)) return '.ukp'
  return `.ukp ${sel}`
}

/** The accent family per preset, per neutral tone and mode, as `crmrails theme --accent` would write it. */
export function presetFamilies() {
  return PRESETS.map(([id, name, hex]) => ({ id, name, hex, byNeutral: Object.fromEntries(KNOBS.neutral.map((n) => [n, accentFamily({ accent: hex, neutral: n })])) }))
}

const decls = (o) => Object.entries(o).map(([k, v]) => `--${k}: ${v};`).join(' ')
const withRing = (fam) => (Object.keys(fam).length ? { ...fam, 'focus-ring': fam.accent } : fam)

export function css(extraCss) {
  const fw = frameworkCss()
  const comp = readFileSync(new URL('../src/theme/components.css', import.meta.url), 'utf8').trimEnd()
  const at = fw.indexOf(comp)
  if (at < 0) fail('frameworkCss() no longer ends with components.css; split tokens and components another way')
  const out = [
    `/* crmrails.css of crmrails apps (tokens.json + components.css via frameworkCss()), scoped to .ukp preview boxes by site/ui-kit.mjs.`,
    `   Knobs: radio buttons inside .uk stand for the attributes on <html>. Generated at build time; do not edit. */`,
    scope(fw.slice(0, at), tokenSelector),
    `/* accent presets: accentFamily() per tone, as crmrails theme --accent writes app/ui/theme.css */`,
  ]
  for (const p of presetFamilies()) {
    if (p.hex === DEFAULT_ACCENT) continue
    // Light values do not depend on the tone (surface is white in all three); dark ones do.
    out.push(`.uk:has(#uk-a-${p.id}:checked) .ukp { ${decls(withRing(p.byNeutral.cool.light))} }`)
    for (const n of KNOBS.neutral) {
      const d = decls(withRing(p.byNeutral[n].dark))
      out.push(`.uk:has(#uk-m-dark:checked):has(#uk-a-${p.id}:checked):has(#uk-n-${n}:checked) .ukp { ${d} }`)
      out.push(`@media (prefers-color-scheme: dark) { .uk:has(#uk-m-auto:checked):has(#uk-a-${p.id}:checked):has(#uk-n-${n}:checked) .ukp { ${d} } }`)
    }
  }
  out.push(`/* the site loads no web fonts: the system stack stands in for Geist */`, `.ukp { --font-sans: ${SYSTEM_SANS}; }`)
  out.push(`/* components.css */`, scope(comp, componentSelector))
  // The command line under the controls follows the choices.
  const cmd = [['a', PRESETS.map(([id, , hex]) => [id, `"${hex}"`])], ['n', KNOBS.neutral.map((v) => [v, v])], ['r', KNOBS.radius.map((v) => [v, v])], ['d', KNOBS.density.map((v) => [v, v])], ['m', KNOBS.mode.map((v) => [v, v])]]
  out.push('/* the command for the chosen knobs */')
  for (const [k, opts] of cmd) for (const [id, text] of opts) out.push(`.uk:has(#uk-${k}-${id}:checked) .uk-v-${k}::after { content: '${text}'; }`)
  for (const p of PRESETS) out.push(`.uk:has(#uk-a-${p[0]}:checked) .uk-note-${p[0]} { display: block; }`, `.uk-dot-${p[0]} { background: ${p[2]}; }`)
  // Swatch fills, one class per colour token.
  for (const t of TOKENS.color.tokens) out.push(`.uk-c-${t.name} { background: var(--${t.name}); }`)
  out.push(extraCss)
  return out.join('\n') + '\n'
}

// ---------- icons: the Lucide drawings of app/ui/icons.tsx, as one inline sprite ----------

const ICONS = (() => {
  const src = readFileSync(new URL('../template/base/app/ui/icons.tsx', import.meta.url), 'utf8')
  const m = /const ICONS = \{([\s\S]*?)\n\} satisfies/.exec(src)
  if (!m) fail('template/base/app/ui/icons.tsx: no ICONS object')
  return Function(`return {${m[1]}}`)()
})()
const used = new Set()
function ico(name, size = 16) {
  if (!ICONS[name]) fail(`icon ${name} is not in app/ui/icons.tsx`)
  used.add(name)
  return `<svg class="cr-ico" width="${size}" height="${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`
}
function sprite() {
  const el = ([tag, attrs]) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}/>`
  return `<svg class="uk-sprite" aria-hidden="true" focusable="false">${[...used].sort().map((n) => `<symbol id="i-${n}" viewBox="0 0 24 24">${ICONS[n].map(el).join('')}</symbol>`).join('')}</svg>`
}

// ---------- contrast ----------

const PAIRS = [
  ['text', 'surface', 4.5],
  ['text-muted', 'surface', 4.5],
  ['text-subtle', 'surface', 4.5],
  ['on-accent', 'accent', 4.5],
  ['accent-text', 'surface', 4.5],
  ['accent-text', 'accent-soft', 4.5],
  ['border-control', 'surface', 3],
  ['success', 'success-soft', 4.5],
  ['warning', 'warning-soft', 4.5],
  ['danger', 'danger-soft', 4.5],
  ['info', 'info-soft', 4.5],
  ['on-danger', 'danger-solid', 4.5],
]
const r2 = (x) => (Math.round(x * 100) / 100).toFixed(2)
export function contrastRows() {
  const L = colours('light')
  const D = colours('dark')
  return PAIRS.map(([fg, bg, min]) => ({ fg, bg, min, light: r2(contrast(L[fg], L[bg])), dark: r2(contrast(D[fg], D[bg])) }))
}
function presetNote(p) {
  const L = p.byNeutral.cool.light
  const D = p.byNeutral.cool.dark
  if (p.hex === DEFAULT_ACCENT) return `${p.name} ${p.hex}: the shipped, hand-tuned tokens; white on the accent ${r2(contrast('#ffffff', colours('light').accent))}:1.`
  return `${p.name} ${p.hex} → light: accent ${L.accent} (white on it ${r2(contrast(L['on-accent'], L.accent))}:1), links ${L['accent-text']} (${r2(contrast(L['accent-text'], '#ffffff'))}:1 on surface); dark: accent ${D.accent} (dark text on it ${r2(contrast(D['on-accent'], D.accent))}:1), links ${D['accent-text']}.`
}

// ---------- the sections ----------

const SW_GROUPS = [
  ['Grounds', ['bg', 'surface', 'surface-sunken', 'surface-hover', 'surface-raised']],
  ['Edges', ['line', 'line-strong', 'border-control']],
  ['Text', ['text', 'text-muted', 'text-subtle']],
  ['Accent (the one colour the owner picks)', ['accent', 'accent-hover', 'accent-soft', 'accent-text', 'on-accent']],
  ['Status (separate from the accent)', ['success', 'success-soft', 'warning', 'warning-soft', 'danger', 'danger-soft', 'danger-solid', 'info', 'info-soft']],
  ['Workflow stages (badge grounds)', ['stage-gray-bg', 'stage-blue-bg', 'stage-violet-bg', 'stage-amber-bg', 'stage-teal-bg', 'stage-green-bg', 'stage-red-bg']],
  ['Charts', ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'chart-6']],
]
const tokenUse = Object.fromEntries(TOKENS.color.tokens.map((t) => [t.name, t.usage]))
const short = (u = '') => u.split(/(?<=\.)\s/)[0].replace(/\.$/, '')

function sections() {
  const ct = contrastRows()
  return [
    {
      id: 'colours',
      title: 'Colours and tokens',
      intro: 'Every colour is a CSS variable with a light and a dark value. Pages and your own CSS in app/ui/styles.css use the variables, never raw hex, so dark mode and `crmrails theme` keep working.',
      demo:
        SW_GROUPS.map(([g, names]) => `<h3 class="cr-overline">${esc(g)}</h3><div class="uk-sws">${names.map((n) => `<div class="uk-sw"><span class="uk-chip uk-c-${n}"></span><code>${n}</code><small class="cr-caption">${esc(short(tokenUse[n]))}</small></div>`).join('')}</div>`).join('') +
        `<h3 class="cr-overline">Contrast, WCAG 2.1 (default cobalt accent, cool tone)</h3>
<div class="cr-table-wrap"><table class="cr-table"><thead><tr><th scope="col">Pair</th><th scope="col" class="cr-cell-num">Light</th><th scope="col" class="cr-cell-num">Dark</th><th scope="col" class="cr-cell-num">Needs</th></tr></thead><tbody>
${ct.map((r) => `<tr><td><code>${r.fg}</code> on <code>${r.bg}</code></td><td class="cr-cell-num">${r.light}</td><td class="cr-cell-num">${r.dark}</td><td class="cr-cell-num">${r.min}</td></tr>`).join('\n')}
</tbody></table></div>`,
      after: true,
      code: `/* app/ui/styles.css, below its two @import lines */
.invoice-total { color: var(--text); background: var(--surface-sunken); border: 1px solid var(--line); border-radius: var(--radius-md); padding: var(--space-4); }
.invoice-total strong { color: var(--accent-text); }`,
      lang: 'css',
      classes: ['var(--bg)', 'var(--surface)', 'var(--text)', 'var(--text-muted)', 'var(--line)', 'var(--accent)', 'var(--accent-text)', 'var(--on-accent)', 'var(--success)', 'var(--danger)', 'var(--space-4)', 'var(--radius-md)'],
    },
    {
      id: 'typography',
      title: 'Typography',
      intro: 'One sans family (Geist in apps; this page uses the system font) and a mono for codes. 14px body, 13px tables, weights 400 to 600. Money and counts use tabular figures, not mono.',
      demo: `<div class="cr-stack">
<p class="cr-display">Book a session</p>
<p class="cr-h1">Northwind Logistics</p>
<p class="cr-h2">Upcoming bookings</p>
<p class="cr-h3">Contact details</p>
<p>Invoice sent to James Carter. <a class="cr-link" href="#typography">View invoice</a></p>
<p class="cr-muted">Updated 2 hours ago by Dana Whitfield</p>
<p class="cr-row"><span class="cr-caption">Caption: badges, axes, timestamps</span><span class="cr-overline">Workspace</span></p>
<p class="cr-row"><span class="cr-mono">INV-2026-0042</span><span class="cr-num">$12,480.00</span></p>
</div>`,
      code: `<h1 className="cr-display">Book a session</h1>   {/* public pages only */}
<h1 className="cr-h1">Northwind Logistics</h1>      {/* page title; PageHeader writes it */}
<h2 className="cr-h2">Upcoming bookings</h2>         {/* card and dialog titles */}
<h3 className="cr-h3">Contact details</h3>
<p className="cr-muted">Updated 2 hours ago</p>
<span className="cr-caption">Paid</span>  <span className="cr-overline">Workspace</span>
<span className="cr-mono">INV-2026-0042</span>  <span className="cr-num">{money(1248000)}</span>
<a className="cr-link" href={link('/invoices/:id', { id })}>View invoice</a>`,
      classes: ['cr-display', 'cr-h1', 'cr-h2', 'cr-h3', 'cr-muted', 'cr-subtle', 'cr-caption', 'cr-overline', 'cr-mono', 'cr-num', 'cr-link'],
    },
    {
      id: 'buttons',
      title: 'Buttons',
      intro: 'Primary for the one main action of a screen, secondary for the rest, ghost for quiet actions, danger for destructive ones. Labels are a verb and an object. An icon-only button needs aria-label.',
      demo: `<div class="cr-stack">
<div class="cr-row"><button type="button" class="cr-btn cr-btn--primary">${ico('plus')}New contact</button><button type="button" class="cr-btn">${ico('download')}Export</button><button type="button" class="cr-btn cr-btn--ghost">Cancel</button><button type="button" class="cr-btn cr-btn--danger">${ico('trash-2')}Delete</button></div>
<div class="cr-row"><button type="button" class="cr-btn cr-btn--primary" disabled>Save changes</button><button type="button" class="cr-btn" disabled>Export</button><button type="button" class="cr-btn cr-btn--primary" aria-busy="true" disabled><span class="cr-spinner" aria-hidden="true"></span>Saving</button></div>
<div class="cr-row"><button type="button" class="cr-btn cr-btn--sm">${ico('pencil')}Edit</button><button type="button" class="cr-btn cr-btn--primary cr-btn--lg">Book 10:30</button><button type="button" class="cr-btn cr-btn--ghost cr-btn--icon" aria-label="More actions">${ico('ellipsis')}</button><button type="button" class="cr-btn cr-btn--icon" aria-label="Previous month">${ico('chevron-left')}</button></div>
</div>`,
      code: `import { Button, Icon } from '../kit'

<Button icon="plus">New contact</Button>                {/* variant="primary" is the default */}
<Button variant="secondary" icon="download">Export</Button>
<Button variant="ghost">Cancel</Button>
<Button variant="danger" icon="trash-2">Delete</Button>
<Button disabled>Save changes</Button>
<Button busy={save.busy}>Save changes</Button>          {/* spinner, disabled while busy */}
<Button variant="secondary" size="sm" icon="pencil">Edit</Button>
<Button size="lg">Book 10:30</Button>
<button type="button" className="cr-btn cr-btn--ghost cr-btn--icon" aria-label="More actions"><Icon name="ellipsis" /></button>`,
      classes: ['cr-btn', 'cr-btn--primary', 'cr-btn--ghost', 'cr-btn--danger', 'cr-btn--sm', 'cr-btn--lg', 'cr-btn--icon', 'cr-btn--block', 'cr-spinner'],
    },
    {
      id: 'inputs',
      title: 'Inputs and choices',
      intro: 'Field puts the label above its input, with one sentence of help under it, or the error in its place. Inputs are 34px (30px compact), with a 3:1 edge and a visible focus ring.',
      demo: `<div class="cr-form-grid">
<label class="cr-field"><span class="cr-label">Full name<span class="cr-req">*</span></span><input class="cr-input" value="James Carter" required></label>
<label class="cr-field"><span class="cr-label">E-mail</span><input class="cr-input" type="email" placeholder="name@company.com"><span class="cr-help">We send booking confirmations here.</span></label>
<label class="cr-field"><span class="cr-label">Status</span><select class="cr-select"><option>New</option><option selected>Qualified</option><option>Won</option><option>Lost</option></select></label>
<label class="cr-field"><span class="cr-label">Follow-up date</span><input class="cr-input" type="date" value="2026-12-14"></label>
<label class="cr-field"><span class="cr-label">Phone</span><input class="cr-input" type="tel" value="+1 555 01" aria-invalid="true"><span class="cr-error">${ico('circle-alert')}Enter a phone number like +1 555 010 2030.</span></label>
<label class="cr-field"><span class="cr-label">Company</span><input class="cr-input" value="Northwind Logistics" disabled></label>
</div>
<div class="cr-stack uk-mt">
<label class="cr-field"><span class="cr-label">Notes</span><textarea class="cr-textarea">Prefers calls after 2 pm. Renewal due in March.</textarea></label>
<div class="cr-row uk-gap4"><label class="cr-choice"><input type="checkbox" class="cr-check" checked>Send a reminder</label><label class="cr-choice"><input type="checkbox" class="cr-check">Mark as VIP</label><label class="cr-choice"><input type="radio" class="cr-radio" name="uk-demo-pay" checked>Card</label><label class="cr-choice"><input type="radio" class="cr-radio" name="uk-demo-pay">Invoice</label><label class="cr-choice"><input type="checkbox" class="cr-switch" checked>E-mail updates</label></div>
<div class="cr-affix uk-w260">${ico('search')}<input type="search" class="cr-input cr-input--sm" placeholder="Search contacts" aria-label="Search contacts"></div>
</div>`,
      code: `import { Field, Input, Select, Textarea, SearchInput } from '../kit'

<Field label="Full name" required><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>
<Field label="E-mail" help="We send booking confirmations here."><Input type="email" placeholder="name@company.com" /></Field>
<Field label="Status"><Select value={status} onChange={(e) => setStatus(e.target.value)} options={STATUS.map((s) => ({ value: s, label: t(s) }))} /></Field>
<Field label="Follow-up date"><Input type="date" /></Field>
<Field label="Phone" error={errors.phone}><Input type="tel" aria-invalid={!!errors.phone} /></Field>
<Field label="Notes"><Textarea /></Field>
<label className="cr-choice"><input type="checkbox" className="cr-check" />Send a reminder</label>
<label className="cr-choice"><input type="radio" className="cr-radio" name="pay" />Card</label>
<label className="cr-choice"><input type="checkbox" className="cr-switch" />E-mail updates</label>
<SearchInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search contacts" />`,
      classes: ['cr-field', 'cr-label', 'cr-req', 'cr-help', 'cr-error', 'cr-input', 'cr-input--sm', 'cr-select', 'cr-textarea', 'cr-choice', 'cr-check', 'cr-radio', 'cr-switch', 'cr-affix'],
    },
    {
      id: 'forms',
      title: 'Form layout',
      intro: 'A new-record form is a Card with fields in columns (cr-form-grid, 200px and up); an edit page uses one column (cr-form, 560px). Errors from the server go under the fields with ErrorText.',
      demo: `<section class="cr-card"><header class="cr-card__head"><h2 class="cr-h2">New contact</h2></header><div class="cr-card__body"><div class="cr-form-grid">
<label class="cr-field"><span class="cr-label">Full name<span class="cr-req">*</span></span><input class="cr-input" value="James Carter"></label>
<label class="cr-field"><span class="cr-label">Company</span><select class="cr-select"><option>Northwind Logistics</option><option>Contoso Freight</option></select></label>
<label class="cr-field"><span class="cr-label">Deal value (USD)</span><input class="cr-input" inputmode="decimal" value="12,400.00"></label>
<button type="button" class="cr-btn cr-btn--primary">${ico('plus')}Add</button>
</div></div></section>`,
      code: `<Card title={t('New contact')}>
  <form onSubmit={submit} className="cr-form-grid">
    <Field label={t('Full name')} required><Input name="name" /></Field>
    <Field label={t('Company')}><Select name="companyId" options={companies} /></Field>
    <Field label={t('Deal value (USD)')}><Input name="value" inputMode="decimal" /></Field>
    <ErrorText error={add.error} />
    <Button icon="plus" busy={add.busy}>{t('Add')}</Button>
  </form>
</Card>`,
      classes: ['cr-card', 'cr-card__head', 'cr-card__body', 'cr-card__foot', 'cr-form-grid', 'cr-form', 'cr-actions'],
    },
    {
      id: 'badges',
      title: 'Badges and status pills',
      intro: 'A status is always a word; the colour only helps. For a status field, stageTone() picks the colour from the value and its place in the list: the first gray, done/won/paid green, lost/cancelled red, the rest blue, violet, amber, teal.',
      demo: `<div class="cr-stack">
<div class="cr-row"><span class="cr-badge">New</span><span class="cr-badge cr-badge--blue">Qualified</span><span class="cr-badge cr-badge--violet">Proposal</span><span class="cr-badge cr-badge--amber">Negotiation</span><span class="cr-badge cr-badge--teal">Contract sent</span><span class="cr-badge cr-badge--green">Won</span><span class="cr-badge cr-badge--red">Lost</span></div>
<div class="cr-row"><span class="cr-badge cr-badge--good">Paid</span><span class="cr-badge cr-badge--warn">Due in 3 days</span><span class="cr-badge cr-badge--bad">Overdue</span><span class="cr-badge cr-badge--info">Draft</span><span class="cr-badge cr-badge--accent">Yours</span><span class="cr-badge cr-badge--plain cr-badge--square">USD</span><span class="cr-count">128</span></div>
</div>`,
      code: `import { Badge, stageTone } from '../kit'

const DEAL_STAGE = ['New', 'Qualified', 'Proposal', 'Negotiation', 'Won', 'Lost'] as const
<Badge tone={stageTone(deal.stage, DEAL_STAGE)}>{t(deal.stage)}</Badge>
<Badge tone="good">Paid</Badge>  <Badge tone="warn">Due in 3 days</Badge>  <Badge tone="bad">Overdue</Badge>
<Badge tone="info">Draft</Badge>  <Badge tone="accent">Yours</Badge>
<span className="cr-count">{total}</span>`,
      classes: ['cr-badge', 'cr-badge--good', 'cr-badge--warn', 'cr-badge--bad', 'cr-badge--info', 'cr-badge--accent', 'cr-badge--gray|blue|violet|amber|teal|green|red', 'cr-badge--plain', 'cr-badge--square', 'cr-count'],
    },
    {
      id: 'table',
      title: 'List page: header, toolbar, table, pager',
      intro: 'What a generated list page writes: PageHeader with the count and actions, a cr-toolbar of filters, saved views, the Table (title column, numeric money right-aligned), the bulk bar when rows are selected, and the Pager.',
      demo: `<div class="cr-stack">
<header class="cr-pagehead"><div><div class="cr-pagehead__title"><h2 class="cr-h1">Contacts</h2><span class="cr-count">128</span></div></div><div class="cr-pagehead__actions"><button type="button" class="cr-btn">${ico('download')}Excel</button><button type="button" class="cr-btn cr-btn--primary">${ico('plus')}New contact</button></div></header>
<div class="cr-toolbar"><div class="cr-affix">${ico('search')}<input type="search" class="cr-input cr-input--sm" placeholder="Search" aria-label="Search contacts"></div><label class="cr-field"><span class="cr-label">Status</span><select class="cr-select"><option>All</option><option>New</option><option>Lead</option><option>Active</option><option>Lost</option></select></label><label class="cr-field"><span class="cr-label">Follow-up</span><select class="cr-select"><option>All</option><option>Before today</option><option>Next 7 days</option></select></label></div>
<div class="cr-views" role="group" aria-label="Saved views"><button type="button" aria-pressed="true">All</button><button type="button" aria-pressed="false">Mine</button><button type="button" aria-pressed="false">This week</button></div>
<div class="cr-table-wrap"><table class="cr-table"><thead><tr><th scope="col" class="cr-cell-check"><input type="checkbox" class="cr-check" aria-label="Select all"></th><th scope="col">Name</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col">E-mail</th><th scope="col" class="cr-cell-num">Open deals</th></tr></thead><tbody>
<tr aria-selected="true"><td class="cr-cell-check"><input type="checkbox" class="cr-check" checked aria-label="Select James Carter"></td><td class="cr-cell-title"><a href="#table">James Carter</a></td><td><a href="#table">Northwind Logistics</a></td><td><span class="cr-badge cr-badge--green">Active</span></td><td>james.carter@northwind.example</td><td class="cr-cell-num">$12,400.00</td></tr>
<tr aria-selected="true"><td class="cr-cell-check"><input type="checkbox" class="cr-check" checked aria-label="Select Maria Lopez"></td><td class="cr-cell-title"><a href="#table">Maria Lopez</a></td><td><a href="#table">Contoso Freight</a></td><td><span class="cr-badge cr-badge--blue">Lead</span></td><td>maria.lopez@contoso.example</td><td class="cr-cell-num">$3,250.00</td></tr>
<tr><td class="cr-cell-check"><input type="checkbox" class="cr-check" aria-label="Select Ethan Brooks"></td><td class="cr-cell-title"><a href="#table">Ethan Brooks</a></td><td><a href="#table">Fabrikam Supply</a></td><td><span class="cr-badge">New</span></td><td><span class="cr-empty-val">—</span></td><td class="cr-cell-num">$0.00</td></tr>
<tr><td class="cr-cell-check"><input type="checkbox" class="cr-check" aria-label="Select Priya Shah"></td><td class="cr-cell-title"><a href="#table">Priya Shah</a></td><td><a href="#table">Northwind Logistics</a></td><td><span class="cr-badge cr-badge--red">Lost</span></td><td>priya.shah@northwind.example</td><td class="cr-cell-num">$880.50</td></tr>
</tbody></table></div>
<div class="cr-bulk" role="toolbar" aria-label="2 selected"><span>2 selected</span><span class="cr-bulk__sep"></span><button type="button" class="cr-btn cr-btn--sm">Set status</button><button type="button" class="cr-btn cr-btn--sm">${ico('trash-2')}Delete</button></div>
<nav class="cr-pager" aria-label="Pages"><span>1–25 of 128</span><div class="cr-pager__pages"><button type="button" disabled aria-label="Previous">${ico('chevron-left')}</button><button type="button" aria-current="page">1</button><button type="button">2</button><span aria-hidden="true">…</span><button type="button">6</button><button type="button" aria-label="Next">${ico('chevron-right')}</button></div></nav>
</div>`,
      code: `<PageHeader title={t('Contacts')} count={rows.data?.total} actions={<>
  <a className="cr-btn" href={exportLink('/api/contacts/export', filterQuery, 'xlsx')}><Icon name="download" />{t('Excel')}</a>
  <Button icon="plus">{t('New contact')}</Button>
</>} />
<div className="cr-toolbar">
  <SearchInput value={q} onChange={(e) => setQ(e.target.value)} />
  <Field label={t('Status')}><Select value={status} onChange={(e) => setStatus(e.target.value)} options={statusOptions} /></Field>
  <Field label={t('Follow-up')}><Select value={when} onChange={(e) => setWhen(e.target.value)} options={whenOptions()} /></Field>
</div>
<Table rows={rows.data?.rows} empty={t('No contacts yet')} columns={[
  { key: 'name', title: t('Name'), render: (r) => <a href={link('/contacts/:id', { id: r.id })}>{r.name}</a> },
  { key: 'status', title: t('Status'), render: (r) => <Badge tone={stageTone(r.status, STATUS)}>{t(r.status)}</Badge> },
  { key: 'open', title: t('Open deals'), render: (r) => money(r.openCents, 'USD'), numeric: true },
]} />
<Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />`,
      classes: ['cr-pagehead', 'cr-pagehead__title', 'cr-pagehead__actions', 'cr-toolbar', 'cr-views', 'cr-table-wrap', 'cr-table', 'cr-cell-title', 'cr-cell-num', 'cr-cell-check', 'cr-empty-val', 'cr-bulk', 'cr-bulk__sep', 'cr-pager', 'cr-pager__pages'],
    },
    {
      id: 'cards',
      title: 'Cards, stats and details',
      intro: 'Cards are flat panels with a 1px edge and a title row; flush puts a table edge to edge. Stat shows a total with its label, DetailList the fields of a record (an empty value shows as a dash).',
      demo: `<div class="cr-grid2">
<section class="cr-card"><header class="cr-card__head"><h2 class="cr-h2">This month</h2><div class="cr-actions"><button type="button" class="cr-btn cr-btn--ghost cr-btn--sm">Report</button></div></header><div class="cr-card__body"><div class="uk-stats">
<div class="cr-stat"><span class="cr-caption">Revenue</span><span class="cr-stat__value">$48,250</span><span class="cr-delta cr-delta--up">+12.4% vs November</span></div>
<div class="cr-stat"><span class="cr-caption">Open deals</span><span class="cr-stat__value">23</span><span class="cr-delta cr-delta--down">−3 vs November</span></div>
</div></div></section>
<section class="cr-card"><header class="cr-card__head"><h2 class="cr-h2">Details</h2><div class="cr-actions"><button type="button" class="cr-btn cr-btn--sm">${ico('pencil')}Edit</button></div></header><div class="cr-card__body"><dl class="cr-dl"><dt>Company</dt><dd><a href="#cards">Northwind Logistics</a></dd><dt>E-mail</dt><dd>james.carter@northwind.example</dd><dt>Phone</dt><dd>+1 555 010 2030</dd><dt>Owner</dt><dd><span class="cr-empty-val">—</span></dd></dl></div><footer class="cr-card__foot"><button type="button" class="cr-btn cr-btn--ghost">Cancel</button><button type="button" class="cr-btn cr-btn--primary">Save changes</button></footer></section>
</div>`,
      code: `<div className="cr-grid2">
  <Card title={t('This month')} actions={<Button variant="ghost" size="sm">{t('Report')}</Button>}>
    <div className="cr-row"><Stat label={t('Revenue')} value={money(total, 'USD')} /><Stat label={t('Open deals')} value={open} /></div>
  </Card>
  <Card title={t('Details')}>
    <DetailList items={[
      { label: t('Company'), value: <a href={link('/companies/:id', { id: c.companyId })}>{c.companyName}</a> },
      { label: t('E-mail'), value: c.email },
      { label: t('Owner'), value: c.ownerName },          {/* empty → a dash */}
    ]} />
  </Card>
</div>`,
      classes: ['cr-card', 'cr-card__head', 'cr-card__body', 'cr-card__body--flush', 'cr-card__foot', 'cr-grid2', 'cr-stat', 'cr-stat__value', 'cr-delta--up', 'cr-delta--down', 'cr-dl', 'cr-empty-val'],
    },
    {
      id: 'page-header',
      title: 'Page header of a record',
      intro: 'A record page: a back link, the title with its status pill, one line under it, actions on the right. Delete goes through ConfirmButton, which asks first.',
      demo: `<div class="cr-stack uk-gap2"><nav class="cr-crumbs" aria-label="Breadcrumb"><a href="#page-header">Contacts</a>${ico('chevron-right', 14)}</nav>
<header class="cr-pagehead"><div><div class="cr-pagehead__title"><span class="cr-avatar cr-avatar--lg" aria-hidden="true">JC</span><h2 class="cr-h1">James Carter</h2><span class="cr-badge cr-badge--green">Active</span></div><p>Northwind Logistics · customer since May 2024 · USD</p></div><div class="cr-pagehead__actions"><button type="button" class="cr-btn">${ico('pencil')}Edit</button><button type="button" class="cr-btn">Delete</button></div></header></div>`,
      code: `<PageHeader
  back={{ href: link('/contacts'), label: t('Contacts') }}
  title={contact.name}
  badge={<Badge tone={stageTone(contact.status, STATUS)}>{t(contact.status)}</Badge>}
  description={\`\${contact.companyName} · \${t('customer since')} \${date(contact.createdAt)}\`}
  actions={<>
    <Button variant="secondary" icon="pencil" onClick={() => setEditing(true)}>{t('Edit')}</Button>
    <ConfirmButton title={t('Delete this contact?')} confirm={t('Delete')} onConfirm={() => remove.run()}>{t('Delete')}</ConfirmButton>
  </>}
/>`,
      classes: ['cr-crumbs', 'cr-pagehead', 'cr-pagehead__title', 'cr-pagehead__actions', 'cr-avatar--lg', 'cr-rhead'],
    },
    {
      id: 'tabs',
      title: 'Tabs',
      intro: 'Tabs on a record page, with an optional count; the panel below holds related lists.',
      demo: `<div><div class="cr-tabs" role="tablist"><button type="button" class="cr-tab" role="tab" aria-selected="true">Details</button><button type="button" class="cr-tab" role="tab" aria-selected="false">Deals<span class="cr-count">3</span></button><button type="button" class="cr-tab" role="tab" aria-selected="false">Invoices<span class="cr-count">12</span></button><button type="button" class="cr-tab" role="tab" aria-selected="false">Activity</button></div>
<div class="cr-tabpanel" role="tabpanel"><ol class="cr-tl"><li><span class="cr-tl__dot">${ico('mail', 14)}</span><div class="cr-tl__event"><b>Dana Whitfield</b> sent invoice INV-2026-0042 <span class="cr-tl__time">Dec 3, 10:12</span></div></li><li><span class="cr-tl__dot">${ico('pencil', 14)}</span><div class="cr-tl__event"><b>James Carter</b> changed Status from Lead to Active <span class="cr-tl__time">Nov 28, 16:40</span></div></li></ol></div></div>`,
      code: `<Tabs tabs={[
  { key: 'details', title: t('Details'), content: <DetailList items={items} /> },
  { key: 'deals', title: t('Deals'), count: deals.data?.length, content: <DealsOf contactId={id} /> },
  { key: 'invoices', title: t('Invoices'), count: invoices.data?.length, content: <InvoicesOf contactId={id} /> },
]} />`,
      classes: ['cr-tabs', 'cr-tab', 'cr-tabpanel', 'cr-tl', 'cr-tl__dot', 'cr-tl__event', 'cr-tl__time'],
    },
    {
      id: 'empty-state',
      title: 'Empty state',
      intro: 'Why it is empty and what to do, with at most two actions. Table shows it by itself when there are no rows.',
      demo: `<div class="cr-table-wrap"><div class="cr-empty"><div class="cr-empty__icon">${ico('receipt', 20)}</div><h3 class="cr-h3">No invoices yet</h3><p>Invoices appear here when you bill a customer. Start with Northwind Logistics.</p><div class="cr-actions uk-mt2"><button type="button" class="cr-btn cr-btn--primary">${ico('plus')}New invoice</button><button type="button" class="cr-btn">Import from CSV</button></div></div></div>`,
      code: `<EmptyState icon="receipt" title={t('No invoices yet')} actions={<Button icon="plus">{t('New invoice')}</Button>}>
  {t('Invoices appear here when you bill a customer.')}
</EmptyState>
{/* or, inside a list: */}
<Table rows={rows.data?.rows} columns={columns} empty={t('No invoices yet')} emptyText={t('Invoices appear here when you bill a customer.')} />`,
      classes: ['cr-empty', 'cr-empty__icon'],
    },
    {
      id: 'dialog',
      title: 'Dialog',
      intro: 'The browser\'s own dialog element: Esc closes it and focus stays inside. A destructive one gets the warning icon; the question names the object and the button repeats the verb. Shown here in place, not as a modal.',
      demo: `<div class="cr-dialog uk-static"><div class="cr-dialog__body"><div class="cr-dialog__icon">${ico('triangle-alert')}</div><h2>Delete James Carter?</h2><div class="cr-muted">His 3 deals and 12 invoices stay, without a contact. This cannot be undone.</div></div><div class="cr-dialog__foot"><button type="button" class="cr-btn cr-btn--ghost">Cancel</button><button type="button" class="cr-btn cr-btn--danger">Delete</button></div></div>`,
      code: `<Dialog open={open} danger title={t('Delete James Carter?')} onClose={() => setOpen(false)} actions={<>
  <Button variant="ghost" onClick={() => setOpen(false)}>{t('Cancel')}</Button>
  <Button variant="danger" onClick={remove}>{t('Delete')}</Button>
</>}>
  {t('This cannot be undone.')}
</Dialog>
{/* most pages need only: */}
<ConfirmButton title={t('Delete James Carter?')} confirm={t('Delete')} onConfirm={remove}>{t('Delete')}</ConfirmButton>`,
      classes: ['cr-dialog', 'cr-dialog__body', 'cr-dialog__icon', 'cr-dialog__foot'],
    },
    {
      id: 'toasts',
      title: 'Toasts and alerts',
      intro: 'A toast confirms an action for a few seconds, bottom-right (errors stay until closed). An alert sits in the page until the problem is fixed: what happened, then what to do.',
      demo: `<div class="cr-stack">
<div class="uk-toasts"><div class="cr-toast" role="status">${ico('circle-check')}<span class="cr-toast__msg">2 deals moved to Won</span><button type="button" class="cr-btn cr-btn--ghost cr-btn--sm">Undo</button><button type="button" class="cr-btn cr-btn--ghost cr-btn--icon cr-btn--sm" aria-label="Close">${ico('x')}</button></div>
<div class="cr-toast cr-toast--bad">${ico('circle-alert')}<span class="cr-toast__msg">Card declined. Try another card.</span><button type="button" class="cr-btn cr-btn--ghost cr-btn--icon cr-btn--sm" aria-label="Close">${ico('x')}</button></div></div>
<div class="cr-alert cr-alert--info">${ico('info')}<div><div class="cr-alert__title">Import finished</div><div class="cr-alert__text">248 contacts from HubSpot; 4 rows had no e-mail and were skipped.</div></div><span></span></div>
<div class="cr-alert cr-alert--good">${ico('circle-check')}<div><div class="cr-alert__title">Invoice paid</div><div class="cr-alert__text">Northwind Logistics paid $12,400.00 on Dec 3.</div></div><span></span></div>
<div class="cr-alert cr-alert--warn">${ico('triangle-alert')}<div><div class="cr-alert__title">Trial ends in 3 days</div><div class="cr-alert__text">Add a payment method to keep your bookings page online.</div></div><button type="button" class="cr-btn cr-btn--sm">Add a card</button></div>
<div class="cr-alert cr-alert--bad">${ico('circle-alert')}<div><div class="cr-alert__title">We couldn't send 2 reminders</div><div class="cr-alert__text">The addresses bounced. Check them on the contacts.</div></div><span></span></div>
</div>`,
      code: `import { toast, Alert } from '../kit'

toast(t('2 deals moved to Won'), { action: { label: t('Undo'), run: undo } })
toast(t('Card declined. Try another card.'), { bad: true })      {/* stays until closed */}

<Alert tone="warn" title={t('Trial ends in 3 days')} action={<Button variant="secondary" size="sm">{t('Add a card')}</Button>}>
  {t('Add a payment method to keep your bookings page online.')}
</Alert>`,
      classes: ['cr-toast', 'cr-toast--bad', 'cr-toast__msg', 'cr-toasts', 'cr-alert', 'cr-alert--info|good|warn|bad', 'cr-alert__title', 'cr-alert__text'],
    },
    {
      id: 'kanban',
      title: 'Kanban board',
      intro: 'A table with a status field shown as a board (add entity … --kanban): one lane per status value with its count and sum, cards that drag between lanes, and a status select on each card for keyboards and phones.',
      demo: `<div class="cr-kanban">
${[
  ['New', '', 2, '$15,650.00', [['Contoso Freight renewal', 'Maria Lopez', '$3,250.00'], ['Fabrikam Supply pilot', 'Ethan Brooks', '$12,400.00']]],
  ['Proposal', 'cr-badge--blue', 1, '$12,400.00', [['Northwind Logistics expansion', 'James Carter', '$12,400.00']]],
  ['Won', 'cr-badge--green', 1, '$880.50', [['Northwind Logistics support', 'Priya Shah', '$880.50']]],
]
  .map(([lane, tone, n, sum, cards]) => `<section class="cr-lane" aria-label="${lane}"><div class="cr-lane__head"><span class="cr-row"><span class="cr-badge${tone ? ' ' + tone : ''}">${lane}</span><span class="cr-count">${n}</span></span><span class="cr-lane__sum">${sum}</span></div>${cards.map(([title, who, amt]) => `<div class="cr-kcard"><a class="cr-kcard__title" href="#kanban">${title}</a><div class="cr-kcard__meta"><span>${who}</span><span>${amt}</span></div><select class="cr-select" aria-label="Stage"><option${lane === 'New' ? ' selected' : ''}>New</option><option${lane === 'Proposal' ? ' selected' : ''}>Proposal</option><option${lane === 'Won' ? ' selected' : ''}>Won</option></select></div>`).join('')}</section>`)
  .join('\n')}
</div>`,
      code: `<div className="cr-kanban">
  {STAGE.map((lane) => (
    <section key={lane} aria-label={t(lane)} className={\`cr-lane\${over === lane ? ' cr-lane--over' : ''}\`} onDragOver={...} onDrop={...}>
      <div className="cr-lane__head">
        <span className="cr-row"><Badge tone={stageTone(lane, STAGE)}>{t(lane)}</Badge><span className="cr-count">{items.length}</span></span>
        <span className="cr-lane__sum">{money(sum)}</span>
      </div>
      {items.map((r) => (
        <div key={r.id} className="cr-kcard" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', String(r.id))}>
          <a className="cr-kcard__title" href={link('/deals/:id', { id: r.id })}>{r.title}</a>
          <div className="cr-kcard__meta"><span>{r.contactName}</span><span>{money(r.value)}</span></div>
          <Select aria-label={t('Stage')} value={r.stage} onChange={(e) => move.run(r.id, e.target.value)} options={stageOptions} />
        </div>
      ))}
    </section>
  ))}
</div>`,
      classes: ['cr-kanban', 'cr-lane', 'cr-lane--over', 'cr-lane__head', 'cr-lane__sum', 'cr-kcard', 'cr-kcard__title', 'cr-kcard__meta'],
    },
    {
      id: 'calendar',
      title: 'Calendar, slots and classes',
      intro: 'The month calendar of a table with a date (add view … --calendar), the slot picker of a public booking page (40px buttons, taken times struck through), and a row of a class schedule with its places.',
      demo: `<div class="cr-stack">
<div class="cr-cal-wrap"><div class="cr-cal">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<div class="cr-cal__dow">${d}</div>`).join('')}
${[
  [30, true, []],
  [1, false, [['09:00', 'Call James Carter', '']]],
  [2, false, []],
  [3, false, [['10:30', 'Northwind review', 'cr-event--violet'], ['14:00', 'Invoice due', 'cr-event--amber']]],
  [4, false, [['11:00', 'Contoso demo', 'cr-event--green']], true],
  [5, false, []],
  [6, false, []],
]
  .map(([d, out, evs, today]) => `<div class="cr-cal__cell${out ? ' cr-cal__cell--out' : ''}"><span class="cr-cal-day"${today ? ' aria-current="date"' : ''}>${d}</span>${evs.map(([tm, what, tone]) => `<a class="cr-event${tone ? ' ' + tone : ''}" href="#calendar"><time>${tm}</time>${what}</a>`).join('')}</div>`)
  .join('')}</div></div>
<div class="cr-slots" role="group" aria-label="Times">${['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '14:00', '14:30'].map((s) => `<button type="button" class="cr-slot"${s === '10:30' ? ' aria-pressed="true"' : ''}${s === '09:30' || s === '11:30' ? ' disabled' : ''}>${s}</button>`).join('')}</div>
<div class="cr-card"><div class="cr-class"><div class="cr-class__time">18:00<small>60 min</small></div><div class="cr-class__name">Vinyasa flow<small>with Olivia Bennett · Studio A</small></div><div class="cr-places">4 of 12 places left<div class="cr-meter cr-meter--low"><i class="uk-m66"></i></div></div><button type="button" class="cr-btn cr-btn--primary">Book</button></div></div>
</div>`,
      code: `{/* month calendar (CRM template, app/ui/Calendar.tsx) */}
<div className="cr-cal-wrap"><div className="cr-cal">
  <div className="cr-cal__dow">Mon</div> …
  <div className={\`cr-cal__cell\${outside ? ' cr-cal__cell--out' : ''}\`}>
    <span className="cr-cal-day" aria-current={isToday ? 'date' : undefined}>{day}</span>
    <a className="cr-event cr-event--green" href={link('/visits/:id', { id })}><time>11:00</time>Contoso demo</a>
  </div>
</div></div>

<SlotPicker slots={slots.map((s) => ({ value: s.start, label: s.label, disabled: s.taken }))} value={picked} onPick={setPicked} />`,
      classes: ['cr-cal-wrap', 'cr-cal', 'cr-cal__dow', 'cr-cal__cell', 'cr-cal__cell--out', 'cr-cal-day', 'cr-event', 'cr-event--green|amber|violet', 'cr-slots', 'cr-slot', 'cr-class', 'cr-class__time', 'cr-class__name', 'cr-places', 'cr-meter', 'cr-meter--low|full'],
    },
    {
      id: 'shell',
      title: 'Sidebar, top bar and user menu',
      intro: 'The app shell around every staff page (AppShell in blocks.tsx): sidebar with the brand tile and nav items (the current one in accent-soft), a top bar, and the user menu with the avatar, light/dark/auto and sign out. Below 768px the sidebar becomes a drawer.',
      demo: `<div class="uk-shell"><aside class="cr-side" aria-label="Navigation example"><div class="cr-brand"><span class="cr-logo" aria-hidden="true">N</span><span>Northwind CRM</span></div><nav class="cr-nav"><span class="cr-overline">Workspace</span>
<a href="#shell">${ico('house')}<span>Home</span></a>
<a href="#shell" aria-current="page">${ico('users')}<span>Contacts</span><span class="cr-count">128</span></a>
<a href="#shell">${ico('briefcase')}<span>Deals</span></a>
<a href="#shell">${ico('calendar')}<span>Calendar</span></a>
<a href="#shell">${ico('receipt')}<span>Invoices</span></a>
<a href="#shell">${ico('chart-column')}<span>Reports</span></a></nav></aside>
<div class="uk-shell__main"><header class="cr-top"><button type="button" class="cr-btn cr-btn--ghost cr-btn--icon" aria-label="Show or hide the menu">${ico('panel-left')}</button><div class="cr-top__spacer"></div>
<div class="cr-menu-wrap"><button type="button" class="cr-usermenu" aria-expanded="true" aria-label="Your account"><span class="cr-avatar" aria-hidden="true">JC</span><span class="cr-usermenu__name">James Carter</span>${ico('chevron-down', 14)}</button>
<div class="cr-menu"><div class="cr-menu__head"><div class="uk-b">James Carter</div><div class="cr-muted">james.carter@northwind.example · admin</div></div><a class="cr-menu-item" href="#shell">${ico('user')}My account</a><div class="cr-menu__label">Theme</div><div class="cr-views" role="group" aria-label="Theme"><button type="button" aria-pressed="false">Light</button><button type="button" aria-pressed="false">Dark</button><button type="button" aria-pressed="true">Auto</button></div><div class="cr-sep"></div><button type="button" class="cr-menu-item cr-menu-item--danger">${ico('log-out')}Sign out</button></div></div></header>
<div class="uk-shell__content"><div class="cr-pagehead__title"><h3 class="cr-h1">Contacts</h3><span class="cr-count">128</span></div><p class="cr-row"><span class="cr-avatar cr-avatar--sm" aria-hidden="true">MP</span><span class="cr-caption">sm</span><span class="cr-avatar" aria-hidden="true">DW</span><span class="cr-caption">md</span><span class="cr-avatar cr-avatar--lg" aria-hidden="true">JC</span><span class="cr-caption">lg: Avatar sizes</span></p></div></div></div>
<p class="cr-caption uk-mt">Public pages and cabinets: the owner's header and the cabinet tabs.</p>
<div class="uk-pub"><header class="cr-pubhead"><div class="cr-brand"><span class="cr-logo" aria-hidden="true">N</span><span>Northwind Logistics</span></div><nav><a href="#shell" aria-current="page">Book</a><a href="#shell">Prices</a></nav><div class="cr-pubhead__end"><button type="button" class="cr-btn">Sign in</button></div></header>
<nav class="cr-cabnav" aria-label="Sections"><a href="#shell" aria-current="page">${ico('calendar')}Bookings</a><a href="#shell">${ico('receipt')}Invoices</a><a href="#shell">${ico('user')}Profile</a></nav></div>`,
      code: `{/* App.tsx passes the pages; you rarely write the shell yourself */}
<AppShell nav={pages.map((p) => ({ href: '#' + p.path, label: p.title, icon: p.icon ?? iconFor(p.path), current: p === page }))}
  user={{ name: user.name, email: user.email, role: user.role }} onSignOut={signOut}>
  {children}
</AppShell>

<Avatar name="James Carter" />            {/* size="sm" | "lg" */}
<Menu label={t('More')} button={<Icon name="ellipsis" />}>
  <a className="cr-menu-item" href={link('/account')} role="menuitem"><Icon name="user" />{t('My account')}</a>
</Menu>
<PublicHeader links={[{ href: '#/book', label: t('Book'), current: true }]} end={<Button variant="secondary">{t('Sign in')}</Button>} />
<CabinetNav links={[{ href: '#/my/bookings', label: t('Bookings'), icon: 'calendar', current: true }]} />`,
      classes: ['cr-shell', 'cr-side', 'cr-brand', 'cr-logo', 'cr-nav', 'cr-top', 'cr-usermenu', 'cr-menu-wrap', 'cr-menu', 'cr-menu__head', 'cr-menu-item', 'cr-menu-item--danger', 'cr-avatar', 'cr-avatar--sm|lg', 'cr-pubhead', 'cr-cabnav'],
    },
  ]
}

// ---------- page ----------

export const meta = {
  url: '/ui-kit',
  title: 'crmrails UI kit: every component of the default theme',
  description: 'Buttons, forms, tables, badges, kanban, calendar, dialogs and the app shell of a crmrails 0.5.0 app, rendered with its shipped CSS. Light, dark, accents.',
  h1: 'UI kit',
  llms: 'every component of the default theme (0.5.0) with the `cr-` classes and kit blocks an agent writes, the colour tokens with light and dark values, how accent shades are derived',
}

const COMMAND = 'bunx crmrails theme --accent "#e11d48" --neutral warm --font Inter --radius round --density compact --mode auto'

const seg = (k, legend, opts, checked) =>
  `<fieldset class="uk-seg"><legend>${legend}</legend><div>${opts.map(([id, label, extra = '']) => `<input type="radio" name="uk-${k}" id="uk-${k}-${id}"${id === checked ? ' checked' : ''}><label for="uk-${k}-${id}">${extra}${esc(label)}</label>`).join('')}</div></fieldset>`

export function html(c, p, head) {
  used.clear()
  const S = sections()
  const fams = presetFamilies()
  const body = S.map(
    (s) => `<section class="uk-sec" id="${s.id}" aria-labelledby="${s.id}-h">
<h2 id="${s.id}-h">${esc(s.title)}</h2>
<p class="uk-lead">${c.inline(s.intro)}</p>
<div class="ukp uk-demo">${s.demo}</div>
<pre><code class="language-${s.lang ?? 'tsx'}">${esc(s.code)}</code></pre>
<p class="uk-cls">Classes: ${s.classes.map((x) => `<code>${esc(x)}</code>`).join(' ')}</p>
</section>`,
  ).join('\n')
  const controls = `<div class="uk-controls" role="group" aria-label="Preview settings">
${seg('m', 'Mode', [['light', 'Light'], ['dark', 'Dark'], ['auto', 'Auto']], 'light')}
${seg('a', 'Accent', PRESETS.map(([id, name]) => [id, name.replace(' (default)', ''), `<span class="uk-dot uk-dot-${id}"></span>`]), 'cobalt')}
${seg('n', 'Neutral', KNOBS.neutral.map((v) => [v, v[0].toUpperCase() + v.slice(1)]), 'cool')}
${seg('r', 'Radius', KNOBS.radius.map((v) => [v, v[0].toUpperCase() + v.slice(1)]), 'default')}
${seg('d', 'Density', KNOBS.density.map((v) => [v, v[0].toUpperCase() + v.slice(1)]), 'comfortable')}
<p class="uk-cmd"><code>bunx crmrails theme --accent <span class="uk-v-a"></span> --neutral <span class="uk-v-n"></span> --radius <span class="uk-v-r"></span> --density <span class="uk-v-d"></span> --mode <span class="uk-v-m"></span></code></p>
${fams.map((f) => `<p class="uk-note uk-note-${f.id}">${esc(presetNote(f))}</p>`).join('\n')}
</div>`
  const toc = `<nav class="uk-toc" aria-label="Components">${S.map((s) => `<a href="#${s.id}">${esc(s.title.split(/[:,]/)[0])}</a>`).join('')}</nav>`
  return (
    head +
    `<div class="wrap"><main id="content" class="uk-page">
${c.crumbsHtml(p.crumbs)}
<h1>${esc(p.h1)}</h1>
<p class="meta">Updated <time datetime="${p.updated}">${p.updated}</time> · v${c.VERSION} · <a href="/ui-kit.md">Markdown</a> · source: <code>src/theme/components.css</code>, <code>app/ui/blocks.tsx</code></p>
<div class="uk-intro">
<p>This is the look every crmrails app gets by default from 0.5.0: each box below is rendered with the stylesheet a new app ships (<code>app/ui/crmrails.css</code>, built from <code>src/theme/</code> when this page was built), with the same <code>cr-</code> classes the generators and the blocks in <code>app/ui/kit.tsx</code> write. Under each example is the code an agent writes for it.</p>
<p>The owner restyles the whole app with one command, and every page follows:</p>
<pre><code class="language-bash">${esc(COMMAND)}</code></pre>
<p>Try the knobs below: they set the same variables and attributes <code>crmrails theme</code> writes, on this kit only. Options and contrast rules: <a href="/docs/theming">Theming</a>. Apps load Geist from Google Fonts by default; this page loads no web fonts and shows your system font, as an app made with <code>--font system</code> does.</p>
</div>
<div class="uk" id="kit">
${controls}
${toc}
${body}
</div>
${sprite()}
</main></div>
` +
    c.foot()
  )
}

export function markdown(c) {
  const S = sections()
  const fams = presetFamilies()
  const L = colours('light')
  const D = colours('dark')
  const rows = TOKENS.color.tokens.map((t) => `| \`--${t.name}\` | ${L[t.name]} | ${D[t.name]} | ${short(t.usage).replace(/\|/g, '/')} |`).join('\n')
  return `The default look of every crmrails app from 0.5.0 (${c.since('0.5.0')}), for developers and AI coding agents building pages by hand. The HTML page (${c.ORIGIN}/ui-kit) renders each component with the stylesheet an app ships, \`app/ui/crmrails.css\` (tokens from \`src/theme/tokens.json\` and component styles from \`src/theme/components.css\`), with light, dark, accent, neutral, radius and density switches.

Rules for agents:

- Build pages from the blocks in \`app/ui/kit.tsx\` (it re-exports \`app/ui/blocks.tsx\`): \`PageHeader\`, \`Card\`, \`Table\`, \`Pager\`, \`Button\`, \`Field\`, \`Input\`, \`Select\`, \`Textarea\`, \`SearchInput\`, \`Badge\` with \`stageTone\`, \`DetailList\`, \`Tabs\`, \`EmptyState\`, \`Alert\`, \`toast\`, \`Dialog\`, \`ConfirmButton\`, \`Menu\`, \`Avatar\`, \`Stat\`, \`SlotPicker\`, \`PublicHeader\`, \`CabinetNav\`, \`Icon\`. Where no block exists (kanban, calendar, toolbar, bulk bar, timeline), write the \`cr-\` classes below.
- Never hard-code colours. Your own CSS goes in \`app/ui/styles.css\` under its two \`@import\` lines and uses the variables (\`var(--surface)\`, \`var(--text-muted)\`, \`var(--accent-text)\`, \`var(--space-4)\`, \`var(--radius-md)\`).
- Change the look with one command, not by editing \`crmrails.css\` or \`theme.css\`: \`${COMMAND}\`. Every option: [Theming](${c.ORIGIN}/docs/theming).
- Text: sentence case, a verb and an object on buttons ("Save changes", "Delete 2 deals"), a word on every status pill, no emoji. Icons come from \`app/ui/icons.tsx\` (Lucide drawings); an icon-only button needs \`aria-label\`.

## Knobs

\`crmrails theme\` writes them as attributes on \`<html>\` in \`app/ui/index.html\`: \`data-theme\` (${KNOBS.mode.join(', ')}), \`data-neutral\` (${KNOBS.neutral.join(', ')}), \`data-radius\` (${KNOBS.radius.join(', ')}), \`data-density\` (${KNOBS.density.join(', ')}; compact makes controls 30px and rows 32px). The font and the accent family go into \`app/ui/theme.css\`.

The accent is derived per mode in OKLCH (\`deriveAccent\` in \`src/lib/theme.mjs\`): in light mode it is darkened until white text on it reaches 4.5:1 and \`accent-text\` until it reaches 4.5:1 on \`surface\` and \`accent-soft\`; in dark mode it is lightened until it reaches 4.5:1 on the dark surface and near-black text on it. The presets on the HTML page are computed by that function at build time:

${fams.map((f) => `- ${presetNote(f)}`).join('\n')}

## Colour tokens

Default values (cobalt accent \`${DEFAULT_ACCENT}\`, cool neutral tone).

| Variable | Light | Dark | Use |
|---|---|---|---|
${rows}

Spacing \`--space-1\` 4px to \`--space-16\` 64px; radius \`--radius-xs|sm|md|lg|full\`; sizes \`--control-sm|md|lg\`, \`--row-height\`, \`--topbar-height\`, \`--sidebar-width\`, \`--content-max\`; fonts \`--font-sans\` (Geist), \`--font-mono\` (Geist Mono).

Contrast (WCAG 2.1) of the defaults, light / dark: ${contrastRows().map((r) => `\`${r.fg}\` on \`${r.bg}\` ${r.light} / ${r.dark}`).join('; ')}. \`crmrails check\` warns when a colour in \`app/ui/theme.css\` falls below AA.

${S.filter((s) => s.id !== 'colours')
  .map((s) => `## ${s.title}\n\n${s.intro}\n\n\`\`\`${s.lang ?? 'tsx'}\n${s.code}\n\`\`\`\n\nClasses: ${s.classes.map((x) => `\`${x}\``).join(', ')}.`)
  .join('\n\n')}

## Not built

From the design the theme follows, these are not built: a time grid with positioned blocks for the staff schedule, a day strip on the public booking page, keyboard moves on kanban boards, sortable table headers, filter chips, global search and notifications in the top bar, per-value stage colours chosen by the owner, charts with more than one series. Details: [Theming](${c.ORIGIN}/docs/theming#not-built).
`
}
