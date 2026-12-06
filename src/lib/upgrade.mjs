// Pieces of template/base that generators need, added to apps created before the pieces existed.
// Each function adds only what is missing and returns the paths it changed (for the generator's summary).
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertAtMarker } from './packs.mjs'
import { listFiles, loadConfig, saveConfig } from './project.mjs'
import { FRAMEWORK_ROOT, TEMPLATE_DIR } from './paths.mjs'
import { frameworkCss, themeCss } from './theme.mjs'
import { FORMATS, addTexts, appLang, localeFile, localeKeys, setI18nConstants } from './i18n.mjs'

/** Copy template/base files (e.g. app/api/_export.ts) the app does not have. */
export function ensureTemplateFiles(root, rels) {
  const added = []
  for (const rel of rels) {
    if (existsSync(join(root, rel))) continue
    copyFileSync(join(TEMPLATE_DIR, rel), join(root, rel))
    added.push(rel)
  }
  return added
}

/**
 * app/api/_notify.ts (notify(): e-mail only until crmrails add notifications) for apps made before 0.7, which generators
 * now call for reminders, bookings and assignments. Only where its own imports (_mail.ts, _signin.ts) exist.
 */
export function ensureNotify(root) {
  const api = join(root, 'app', 'api')
  if (!existsSync(join(api, '_mail.ts')) || !existsSync(join(api, '_signin.ts'))) return []
  return ensureTemplateFiles(root, ['app/api/_notify.ts'])
}

/** The end of a template file from the line that starts `head` on. */
function tail(rel, head) {
  const text = readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
  const at = text.indexOf(head)
  if (at < 0) throw new Error(`crmrails template: ${rel} has no "${head.trim().slice(0, 40)}"`)
  return text.slice(at)
}

/** exportLink, periodPresets, periodLabel and Chart in app/ui/kit.tsx (their styles are in crmrails.css, which ensureTheme adds). */
export function ensureKitParts(root) {
  const changed = ensureTheme(root)
  const kit = join(root, 'app', 'ui', 'kit.tsx')
  const kitText = readFileSync(kit, 'utf8')
  if (!/export function exportLink\b/.test(kitText)) {
    writeFileSync(kit, kitText.trimEnd() + '\n' + tail('app/ui/kit.tsx', "\n/**\n * A download link for a list's export"))
    changed.push('app/ui/kit.tsx (exportLink, periodPresets, Chart)')
  }
  return changed
}

/** In an app not in English: the framework's texts `keys` the app's dictionary lacks (addTexts in lib/i18n.mjs). */
export function ensureTexts(root, keys) {
  const before = localeKeys(root)
  addTexts(root, { known: keys })
  const after = localeKeys(root)
  return keys.filter((k) => after.has(k) && !before.has(k))
}

// ---- the theme (crmrails 0.5): apps made before it get the stylesheet, the blocks and the new markup of untouched files ----
const LEGACY_DIR = join(FRAMEWORK_ROOT, 'src', 'theme', 'legacy')

/** Template UI files as earlier crmrails wrote them: [{ app: 'app/ui/kit.tsx', legacy: text, now: template path }]. */
function legacyFiles() {
  return listFiles(LEGACY_DIR).filter((rel) => rel.includes('app')).map((rel) => {
    const parts = rel.split(/[\\/]/)
    const at = parts.indexOf('app')
    return { app: parts.slice(at).join('/'), legacy: readFileSync(join(LEGACY_DIR, rel), 'utf8'), now: join(FRAMEWORK_ROOT, 'template', rel) }
  })
}

/** The stock rules of the earlier app/ui/styles.css (base, charts, the crm pieces), each as its own block. */
function legacyCssBlocks() {
  const base = readFileSync(join(LEGACY_DIR, 'base', 'app', 'ui', 'styles.css'), 'utf8')
  const at = base.indexOf('\n/* Charts (Chart in kit.tsx)')
  const crm = existsSync(join(LEGACY_DIR, 'crm', 'styles.css')) ? readFileSync(join(LEGACY_DIR, 'crm', 'styles.css'), 'utf8') : ''
  return [base.slice(0, at), base.slice(at), crm].map((b) => b.trim()).filter(Boolean)
}

/** Texts of the theme's blocks, shell and generated pages (their Russian is in template/base/app/locales/ru.ts). */
export const THEME_RU = ['Navigation', 'Breadcrumb', 'Sections', 'Pages', 'Your account', 'Profile', 'Theme', 'Light', 'Dark', 'Auto', 'Show or hide the menu', 'Close the menu', 'Close', 'This cannot be undone.', 'Delete this record?', 'It cannot be restored.', 'Remove {name} from the team?', 'They can no longer sign in. Their rows stay.', 'Nothing matches these filters', 'Add the first one with the form below.', 'Clear filters', 'Select', 'Saved views', 'Upload a file', 'Times', 'Period', 'Saved', 'Details', 'Edit', 'Delete', 'Cancel', 'Search', 'My account', 'Sign out', 'Loading…', 'New record']

const KIT_PARTS = ['Button', 'Input', 'Select', 'Field', 'Card', 'Badge', 'ErrorText', 'Table', 'Pager', 'DetailList', 'Tabs', 'FileLink', 'FileField', 'Chart']
/** `export function Name…` up to its closing brace at the start of a line. */
const partOf = (text, name) => text.match(new RegExp(`export function ${name}\\b[\\s\\S]*?\\n}\\n`))?.[0] ?? null

/**
 * An app made before the theme: app/ui/crmrails.css, theme.css, brand.ts, icons.tsx, blocks.tsx; index.html loads them;
 * the stock rules of styles.css give way to the theme (rules the app added stay); kit.tsx exports the blocks and its untouched
 * components take the new markup; untouched template pages (App.tsx, Team…) are replaced. Returns what changed.
 */
export function ensureTheme(root) {
  const ui = join(root, 'app', 'ui')
  const changed = []
  if (!existsSync(join(ui, 'index.html')) || !existsSync(join(ui, 'kit.tsx'))) return changed
  const fresh = !existsSync(join(ui, 'crmrails.css'))
  for (const f of ['icons.tsx', 'blocks.tsx', 'brand.ts', 'theme.css']) {
    if (existsSync(join(ui, f))) continue
    copyFileSync(join(TEMPLATE_DIR, 'app', 'ui', f), join(ui, f))
    changed.push(`app/ui/${f}`)
  }
  if (fresh) {
    writeFileSync(join(ui, 'crmrails.css'), frameworkCss())
    changed.push('app/ui/crmrails.css')
  }

  // index.html: the font links before styles.css (which imports the theme), the knob attributes on <html>.
  const indexPath = join(ui, 'index.html')
  let html = readFileSync(indexPath, 'utf8')
  if (!html.includes('crmrails:fonts')) {
    const tpl = readFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'index.html'), 'utf8')
    const block = tpl.slice(tpl.indexOf('    <!-- crmrails:fonts -->'), tpl.indexOf('    <link rel="stylesheet" href="./styles.css" />'))
    html = html.includes('<link rel="stylesheet" href="./styles.css" />') ? html.replace('    <link rel="stylesheet" href="./styles.css" />', block + '    <link rel="stylesheet" href="./styles.css" />') : html.replace('</head>', block + '  </head>')
    if (!/<html[^>]*data-theme=/.test(html)) html = html.replace(/<html\b([^>]*)>/, '<html$1 data-theme="auto" data-neutral="cool" data-radius="default" data-density="comfortable">')
    writeFileSync(indexPath, html)
    changed.push('app/ui/index.html (fonts, theme attributes)')
  }

  // styles.css: the old stock rules and variables go (crmrails.css has them in the new look); the app's own rules stay.
  const cssPath = join(ui, 'styles.css')
  if (existsSync(cssPath)) {
    const css = readFileSync(cssPath, 'utf8')
    if (/--panel\s*:/.test(css) || css.includes('.calendar-day {')) {
      let rest = css.replace(/\r\n/g, '\n')
      for (const b of legacyCssBlocks()) rest = rest.replace(b, '')
      let accent = null
      rest = rest.replace(/:root\s*\{[^}]*--panel\s*:[^}]*\}\n?/, (m) => {
        accent = m.match(/--accent\s*:\s*(#[0-9a-fA-F]{3,6})\s*;/)?.[1] ?? null
        return ''
      })
      // Earlier styles called the text on the accent --accent-text; the theme calls it --on-accent.
      rest = rest.replace(/var\(--accent-text\)/g, 'var(--on-accent)').trim()
      const stub = readFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'styles.css'), 'utf8')
      writeFileSync(cssPath, rest ? `${stub}\n/* Rules kept from the app's earlier styles.css */\n${rest}\n` : stub)
      changed.push(rest ? "app/ui/styles.css (the stock rules moved to crmrails.css; the app's own rules kept)" : 'app/ui/styles.css (the stock rules moved to crmrails.css)')
      if (accent && accent.toLowerCase() !== '#2f6fed') {
        const config = loadConfig(root)
        config.theme = { ...(config.theme ?? {}), accent: accent.toLowerCase() }
        saveConfig(root, config)
        writeFileSync(join(ui, 'theme.css'), themeCss(config.theme))
        changed.push(`app/ui/theme.css (accent ${accent} from the earlier styles.css)`)
      }
    }
    // styles.css is the one stylesheet index.html loads; it imports the theme first, so the app's rules come after it.
    const now = readFileSync(cssPath, 'utf8')
    if (!now.includes("@import './crmrails.css'")) {
      writeFileSync(cssPath, `/* The theme first (crmrails help theme), then the app's own rules. */\n@import './crmrails.css';\n@import './theme.css';\n\n${now}`)
      changed.push('app/ui/styles.css (imports the theme)')
    }
  }

  // Untouched template files of an earlier crmrails take the new markup.
  const config = loadConfig(root)
  const replaced = []
  for (const f of legacyFiles()) {
    const path = join(root, f.app)
    if (!existsSync(path) || !existsSync(f.now) || f.app.endsWith('.css') || f.app.endsWith('.html')) continue
    if (f.now.includes(`${join('template', 'tenants')}`) !== !!config.tenants && f.app === 'app/ui/App.tsx') continue
    if (readFileSync(path, 'utf8') !== f.legacy) continue
    copyFileSync(f.now, path)
    replaced.push(f.app)
  }
  if (replaced.length) changed.push(`${replaced.join(', ')} (untouched, so in the new markup)`)
  const texts = ensureTexts(root, THEME_RU)
  if (texts.length) changed.push(`${localeFile(appLang(root))} (${texts.length} texts of the theme)`)

  // kit.tsx edited by the app: its untouched components are replaced one by one; the rest is patched to compile.
  const kitPath = join(ui, 'kit.tsx')
  let kit = readFileSync(kitPath, 'utf8')
  if (!kit.includes("from './blocks'")) {
    const legacyKit = legacyFiles().find((f) => f.app === 'app/ui/kit.tsx')?.legacy ?? ''
    const now = readFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'kit.tsx'), 'utf8')
    const kept = []
    for (const name of KIT_PARTS) {
      const mine = partOf(kit, name)
      const was = partOf(legacyKit, name)
      const next = partOf(now, name)
      if (!mine || !next) continue
      if (mine === was) kit = kit.replace(mine, next)
      else kept.push(name)
    }
    if (!kit.includes('export type Column<T> = { key: string; title: string; render: (row: T) => ReactNode; numeric?: boolean }')) kit = kit.replace('export type Column<T> = { key: string; title: string; render: (row: T) => ReactNode }', 'export type Column<T> = { key: string; title: string; render: (row: T) => ReactNode; numeric?: boolean }')
    kit = kit.replace(/(export type Page = \{[^\n]*?portal\?: boolean)( \})/, '$1; icon?: IconName$2')
    kit = kit.replace("variant?: 'primary' | 'ghost' | 'danger'", "variant?: 'primary' | 'secondary' | 'ghost' | 'danger'")
    kit = kit.replace("tone?: 'neutral' | 'good' | 'bad' | 'info' }", 'tone?: Tone }')
    kit = kit.replace(/(import \{[^\n]*\} from '\.\.\/i18n'\n)/, `$1import { EmptyState, Icon, Skeleton, type IconName, type Tone } from './blocks'\n\nexport * from './blocks'\n`)
    if (!kit.includes("from './blocks'")) kit = `import { EmptyState, Icon, Skeleton, type IconName, type Tone } from './blocks'\nexport * from './blocks'\n` + kit
    // An edited Button stays the app's own; the props new pages pass (size, icon, busy) are put on top of it.
    if (kept.includes('Button') && /export function Button\(/.test(kit)) {
      kit = kit.replace(/export function Button\(/, 'function AppButton(').trimEnd() + `

/** The app's own Button (AppButton above) with the theme's size, icon and busy (added by crmrails theme). */
export function Button({ size = 'md', icon, busy, children, ...props }: Parameters<typeof AppButton>[0] & { size?: 'sm' | 'md' | 'lg'; icon?: IconName; busy?: boolean }) {
  return (
    <AppButton {...props} aria-busy={busy || undefined} disabled={props.disabled || busy} className={[size === 'md' ? '' : \`cr-btn--\${size}\`, props.className ?? ''].join(' ').trim()}>
      {busy ? <span className="cr-spinner" aria-hidden="true" /> : icon && <Icon name={icon} />}
      {children}
    </AppButton>
  )
}
`
    }
    writeFileSync(kitPath, kit)
    changed.push(`app/ui/kit.tsx (exports the theme blocks${kept.length ? `; ${kept.join(', ')} edited by the app, kept as they are` : ''})`)
  }
  return changed
}

// ---- deploys (crmrails 0.6): the Dockerfile, the container's start, off-server backups ----
const DEPLOY_FILES = ['deploy/entrypoint.sh', 'deploy/start.ts', 'deploy/health.ts', 'deploy/restore.ts', 'deploy/s3.ts']

/**
 * An app made before the Dockerfile: Dockerfile (the Postgres one in a Postgres app), .dockerignore and the deploy/ files
 * the container and the bucket need; deploy/backup.ts is replaced only when it is the untouched earlier template. Returns
 * what changed.
 */
export function ensureDeployFiles(root) {
  if (!existsSync(join(root, 'server.ts')) || !existsSync(join(root, 'package.json'))) return []
  const postgres = loadConfig(root).db === 'postgres'
  const pgDir = join(TEMPLATE_DIR, '..', 'postgres')
  const changed = []
  mkdirSync(join(root, 'deploy'), { recursive: true })
  const add = (rel, from) => {
    if (existsSync(join(root, rel))) return
    copyFileSync(from, join(root, rel))
    changed.push(rel)
  }
  add('Dockerfile', join(postgres ? pgDir : TEMPLATE_DIR, 'Dockerfile'))
  add('.dockerignore', join(TEMPLATE_DIR, 'dockerignore'))
  for (const rel of DEPLOY_FILES) add(rel, join(TEMPLATE_DIR, rel))
  const backup = join(root, 'deploy', 'backup.ts')
  const now = join(postgres ? pgDir : TEMPLATE_DIR, 'deploy', 'backup.ts')
  if (!existsSync(backup)) add('deploy/backup.ts', now)
  else {
    const text = readFileSync(backup, 'utf8')
    const legacy = ['backup.sqlite.ts', 'backup.postgres.ts'].map((f) => readFileSync(join(FRAMEWORK_ROOT, 'src', 'deploy', 'legacy', f), 'utf8'))
    // 0.6-0.9: one name a day (a second backup that day replaced the first) and files readable by anyone on the server.
    const before010 = ['backup.sqlite.0.6.ts', 'backup.postgres.0.6.ts'].map((f) => readFileSync(join(FRAMEWORK_ROOT, 'src', 'deploy', 'legacy', f), 'utf8'))
    if (legacy.includes(text)) {
      copyFileSync(now, backup)
      changed.push('deploy/backup.ts (untouched, so with copies to an S3 bucket)')
    } else if (before010.includes(text)) {
      copyFileSync(now, backup)
      changed.push('deploy/backup.ts (untouched: the time in each name, files readable by their owner only)')
    }
  }
  // 0.10: restore refuses a backup of another version of the app (--force), lists the bucket's sizes and times.
  for (const [rel, old, why] of [
    ['deploy/restore.ts', 'restore.0.6.ts', 'refuses a backup of another version of the app'],
    ['deploy/start.ts', 'start.0.6.ts', 'passes --force of ship restore'],
  ]) {
    const path = join(root, rel)
    if (existsSync(path) && readFileSync(path, 'utf8') === readFileSync(join(FRAMEWORK_ROOT, 'src', 'deploy', 'legacy', old), 'utf8')) {
      copyFileSync(join(TEMPLATE_DIR, rel), path)
      changed.push(`${rel} (untouched: ${why})`)
    }
  }
  return changed
}

// ---- languages (crmrails 0.8): LOCALE, CURRENCY, WEEK_START and the dictionary import in app/i18n.ts ----
const OLD_CURRENCY = [
  ['app/ui/kit.tsx', "import { LANG, LOCALE, t } from '../i18n'", "import { CURRENCY, LOCALE, t } from '../i18n'"],
  ['app/ui/kit.tsx', '/** The currency money() uses when none is given: RUB in a Russian app, USD otherwise. */', "/** The currency money() uses when none is given: CURRENCY in app/i18n.ts (USD, EUR, RUB, BRL… by the app's language). */"],
  ['app/ui/kit.tsx', "export const DEFAULT_CURRENCY = LANG === 'ru' ? 'RUB' : 'USD'", 'export const DEFAULT_CURRENCY = CURRENCY'],
  ['app/api/_print.ts', "import { LANG, LOCALE, t } from '../i18n'", "import { CURRENCY, LANG, LOCALE, t } from '../i18n'"],
  ['app/api/_print.ts', "const CURRENCY = LANG === 'ru' ? 'RUB' : 'USD'\n\n", ''],
  ['app/api/_payable.ts', "import { LANG } from '../i18n'", "import { CURRENCY as APP_CURRENCY } from '../i18n'"],
  ['app/api/_payable.ts', "(process.env.PAYMENTS_CURRENCY ?? (LANG === 'ru' ? 'RUB' : 'USD'))", '(process.env.PAYMENTS_CURRENCY ?? APP_CURRENCY)'],
]

/**
 * An app made before 0.8: app/i18n.ts as crmrails wrote it becomes the new one (LANG kept; LOCALE, CURRENCY, WEEK_START of
 * its language), and the RUB/USD choice in kit.tsx, _print.ts and _payable.ts reads CURRENCY. Returns what changed; throws
 * when app/i18n.ts was changed by hand and lacks CURRENCY.
 */
export function ensureI18n(root) {
  const path = join(root, 'app', 'i18n.ts')
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8')
  if (/^export const CURRENCY\b/m.test(text)) return []
  const lang = appLang(root)
  const old = readFileSync(join(FRAMEWORK_ROOT, 'src', 'lib', 'legacy', 'i18n.ts'), 'utf8')
  if (text.replace(/^export const LANG = '\w+' as /m, "export const LANG = 'en' as ") !== old) {
    throw new Error(`app/i18n.ts was changed by hand and has no CURRENCY: give it the shape of ${join(TEMPLATE_DIR, 'app', 'i18n.ts')} (LANG, LOCALE, CURRENCY, WEEK_START, the dictionary import), keeping your changes`)
  }
  writeFileSync(path, readFileSync(join(TEMPLATE_DIR, 'app', 'i18n.ts'), 'utf8'))
  // Calendars of apps made before 0.8 start on Monday; they keep it (crmrails lang --locale changes it).
  setI18nConstants(root, { lang, locale: FORMATS[lang].locale, currency: FORMATS[lang].currency, week: 1 })
  const changed = ['app/i18n.ts (LOCALE, CURRENCY, WEEK_START)']
  for (const [rel, from, to] of OLD_CURRENCY) {
    const file = join(root, rel)
    if (!existsSync(file)) continue
    const now = readFileSync(file, 'utf8')
    if (now.includes(from)) {
      writeFileSync(file, now.replace(from, to))
      if (!changed.includes(rel)) changed.push(rel)
    }
  }
  return changed
}

// ---- the inspector (crmrails 0.9): app/dev/, bunfig.toml [serve.static], the route of the Point button ----
const INSPECTOR_FILES = ['app/dev/plugin.ts', 'app/dev/inspector.ts', 'app/dev/selection.ts']

/**
 * An app made before 0.9: the dev-only marks and Point button of `bun run dev` (app/dev/, the [serve.static] plugin in
 * bunfig.toml, POST /__crmrails/selection in server.ts). Returns { changed, byHand }.
 */
export function ensureInspector(root) {
  const out = { changed: [], byHand: [] }
  if (!existsSync(join(root, 'server.ts')) || !existsSync(join(root, 'app', 'ui', 'main.tsx'))) return out
  if (existsSync(join(root, 'app', 'dev', 'plugin.ts'))) return localSelection(root, out)
  mkdirSync(join(root, 'app', 'dev'), { recursive: true })
  out.changed.push(...ensureTemplateFiles(root, INSPECTOR_FILES))
  const bunfig = join(root, 'bunfig.toml')
  const conf = existsSync(bunfig) ? readFileSync(bunfig, 'utf8') : ''
  if (!conf.includes('[serve.static]')) {
    writeFileSync(bunfig, `${conf.trimEnd()}\n\n${tail('bunfig.toml', '# bun run dev: marks')}`.trimStart())
    out.changed.push('bunfig.toml')
  } else if (!conf.includes('app/dev/plugin.ts')) out.byHand.push('bunfig.toml: add "./app/dev/plugin.ts" to plugins under [serve.static]')
  const server = readFileSync(join(root, 'server.ts'), 'utf8')
  if (!server.includes('saveSelection')) {
    const route = tail('server.ts', '    // development only: the Point button').split('\n').slice(0, 2).map((l) => l.trim())
    try {
      if (!/\bconst dev\b/.test(server)) throw new Error('no const dev')
      insertAtMarker(root, { file: 'server.ts', marker: 'server-imports', line: "import { saveSelection } from './app/dev/selection'" })
      for (const line of route) insertAtMarker(root, { file: 'server.ts', marker: 'server-routes', line })
      out.changed.push('server.ts')
    } catch {
      out.byHand.push(`server.ts: import { saveSelection } from './app/dev/selection' and, in routes, ${route[1]}`)
    }
  }
  return out
}

/**
 * An app made by crmrails 0.9.0 before the Point button's route took writes from this computer only: app/dev/selection.ts
 * (a loopback peer and a Host of localhost) and the route in server.ts that passes the peer's address.
 */
function localSelection(root, out) {
  const rel = 'app/dev/selection.ts'
  const sel = existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null
  if (sel && !sel.includes('function fromThisComputer(')) {
    const old = "export async function saveSelection(req: Request) {\n  // Only the app's own page writes here: a JSON POST from another site is cross-origin and has another Origin.\n  if (req.headers.get('origin') !== new URL(req.url).origin) return new Response('forbidden', { status: 403 })\n"
    const fresh = readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
    const now = fresh.slice(fresh.indexOf('/** Only this computer writes here'), fresh.indexOf("  if (!fromThisComputer(req, peer)) return new Response('forbidden', { status: 403 })\n") + "  if (!fromThisComputer(req, peer)) return new Response('forbidden', { status: 403 })\n".length)
    if (sel.includes(old)) {
      writeFileSync(join(root, rel), sel.replace(old, now))
      out.changed.push(`${rel} (writes from this computer only)`)
    } else out.byHand.push(`${rel}: refuse (403) unless the peer address is a loopback one and the Host is localhost, 127.0.0.1 or [::1] (see a new app's ${rel})`)
  }
  const server = readFileSync(join(root, 'server.ts'), 'utf8')
  const oldRoute = '{ POST: (req) => (dev ? saveSelection(req) : '
  if (server.includes(oldRoute)) {
    writeFileSync(join(root, 'server.ts'), server.replace(oldRoute, '{ POST: (req, srv) => (dev ? saveSelection(req, srv.requestIP(req)?.address) : '))
    out.changed.push('server.ts (the Point button route passes the address a request came from)')
  } else if (server.includes('saveSelection(req)')) out.byHand.push("server.ts: pass the peer address to the Point button route: POST: (req, srv) => saveSelection(req, srv.requestIP(req)?.address)")
  return out
}

/**
 * `name` in ADMIN_ONLY of app/rights.ts (a router or a table only admins reach): the block of the template when the app has
 * none, else the name added to its list; a list crmrails cannot read goes to out.byHand.
 */
function adminOnly(root, name, out) {
  const file = join(root, 'app', 'rights.ts')
  const rights = readFileSync(file, 'utf8')
  if (!/export const ADMIN_ONLY\b/.test(rights)) {
    const block = tail('app/rights.ts', '/**\n * Only admins:').split('\n').slice(0, 5).join('\n').replace(/= \[[^\]\n]*\]$/, `= ['${name}']`)
    const at = rights.indexOf('/** Tables whose rows keep their owner')
    writeFileSync(file, at >= 0 ? rights.slice(0, at) + block + '\n\n' + rights.slice(at) : `${rights.trimEnd()}\n\n${block}\n`)
    out.changed.push(`app/rights.ts (ADMIN_ONLY: ${name})`)
    return
  }
  const m = rights.match(/export const ADMIN_ONLY: string\[\] = \[([^\]\n]*)\]/)
  if (m && new RegExp(`['"]${name}['"]`).test(m[1])) return
  if (!m) {
    out.byHand.push(`app/rights.ts: add '${name}' to ADMIN_ONLY (only admins reach it)`)
    return
  }
  const list = m[1].trim() ? `${m[1].trim().replace(/,$/, '')}, '${name}'` : `'${name}'`
  writeFileSync(file, rights.replace(m[0], `export const ADMIN_ONLY: string[] = [${list}]`))
  out.changed.push(`app/rights.ts (ADMIN_ONLY: ${name})`)
}

/** The texts of the Changes page (0.10), for the dictionary of an app not in English. */
export const CHANGES_TEXTS = ['Changes', 'Check this', 'Worth a look', 'For information', 'What each change to the app did, newest first. Items marked "Check this" give someone new access or delete data.', 'No changes yet', 'Each change to the app appears here, newest first.', 'Undo this change?', 'The app goes back to how it was before this change: its code and its data together.', 'Undo', 'Nothing that matters to people changed.', 'Undo works on the computer where the app is built.', 'undo works only where the app is built (bun run dev)', 'undo failed', 'this is no longer the latest change; reload the page', 'the changes open only on the computer where the app is built', 'only the first admin of the app sees its changes']

/**
 * The Changes page of crmrails 0.10 for older apps: app/api/changes.ts and app/ui/pages/Changes.tsx, mounted at /changes,
 * in the menu for admins (not with organizations), and ADMIN_ONLY in app/rights.ts (check calls it as every other role,
 * account and visitor, from another computer and as the admin of another organization). The router answers only an
 * admin on this computer, and with organizations only the app's first admin.
 */
export function ensureChanges(root) {
  const out = { changed: [], byHand: [] }
  const has = (rel) => existsSync(join(root, rel))
  if (has('app/api/changes.ts') || !has('app/api/index.ts') || !has('app/ui/pages.ts') || !has('app/rights.ts') || !has('app/api/_validate.ts')) return out
  out.changed.push(...ensureTemplateFiles(root, ['app/api/changes.ts', 'app/ui/pages/Changes.tsx']))
  try {
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: "import { changesRoutes } from './changes'" })
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: ".route('/changes', changesRoutes)" })
    out.changed.push('app/api/index.ts')
  } catch {
    out.byHand.push("app/api/index.ts: import { changesRoutes } from './changes' and .route('/changes', changesRoutes)")
  }
  const pagesFile = join(root, 'app', 'ui', 'pages.ts')
  // With organizations the page is not in the menu: organization admins never open it (app/api/changes.ts answers only
  // the app's first admin, on this computer).
  let tenants = false
  try {
    tenants = !!JSON.parse(readFileSync(join(root, 'crmrails.json'), 'utf8')).tenants
  } catch {}
  const entry = `  { path: '/changes', title: t('Changes'), component: Changes, role: 'admin', icon: 'history'${tenants ? ', hidden: true' : ''} },`
  let pages = readFileSync(pagesFile, 'utf8')
  const team = pages.split('\n').find((l) => /\{\s*path:\s*'\/team'/.test(l))
  if (team && pages.includes('// crmrails:page-imports')) {
    pages = pages.replace(`${team}\n`, `${team}\n${entry}\n`).replace('// crmrails:page-imports', "import { Changes } from './pages/Changes'\n// crmrails:page-imports")
    writeFileSync(pagesFile, pages)
    out.changed.push('app/ui/pages.ts')
  } else out.byHand.push(`app/ui/pages.ts: import { Changes } from './pages/Changes' and the entry ${entry.trim()}`)
  adminOnly(root, 'changes', out)
  ensureTexts(root, CHANGES_TEXTS)
  return out
}

// ---- the error log (crmrails 0.10): the table errors, app/api/_errors.ts, the Problems page ----
/** The texts of the error log (0.10): the Problems page and the messages to the owner, for an app not in English. */
export const PROBLEMS_TEXTS = ['Problems', 'What went wrong in the app and what to do about it.', 'Show', 'Not fixed', 'Fixed', 'No problems', 'When something fails, it shows here in plain words.', 'Slow', 'Mark as fixed', 'Last time', 'How many times', 'Who it happened to', 'People: {n}', 'Details for the developer', 'visitor', 'account', 'the app itself', 'E-mail', 'Telegram', 'SMS', 'Ask your developer to look at it.', 'Opening “{area}” failed with an error', 'Saving in “{area}” failed with an error', 'Saving changes in “{area}” failed with an error', 'Deleting in “{area}” failed with an error', 'People saw an error message there. {ask}', 'The scheduled job “{name}” failed', 'It runs again at its next time. {ask}', 'The reminders “{name}” could not be sent', 'People may not get these reminders. {ask}', 'Reminders by {channel}', 'Messages by {channel}', '{what} could not be sent: {why}', 'the service rejects the key', 'the service refused them', 'the service says too many were sent', 'the service had a failure', 'the service is not set up', 'the service could not be reached', 'Ask your developer to check the settings {settings}.', 'A payment confirmation from {provider} was refused: the signature does not match', 'Nothing is broken if it is rare: anyone can send such a request. If it repeats, the app tells you.', 'Payment confirmations from {provider} are refused: the signature does not match', 'Payments may stay unpaid in the app. Ask your developer to check the webhook secret of {provider}.', 'Payment confirmations from {provider} failed', 'Payments may stay unpaid in the app. {ask}', 'The app could not start: updating the database failed', 'Ask your developer before you try again.', 'A page is slow: “{area}” took {s} s', 'Nothing is broken. If people find it slow, ask your developer to speed it up.', 'A database query took {s} s', 'Something failed in the background', 'First on {time}; times: {n}', 'A problem in the app: {title}', 'Problems in the app: {n}', 'Every problem and its details for your developer are on the Problems page.', 'problem']

const ERROR_LOG_FILES = ['app/api/_errors.ts', 'app/api/_clean.ts', 'app/db/errors.ts', 'app/problems.ts', 'app/api/problems.ts', 'app/ui/pages/Problems.tsx', 'app/test/problems.test.ts', 'deploy/errors.ts']
const ENV_PROBLEMS = '# The error log (crmrails help problems)'

/**
 * The error log of crmrails 0.10 for older apps, which `add job`, `add payments` and `add notifications` now write to
 * (their files import app/api/_errors.ts): the table errors (app/db/errors.ts, exported from schema.ts), _errors.ts and
 * _clean.ts, the plain words (app/problems.ts), the Problems page (app/api/problems.ts mounted at /problems, its page in
 * the menu for admins), 'appErrors' in ADMIN_ONLY, and in files as crmrails wrote them: slow queries and
 * outsideTransaction in app/db/client.ts, errorWatch in app/api/index.ts, a failed migration and crashes in server.ts.
 * A file changed by hand is listed in byHand with the lines to add. Returns { changed, byHand, migrate }.
 */
export function ensureErrorLog(root) {
  const out = { changed: [], byHand: [], migrate: false }
  const has = (rel) => existsSync(join(root, rel))
  const need = ['app/api/index.ts', 'app/i18n.ts', 'app/ui/pages.ts', 'app/rights.ts', 'app/db/schema.ts', 'app/db/client.ts', 'app/api/_notify.ts', 'app/api/_validate.ts', 'server.ts']
  if (has('app/api/_errors.ts') || need.some((rel) => !has(rel))) return out
  // app/api/_errors.ts reads LOCALE (app/i18n.ts of 0.8, ensureI18n) and the client's query watch.
  if (!/^export const LOCALE\b/m.test(readFileSync(join(root, 'app', 'i18n.ts'), 'utf8'))) return out
  const postgres = loadConfig(root).db === 'postgres'
  const client = join(root, 'app', 'db', 'client.ts')
  const clientText = readFileSync(client, 'utf8')
  if (!/export const queryWatch\b/.test(clientText) || !/export const outsideTransaction\b/.test(clientText)) {
    const legacy = readFileSync(join(FRAMEWORK_ROOT, 'src', 'lib', 'legacy', postgres ? 'client.postgres.ts' : 'client.sqlite.ts'), 'utf8')
    if (clientText !== legacy) {
      out.byHand.push(`app/db/client.ts: add queryWatch and outsideTransaction as in ${join(postgres ? join(TEMPLATE_DIR, '..', 'postgres') : TEMPLATE_DIR, 'app', 'db', 'client.ts')} (app/api/_errors.ts imports them), then run bunx crmrails upgrade again for the error log`)
      return out
    }
    copyFileSync(join(postgres ? join(TEMPLATE_DIR, '..', 'postgres') : TEMPLATE_DIR, 'app', 'db', 'client.ts'), client)
    out.changed.push('app/db/client.ts (slow queries, outsideTransaction)')
  }
  out.changed.push(...ensureTemplateFiles(root, ERROR_LOG_FILES.filter((rel) => rel !== 'deploy/errors.ts' || has('deploy'))))
  const at = (file, marker, line, byHand) => {
    try {
      if (insertAtMarker(root, { file, marker, line })) return true
    } catch {
      out.byHand.push(`${file}: ${byHand ?? line}`)
    }
    return false
  }
  if (at('app/db/schema.ts', 'schema', "export * from './errors'")) {
    out.changed.push('app/db/schema.ts (the table errors)')
    out.migrate = true
  }
  // app/api/index.ts: every request through errorWatch, the Problems router mounted.
  const indexFile = join(root, 'app', 'api', 'index.ts')
  const watchLine = "  // Unhandled errors (500) and slow requests go to the error log (app/api/_errors.ts, the Problems page).\n  .use('*', errorWatch)\n"
  let index = readFileSync(indexFile, 'utf8')
  if (!index.includes('errorWatch')) {
    if (index.includes("  .basePath('/api')\n") && index.includes('// crmrails:imports')) {
      index = index.replace("  .basePath('/api')\n", `  .basePath('/api')\n${watchLine}`).replace('// crmrails:imports', "import { errorWatch } from './_errors'\n// crmrails:imports")
      writeFileSync(indexFile, index)
      out.changed.push('app/api/index.ts (errorWatch)')
    } else out.byHand.push("app/api/index.ts: import { errorWatch } from './_errors' and .use('*', errorWatch) right after .basePath('/api')")
  }
  const mounted = [at('app/api/index.ts', 'imports', "import { problemRoutes } from './problems'"), at('app/api/index.ts', 'routes', ".route('/problems', problemRoutes)")]
  if (mounted.some(Boolean) && !out.changed.includes('app/api/index.ts (errorWatch)')) out.changed.push('app/api/index.ts')
  // The Problems page, after Changes (or Team) in the menu.
  const pagesFile = join(root, 'app', 'ui', 'pages.ts')
  const entry = "  { path: '/problems', title: t('Problems'), component: Problems, role: 'admin', icon: 'triangle-alert' },"
  let pages = readFileSync(pagesFile, 'utf8')
  if (!pages.includes("path: '/problems'")) {
    const lines = pages.split('\n')
    const after = lines.find((l) => /\{\s*path:\s*'\/changes'/.test(l)) ?? lines.find((l) => /\{\s*path:\s*'\/team'/.test(l))
    if (after && pages.includes('// crmrails:page-imports')) {
      pages = pages.replace(`${after}\n`, `${after}\n${entry}\n`).replace('// crmrails:page-imports', "import { Problems } from './pages/Problems'\n// crmrails:page-imports")
      writeFileSync(pagesFile, pages)
      out.changed.push('app/ui/pages.ts')
    } else out.byHand.push(`app/ui/pages.ts: import { Problems } from './pages/Problems' and the entry ${entry.trim()}`)
  }
  adminOnly(root, 'appErrors', out)
  // server.ts: a failed migration is recorded before the start stops; watchErrors (slow queries, crashes, the owner's message).
  const serverFile = join(root, 'server.ts')
  let server = readFileSync(serverFile, 'utf8')
  if (!server.includes('watchErrors')) {
    const fresh = readFileSync(join(TEMPLATE_DIR, 'server.ts'), 'utf8')
    const start = fresh.slice(fresh.indexOf('try {\n  await runMigrations()'), fresh.indexOf('watchErrors()\n') + 'watchErrors()\n'.length)
    if (/^await runMigrations\(\)\n/m.test(server) && server.includes('// crmrails:server-imports')) {
      server = server.replace(/^await runMigrations\(\)\n/m, start).replace('// crmrails:server-imports', "import { recordError, watchErrors } from './app/api/_errors'\n" + (/\blogError\b[^\n]*_clean/.test(server) ? '' : "import { logError } from './app/api/_clean'\n") + '// crmrails:server-imports')
      writeFileSync(serverFile, server)
      out.changed.push('server.ts (a failed migration recorded, watchErrors)')
    } else out.byHand.push(`server.ts: import { recordError, watchErrors } from './app/api/_errors' and { logError } from './app/api/_clean'; run the migrations as ${join(TEMPLATE_DIR, 'server.ts')} does (recordError, then exit 1) and call watchErrors() after them`)
  }
  const envFile = join(root, '.env.example')
  if (existsSync(envFile) && !readFileSync(envFile, 'utf8').includes('PROBLEMS_TO')) {
    const tpl = readFileSync(join(TEMPLATE_DIR, '.env.example'), 'utf8')
    const block = tpl.slice(tpl.indexOf(ENV_PROBLEMS), tpl.indexOf('\n\n', tpl.indexOf(ENV_PROBLEMS)) + 1)
    writeFileSync(envFile, `${readFileSync(envFile, 'utf8').trimEnd()}\n\n${block}`)
    out.changed.push('.env.example (PROBLEMS_TO, PROBLEMS_QUIET, SLOW_REQUEST_MS, SLOW_QUERY_MS, ERRORS_KEEP_DAYS)')
  }
  ensureTexts(root, PROBLEMS_TEXTS)
  return out
}

// ---- errors in the console (crmrails 0.10): printed cleaned, as the error log keeps them (app/api/_clean.ts) ----
const CLEAN_LOGS = [
  { rel: 'app/api/index.ts', from: './_clean', lines: [['  console.error(err)\n', "  // The console is the platform's log: the error is printed cleaned (no e-mail, phone or secret; app/api/_clean.ts).\n  logError(`[api] ${c.req.method} ${c.req.routePath} failed:`, err)\n"]] },
  { rel: 'app/jobs/_scheduler.ts', from: '../api/_clean', lines: [
    ['console.error(`[jobs] ${job.name} failed for ${slot.toISOString()}:`, e)', 'logError(`[jobs] ${job.name} failed for ${slot.toISOString()}:`, e)'],
    ['console.error(`[jobs] reminder ${reminder.name} failed:`, e)', 'logError(`[jobs] reminder ${reminder.name} failed:`, e)'],
  ] },
  { rel: 'app/jobs/index.ts', from: '../api/_clean', lines: [["console.error('[jobs] the scheduler tick failed:', e)", "logError('[jobs] the scheduler tick failed:', e)"]] },
  { rel: 'app/api/pay.ts', from: './_clean', lines: [['console.error(`[pay] ${name} webhook:`, e)', 'logError(`[pay] ${name} webhook:`, e)']] },
  { rel: 'app/api/_errors.ts', from: './_clean', lines: ['could not record a problem:', 'could not tell the owner:', 'a background task failed:', 'the app stopped on an error:'].map((w) => [`console.error('[errors] ${w}', e)`, `logError('[errors] ${w}', e)`]) },
  { rel: 'app/api/_events.ts', from: './_clean', lines: [['    console.error(`activity log: ${(e as Error).message}`)\n', "    logError('[activity] could not write the log:', e)\n"]] },
]
const QUIET_MAIL = [
  ['app/api/_mail.ts', "    if (process.env.NODE_ENV !== 'test') console.log(`[mail] not sent (MAIL_PROVIDER is not set): to ${mail.to} — ${mail.subject}`)\n", "    // In production the console is the platform's log: the message's number only, never its address or subject.\n    if (process.env.NODE_ENV === 'production') console.log(`[mail] message ${row.id} not sent: MAIL_PROVIDER is not set`)\n    else if (process.env.NODE_ENV !== 'test') console.log(`[mail] not sent (MAIL_PROVIDER is not set): to ${mail.to} — ${mail.subject}`)\n"],
  ['app/api/_mail.ts', "    if (process.env.NODE_ENV !== 'test') console.log(`[${message.channel}] not sent (no provider set): to ${message.to} — ${message.subject || message.text.slice(0, 60)}`)\n", "    // In production the console is the platform's log: the message's number only, never its address or text.\n    if (process.env.NODE_ENV === 'production') console.log(`[${message.channel}] message ${row.id} not sent: no provider set`)\n    else if (process.env.NODE_ENV !== 'test') console.log(`[${message.channel}] not sent (no provider set): to ${message.to} — ${message.subject || message.text.slice(0, 60)}`)\n"],
]

/**
 * An app made before 0.10 printed raw errors to the console, which is the platform's log (fly logs, journalctl): with the
 * e-mails, phones and secret values they failed on. app/api/_clean.ts is added, and each place that prints an error as
 * crmrails wrote it prints it through logError; a place changed by hand is listed. Returns { changed, byHand }.
 */
export function ensureCleanLogs(root) {
  const changed = []
  const byHand = []
  if (!existsSync(join(root, 'app', 'api')) || !existsSync(join(root, 'server.ts'))) return { changed, byHand }
  changed.push(...ensureTemplateFiles(root, ['app/api/_clean.ts']))
  for (const { rel, from, lines } of CLEAN_LOGS) {
    const path = join(root, rel)
    if (!existsSync(path)) continue
    let text = readFileSync(path, 'utf8')
    const before = text
    for (const [old, now] of lines) text = text.split(old).join(now)
    if (text !== before && !/\blogError\b[^\n]*from '[^']*_clean'/.test(text)) {
      // after the last import line at the top of the file
      const imports = [...text.matchAll(/^import [^\n]*\n/gm)]
      const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length : 0
      text = text.slice(0, at) + `import { logError } from '${from}'\n` + text.slice(at)
    }
    if (text !== before) {
      writeFileSync(path, text)
      changed.push(`${rel} (errors printed cleaned)`)
    }
    if (/console\.(error|warn|log)\([^\n]*\b(e|err|error)\)/.test(text)) byHand.push(`${rel}: print errors with logError (app/api/_clean.ts) instead of console.error(e): the console is the platform's log, and a raw error carries the data it failed on`)
  }
  for (const [rel, old, now] of QUIET_MAIL) {
    const path = join(root, rel)
    const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (text.includes(old)) {
      writeFileSync(path, text.replace(old, now))
      changed.push(`${rel} (no address in the production console)`)
    }
  }
  return { changed, byHand }
}

// ---- days and times (crmrails 0.10): date fields without a time zone, times in APP_TZ, lists reload after an action ----
/** The pieces of kit.tsx crmrails 0.9 wrote (src/lib/legacy/kit-0.9.tsx): queries, input, times. */
function legacyKit() {
  const text = readFileSync(join(FRAMEWORK_ROOT, 'src', 'lib', 'legacy', 'kit-0.9.tsx'), 'utf8')
  const part = (name) => text.split(`// ---- ${name} ----\n`)[1].split('// ---- ')[0]
  return { queries: part('queries'), input: part('input'), times: part('times') }
}
/** The same pieces of today's template kit.tsx. */
function templateKit() {
  const kit = readFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'kit.tsx'), 'utf8')
  const between = (from, to) => kit.slice(kit.indexOf(from), kit.indexOf(to, kit.indexOf(from)))
  return {
    queries: between('/** What useQuery reloads after an action', '/**\n * primary: the one main action'),
    input: between('/** A text field; type="date"', 'export function Select('),
    times: between('// ---- days and times ----', '/** A stored file:'),
  }
}

/**
 * An app made before 0.10: in app/ui/kit.tsx, date fields shown as their own day whatever the viewer's time zone, times
 * shown and entered in APP_TZ, date inputs in the app's own format (DayInput), every list and record reloaded after an
 * action (changed()); main.tsx reads APP_TZ from /api/health, which answers it; the crm calendar places moments in APP_TZ;
 * app/api/_events.ts for the Activity log. Only pieces as crmrails wrote them are replaced. Returns { changed, byHand }.
 */
export function ensureDates(root) {
  const out = { changed: [], byHand: [] }
  const ui = join(root, 'app', 'ui')
  const kitPath = join(ui, 'kit.tsx')
  if (!existsSync(kitPath)) return out
  if (existsSync(join(root, 'app', 'api', '_guard.ts'))) out.changed.push(...ensureTemplateFiles(root, ['app/api/_events.ts']))
  ensureActivityLines(root, out)
  ensureActivityReader(root, out)
  let kit = readFileSync(kitPath, 'utf8')
  if (!kit.includes('export function DayInput(')) {
    const was = legacyKit()
    const now = templateKit()
    const done = []
    for (const [name, what] of [['times', 'dates and times'], ['input', 'date inputs'], ['queries', 'reload after an action']]) {
      if (kit.includes(was[name])) {
        kit = kit.replace(was[name], now[name])
        done.push(what)
      } else out.byHand.push(`app/ui/kit.tsx: ${what} were changed by hand; take ${name === 'times' ? 'the "days and times" section (date, dateTime, toLocalInput, fromLocalInput, DayInput)' : name === 'input' ? 'Input (type="date" → DayInput)' : 'useQuery, useAction and changed()'} from a new app's kit.tsx`)
    }
    // DayInput lives in the times section: without it, Input stays as it was.
    if (done.includes('date inputs') && !done.includes('dates and times')) {
      kit = kit.replace(now.input, was.input)
      done.splice(done.indexOf('date inputs'), 1)
    }
    if (done.length) {
      if (!/\btype ChangeEvent\b/.test(kit)) kit = kit.replace(/import \{ useCallback, useEffect, useState, /, 'import { useCallback, useEffect, useState, type ChangeEvent, ')
      kit = kit.replace(/import \{([^}\n]*)\} from '\.\.\/i18n'/, (all, names) => (/\bLANG\b/.test(names) ? all : `import {${names.replace(/^ /, ' LANG, ')}} from '../i18n'`))
      writeFileSync(kitPath, kit)
      out.changed.push(`app/ui/kit.tsx (${done.join(', ')})`)
    }
  }
  const mainPath = join(ui, 'main.tsx')
  if (existsSync(mainPath) && kit.includes('export async function loadTimeZone(')) {
    const main = readFileSync(mainPath, 'utf8')
    if (main === readFileSync(join(FRAMEWORK_ROOT, 'src', 'lib', 'legacy', 'main-0.9.tsx'), 'utf8')) {
      copyFileSync(join(TEMPLATE_DIR, 'app', 'ui', 'main.tsx'), mainPath)
      out.changed.push('app/ui/main.tsx (reads APP_TZ before the first render)')
    } else if (!main.includes('loadTimeZone')) out.byHand.push("app/ui/main.tsx: render after loadTimeZone() from './kit' (void loadTimeZone().then(() => createRoot(…).render(<App />)))")
  }
  const health = join(root, 'app', 'api', 'health.ts')
  const line = "migrations: await appliedMigrations() })"
  if (existsSync(health)) {
    const text = readFileSync(health, 'utf8')
    if (text.includes(line)) {
      writeFileSync(health, text.replace(line, "migrations: await appliedMigrations(), tz: process.env.APP_TZ || undefined })"))
      out.changed.push('app/api/health.ts (answers APP_TZ)')
    } else if (!text.includes('APP_TZ')) out.byHand.push('app/api/health.ts: answer tz: process.env.APP_TZ || undefined, the time zone pages show times in')
  }
  const cal = join(ui, 'Calendar.tsx')
  if (existsSync(cal) && readFileSync(cal, 'utf8') === readFileSync(join(FRAMEWORK_ROOT, 'src', 'lib', 'legacy', 'Calendar-0.9.tsx'), 'utf8')) {
    copyFileSync(join(FRAMEWORK_ROOT, 'template', 'crm', 'app', 'ui', 'Calendar.tsx'), cal)
    out.changed.push('app/ui/Calendar.tsx (moments on their day in APP_TZ)')
  }
  if (out.changed.length) ensureTexts(root, DATE_TEXTS)
  return out
}

/**
 * GET /api/activity of an older app showed every line as written. Lines of payments, prices and the team now keep the
 * amount or e-mail in a part only some readers see (onlyFor in app/api/_events.ts), so the route renders each line for
 * the reader (forReader), knowing who wrote it. Patched where the file is as crmrails wrote it; otherwise a by-hand line.
 */
function ensureActivityReader(root, out) {
  const path = join(root, 'app', 'api', 'activity.ts')
  const events = join(root, 'app', 'api', '_events.ts')
  if (!existsSync(path) || !existsSync(events)) return
  const text = readFileSync(path, 'utf8')
  if (text.includes('forReader(c.get(\'user\'), r.summary, by)') || !text.includes('activities.summary')) return
  const why = 'parts of a line only some readers may see (an amount, an e-mail) are shown as the reader\'s rights allow'
  const want = "rows.map(({ by, ...r }) => ({ ...r, summary: forReader(c.get('user'), r.summary, by) })) with by: activities.userId in the select"
  if (!readFileSync(events, 'utf8').includes('export function forReader(')) {
    out.byHand.push(`app/api/_events.ts: take onlyFor and forReader from a new app's _events.ts, then in app/api/activity.ts answer ${want}: ${why}`)
    return
  }
  const imp = ["import { visibleTo } from './_owned'\n", "import { visibleTo } from './_crm'\n"].find((i) => text.includes(i)) // the frozen crm: ./_crm
  const sel = '        summary: activities.summary,\n'
  const rets = ['    return c.json(rows)\n', "    return c.json(rows.map((r) => ({ ...r, summary: forReader(c.get('user'), r.summary) })))\n"]
  const ret = rets.find((r) => text.split(r).length === 2)
  if (ret && text.split(sel).length === 2 && (text.includes("import { forReader } from './_events'\n") || imp)) {
    let next = (text.includes(`${sel}        by: activities.userId,\n`) ? text : text.replace(sel, `${sel}        by: activities.userId,\n`)).replace(ret, "    return c.json(rows.map(({ by, ...r }) => ({ ...r, summary: forReader(c.get('user'), r.summary, by) })))\n")
    if (!next.includes("import { forReader } from './_events'\n")) next = next.replace(imp, `${imp}import { forReader } from './_events'\n`)
    writeFileSync(path, next)
    out.changed.push('app/api/activity.ts (each line as its reader may read it)')
  } else out.byHand.push(`app/api/activity.ts: answer ${want}, forReader from './_events': ${why}`)
}

/**
 * The part of a line only some readers see, as a new app's _events.ts has it (onlyFor, forReader), added to an
 * _events.ts of an earlier 0.10 build that wrote every line in full. Returns false when the file was changed by hand.
 */
function ensureReaderHelper(root, out) {
  const path = join(root, 'app', 'api', '_events.ts')
  if (!existsSync(path)) return false
  let text = readFileSync(path, 'utf8')
  if (text.includes('export function forReader(') && text.includes('export const onlyFor =')) return true
  if (/\b(const|let|var|function)\s+(MARK|PART|GUARDED|plain|mayRead|onlyFor|forReader)\b/.test(text)) {
    out.byHand.push("app/api/_events.ts: take onlyFor and forReader (with MARK, PART, plain, GUARDED, mayRead) from a new app's _events.ts: lines with an amount or an e-mail are then shown only to readers whose rights allow it")
    return false
  }
  const tpl = readFileSync(join(TEMPLATE_DIR, 'app', 'api', '_events.ts'), 'utf8')
  const helper = tpl.slice(tpl.indexOf('// A guarded part as stored:'), tpl.indexOf('/** An amount of money'))
  const before = '/** An amount of money'
  text = text.includes(before) ? text.replace(before, `${helper}${before}`) : `${text.trimEnd()}\n\n${helper.trimEnd()}\n`
  writeFileSync(path, withImport(text, 'rightOf', './_rights'))
  out.changed.push('app/api/_events.ts (onlyFor, forReader)')
  return true
}

/** Lines of the Activity log earlier 0.10 builds wrote with the e-mail or amount in full for every reader: [file, old, new]. */
export const ACTIVITY_LINES = [
  ['app/api/users.ts', "t('Invited {name} ({email}) as {role}', { name: data.name, email: data.email, role: t(data.role) }))", "onlyFor('users', t('Invited {name} ({email}) as {role}', { name: data.name, email: data.email, role: t(data.role) }), t('Invited {name} as {role}', { name: data.name, role: t(data.role) })))"],
  ['app/api/users.ts', "t('Removed {name} ({email}) from the team', { name: removed.name, email: removed.email }))", "onlyFor('users', t('Removed {name} ({email}) from the team', { name: removed.name, email: removed.email }), t('Removed {name} from the team', { name: removed.name })))"],
  [
    'app/api/payments.ts',
    "/** The Activity line of a payment: the amount only for a role app/rights.ts does not hide it from. */\nfunction paidLine(user: SessionUser, p: { amountCents: number; currency: string; paidTable: string; paidId: number; period: string }, refunded = false) {\n  const what = paidWhat(p)\n  if (rightOf(user.role, 'payments')?.hide?.includes('amountCents')) return refunded ? t('Payment refunded for {what}', { what }) : t('Payment recorded for {what}', { what })\n  const sum = amount(p.amountCents, p.currency)\n  return refunded ? t('Payment refunded: {amount} for {what}', { amount: sum, what }) : t('Payment recorded: {amount} for {what}', { amount: sum, what })\n}\n",
    "/** The Activity line of a payment: the amount only for readers app/rights.ts lets see it (onlyFor in ./_events). */\nfunction paidLine(p: { amountCents: number; currency: string; paidTable: string; paidId: number; period: string }, refunded = false) {\n  const what = paidWhat(p)\n  const sum = amount(p.amountCents, p.currency)\n  return refunded\n    ? onlyFor('payments.amountCents', t('Payment refunded: {amount} for {what}', { amount: sum, what }), t('Payment refunded for {what}', { what }))\n    : onlyFor('payments.amountCents', t('Payment recorded: {amount} for {what}', { amount: sum, what }), t('Payment recorded for {what}', { what }))\n}\n",
  ],
  ['app/api/payments.ts', "paidLine(user, done))", 'paidLine(done))'],
  ['app/api/payments.ts', 'paidLine(user, done, true))', 'paidLine(done, true))'],
  [
    'app/api/invoices.ts',
    "      const shown = !hiddenOf(c.get('user')).line.includes('unitCents')\n      await logEvent(c.get('user'), 'invoice', doc.id, 'updated', shown ? t('Price changed on {what}: {line}, {from} → {to}', { what, line: line.description, from: amount(before.unitCents), to: amount(line.unitCents) }) : t('Price changed on {what}: {line}', { what, line: line.description }))\n",
    "      // The prices only for readers app/rights.ts lets see them (onlyFor in ./_events), whoever changed them.\n      await logEvent(c.get('user'), 'invoice', doc.id, 'updated', onlyFor('invoiceLines.unitCents', t('Price changed on {what}: {line}, {from} → {to}', { what, line: line.description, from: amount(before.unitCents), to: amount(line.unitCents) }), t('Price changed on {what}: {line}', { what, line: line.description })))\n",
  ],
  [
    'app/api/invoices.ts',
    "    // The amount only for a role that sees what was paid (app/rights.ts hide).\n    const shown = !hiddenOf(user).doc.includes('paidCents') && !rightOf(user.role, 'payments')?.hide?.includes('amountCents')\n    await logEvent(user, 'invoice', doc.id, 'updated', shown ? t('Payment recorded: {amount} for {what}', { amount: amount(paid.amountCents, paid.currency), what: doc.number }) : t('Payment recorded for {what}', { what: doc.number }))\n",
    "    // The amount only for readers who see what was paid (app/rights.ts hide), whoever recorded it.\n    await logEvent(user, 'invoice', doc.id, 'updated', onlyFor('invoices.paidCents,payments.amountCents', t('Payment recorded: {amount} for {what}', { amount: amount(paid.amountCents, paid.currency), what: doc.number }), t('Payment recorded for {what}', { what: doc.number })))\n",
  ],
]
/** Calls in the form of the earlier builds that the patch of a file must leave none of. */
const OLD_CALLS = { 'app/api/payments.ts': /\bpaidLine\(\s*user\b/ }
/** The shorter lines readers who may not see the amount or e-mail read, for the dictionary of an app not in English. */
const ACTIVITY_TEXTS = ['Invited {name} as {role}', 'Removed {name} from the team', 'Payment recorded for {what}', 'Payment refunded for {what}', 'Price changed on {what}: {line}']
/** A text of an Activity line that names an e-mail, an amount or a price; on a line without onlyFor, every reader reads it. */
const FULL_LINE = /\bt\('[^']*(\{email\}|\{amount\}|\{line\}, \{from\})/

/**
 * The Activity lines of the team (users.ts), payments (payments.ts) and invoices (invoices.ts) as earlier 0.10 builds
 * wrote them: the e-mail or amount for every reader. Where a line is as crmrails wrote it, it keeps that part for readers
 * allowed to see it (onlyFor); a file whose lines were changed by hand is named. _events.ts gets onlyFor first.
 */
function ensureActivityLines(root, out) {
  const files = [...new Set(ACTIVITY_LINES.map(([rel]) => rel))].filter((rel) => existsSync(join(root, rel)) && readFileSync(join(root, rel), 'utf8').includes('logEvent('))
  if (!files.length) return
  const helper = ensureReaderHelper(root, out)
  for (const rel of files) {
    const path = join(root, rel)
    const was = readFileSync(path, 'utf8')
    let text = was
    // All or nothing in a file: paidLine's new signature only together with every call of it.
    const lines = ACTIVITY_LINES.filter(([file]) => file === rel)
    if (helper && lines.every(([, old]) => was.split(old).length === 2)) {
      for (const [, old, now] of lines) text = text.replace(old, now)
      if (OLD_CALLS[rel]?.test(text)) text = was
      else text = withImport(text, 'onlyFor', './_events')
    }
    const named = text === was && (lines.some(([, old]) => was.includes(old)) || OLD_CALLS[rel]?.test(was))
    if (named) out.byHand.push(`${rel}: the Activity lines were changed by hand; write them as a new app's ${rel} does (onlyFor from './_events'${rel === 'app/api/payments.ts' ? '; paidLine(p, refunded) without the user, and every call of it' : ''})`)
    else if (text !== was) {
      writeFileSync(path, text)
      out.changed.push(`${rel} (amounts and e-mails in Activity only for readers allowed to see them)`)
      ensureTexts(root, ACTIVITY_TEXTS)
    }
    if (!named && text.split('\n').some((l) => FULL_LINE.test(l) && !l.includes('onlyFor('))) out.byHand.push(`${rel}: write the Activity line's e-mail or amount as onlyFor(need, full, without) from './_events' (as a new app's ${rel} does), so only readers allowed to see it read it`)
  }
}

/** The texts of DayInput, for the dictionary of an app not in English. */
export const DATE_TEXTS = ['Write a date like {example}', 'Pick a date', 'Time']

// ---- review before release (crmrails 0.10) ----
export const OLD_CLIENT_IP = `export function clientIp(c: { req: { header(name: string): string | undefined }; env: unknown }): string {
  if (process.env.TRUST_PROXY) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    if (forwarded) return forwarded
  }
  return (c.env as { ip?: string } | undefined)?.ip || 'unknown'
}`
/** clientIp as earlier 0.10 builds wrote it: forwarding headers from any caller while TRUST_PROXY is set. */
export const PROXY_CLIENT_IP = `/**
 * Caller's IP. Behind a proxy (Caddy of crmrails ship, nginx, Fly) set TRUST_PROXY=1 (ship and the Dockerfile do): on Fly
 * its Fly-Client-IP, elsewhere the LAST X-Forwarded-For entry, the one the proxy in front of the app added. The entries
 * before it are whatever the caller sent, so they never name the caller here (nor its rate limit).
 */
export function clientIp(c: { req: { header(name: string): string | undefined }; env: unknown }): string {
  if (process.env.TRUST_PROXY) {
    const fly = process.env.FLY_APP_NAME ? c.req.header('fly-client-ip')?.trim() : undefined
    if (fly) return fly
    const forwarded = c.req.header('x-forwarded-for')?.split(',').pop()?.trim()
    if (forwarded) return forwarded
  }
  return (c.env as { ip?: string } | undefined)?.ip || 'unknown'
}`
export const TIMELINE_LINES = [
  ['      .select({ id: activities.id, at: activities.createdAt, action: activities.action, summary: activities.summary, who: users.name })\n', '      .select({ id: activities.id, at: activities.createdAt, action: activities.action, summary: activities.summary, by: activities.userId, who: users.name })\n'],
  ['      ...changes.map((a) => ({ key: `a${a.id}`, kind: a.action, commentId: null, at: a.at, who: a.who, text: a.summary, removable: false })),\n', "      // Parts of a line only some readers may see (an amount, an e-mail: onlyFor in ./_events), as this reader's rights allow.\n      ...changes.map((a) => ({ key: `a${a.id}`, kind: a.action, commentId: null, at: a.at, who: a.who, text: forReader(user, a.summary, a.by), removable: false })),\n"],
]

/**
 * Fixes of the review before 0.10 for files as crmrails wrote them: clientIp of app/api/_guard.ts reads forwarding
 * headers only from a proxy the app trusts (on this machine, or listed in TRUST_PROXY; Fly-Client-IP on Fly) and takes
 * the entry that proxy added; server.ts listens on HOST when it is set; the history of a record (crmrails add comments,
 * GET /:id/timeline) shows each Activity line as its reader may read it (forReader). A file changed by hand is named.
 * Returns { changed, byHand }.
 */
export function ensureReviewFixes(root) {
  const out = { changed: [], byHand: [] }
  const guard = join(root, 'app', 'api', '_guard.ts')
  if (existsSync(guard)) {
    const text = readFileSync(guard, 'utf8')
    const old = [`/** Caller's IP. Behind a proxy (nginx, Cloudflare) set TRUST_PROXY=1 to use X-Forwarded-For. */\n${OLD_CLIENT_IP}`, OLD_CLIENT_IP, PROXY_CLIENT_IP].find((o) => text.split(o).length === 2)
    if (text.includes('inRange(peer, range)')) {
      // the fix is in already
    } else if (old && !/\bfunction (ipBits|inRange)\b/.test(text)) {
      const tpl = readFileSync(join(TEMPLATE_DIR, 'app', 'api', '_guard.ts'), 'utf8')
      const from = tpl.indexOf("/**\n * Caller's IP.")
      const now = tpl.slice(from, tpl.indexOf('\n}\n', tpl.indexOf('\nfunction inRange(', from)) + 2)
      writeFileSync(guard, text.replace(old, () => now))
      out.changed.push('app/api/_guard.ts (clientIp: forwarding headers only from a proxy the app trusts)')
    } else if (/x-forwarded-for/i.test(text)) out.byHand.push("app/api/_guard.ts: take clientIp (with ipBits and inRange) from a new app's _guard.ts: X-Forwarded-For only when the request came from a proxy on this machine or one TRUST_PROXY lists, Fly-Client-IP on Fly; anyone else could pick their own rate limit")
  }
  const server = join(root, 'server.ts')
  const serve = 'const server = Bun.serve({\n  port,\n'
  if (existsSync(server)) {
    const text = readFileSync(server, 'utf8')
    if (!text.includes('process.env.HOST') && text.split(serve).length === 2) {
      writeFileSync(server, text.replace(serve, `${serve}  // HOST=127.0.0.1 (crmrails ship with a domain): only the proxy on this machine reaches the app; unset: every address\n  ...(process.env.HOST ? { hostname: process.env.HOST } : {}),\n`))
      out.changed.push('server.ts (listens on HOST when set)')
    } else if (!text.includes('process.env.HOST')) out.byHand.push('server.ts: pass hostname: process.env.HOST to Bun.serve when it is set (crmrails ship sets HOST=127.0.0.1 with a domain, so only Caddy reaches the app)')
  }
  const api = join(root, 'app', 'api')
  for (const name of existsSync(api) ? readdirSync(api).filter((f) => f.endsWith('.ts')) : []) {
    const path = join(api, name)
    const text = readFileSync(path, 'utf8')
    if (!text.includes(".get('/:id/timeline'") || text.includes('forReader(user, a.summary')) continue
    if (TIMELINE_LINES.every(([old]) => text.split(old).length === 2) && existsSync(join(api, '_events.ts')) && readFileSync(join(api, '_events.ts'), 'utf8').includes('export function forReader(')) {
      let next = text
      for (const [old, now] of TIMELINE_LINES) next = next.replace(old, now)
      writeFileSync(path, withImport(next, 'forReader', './_events'))
      out.changed.push(`app/api/${name} (the history of a record: each Activity line as its reader may read it)`)
    } else out.byHand.push(`app/api/${name}: in GET /:id/timeline select by: activities.userId and answer text: forReader(user, a.summary, a.by) (from './_events'), so an amount or e-mail in an Activity line shows only to readers allowed to see it`)
  }
  return out
}

// ---- sessions stored hashed (crmrails 0.10): a copy of the database (a backup) no longer signs anyone in ----
/** An import of `name` from `from` at the end of the imports at the top of `text`, unless the file imports `name` already. */
function withImport(text, name, from) {
  if (new RegExp(`^import [^\\n]*\\b${name}\\b[^\\n]*$`, 'm').test(text)) return text
  const same = text.match(new RegExp(`^import \\{([^}\\n]*)\\} from '${from.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}'$`, 'm'))
  if (same) return text.replace(same[0], `import {${same[1].replace(/\s*$/, '')}, ${name} } from '${from}'`)
  const imports = [...text.matchAll(/^import [^\n]*\n/gm)]
  const at = imports.length ? imports[imports.length - 1].index + imports[imports.length - 1][0].length : 0
  return text.slice(0, at) + `import { ${name} } from '${from}'\n` + text.slice(at)
}

/**
 * Sessions of staff and of outside accounts (crmrails add accounts) kept as the cookie itself in older apps: anyone who
 * reads a backup could sign in as anyone signed in. Where the files are as crmrails wrote them, a session is stored as
 * hashToken(id) and looked up and deleted by hashToken(sid); the app's tests insert hashed rows too. Sessions that exist
 * stop working (everyone signs in again). A file changed by hand is listed in byHand. Returns { changed, byHand }.
 */
export function ensureHashedSessions(root) {
  const out = { changed: [], byHand: [] }
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null)
  const groups = []
  // Staff: _guard.ts looks up, auth.ts stores and signs out, _signin.ts ends the other sessions.
  const guard = read('app/api/_guard.ts')
  if (guard !== null && /\bsessions\.id\b/.test(guard) && !guard.includes('eq(sessions.id, hashToken(sid))')) {
    groups.push({
      what: 'staff sessions',
      edits: [
        ['app/api/_guard.ts', 'eq(sessions.id, sid)', 'eq(sessions.id, hashToken(sid))', './_signin'],
        ['app/api/auth.ts', 'await db.insert(sessions).values({ id, userId,', 'await db.insert(sessions).values({ id: hashToken(id), userId,', './_signin'],
        ['app/api/auth.ts', 'if (sid) await db.delete(sessions).where(eq(sessions.id, sid))', 'if (sid) await db.delete(sessions).where(eq(sessions.id, hashToken(sid)))', './_signin'],
      ],
      optional: [['app/api/_signin.ts', 'ne(sessions.id, keepSid)', 'ne(sessions.id, hashToken(keepSid))', null]],
      hand: "app/api/_guard.ts, auth.ts, _signin.ts: store a session as hashToken(id) (from ./_signin) in startSession and find and delete it by hashToken(sid) (userFromSession, logout, endSessions' keepSid), as a new app's files do; sessions stored as the cookie let anyone with a backup sign in",
    })
  }
  // Outside accounts: app/api/_<kind>.ts looks up and stores (its own hashToken), <kind>-auth.ts signs out.
  let kinds = []
  try {
    kinds = Object.keys(loadConfig(root).accounts ?? {})
  } catch {}
  for (const k of kinds) {
    const g = read(`app/api/_${k}.ts`)
    if (g === null || g.includes(`eq(${k}Sessions.id, hashToken(sid))`) || !/^export const hashToken\b/m.test(g)) {
      if (g !== null && !g.includes(`eq(${k}Sessions.id, hashToken(sid))`)) out.byHand.push(`app/api/_${k}.ts: store ${k} sessions as hashToken(id) and look them up by hashToken(sid), as crmrails add accounts writes it now`)
      continue
    }
    groups.push({
      what: `${k} sessions`,
      edits: [
        [`app/api/_${k}.ts`, `eq(${k}Sessions.id, sid)`, `eq(${k}Sessions.id, hashToken(sid))`, null],
        [`app/api/_${k}.ts`, `await db.insert(${k}Sessions).values({ id, accountId,`, `await db.insert(${k}Sessions).values({ id: hashToken(id), accountId,`, null],
        [`app/api/${k}-auth.ts`, `if (sid) await db.delete(${k}Sessions).where(eq(${k}Sessions.id, sid))`, `if (sid) await db.delete(${k}Sessions).where(eq(${k}Sessions.id, hashToken(sid)))`, `./_${k}`],
      ],
      optional: [],
      hand: `app/api/_${k}.ts and ${k}-auth.ts: store ${k} sessions as hashToken(id) in startSession and find and delete them by hashToken(sid), as crmrails add accounts writes them now`,
    })
  }
  for (const g of groups) {
    const texts = new Map()
    const get = (rel) => (texts.has(rel) ? texts.get(rel) : texts.set(rel, read(rel)).get(rel))
    // All or nothing: a session stored hashed but looked up raw (or the other way) would sign everyone out for good.
    if (!g.edits.every(([rel, from]) => get(rel)?.includes(from))) {
      out.byHand.push(g.hand)
      continue
    }
    for (const [rel, from, to, importFrom] of [...g.edits, ...g.optional]) {
      let text = get(rel)
      if (!text?.includes(from)) continue
      text = text.split(from).join(to)
      if (importFrom) text = withImport(text, 'hashToken', importFrom)
      texts.set(rel, text)
    }
    for (const [rel, text] of texts) {
      if (text !== null && text !== read(rel)) writeFileSync(join(root, rel), text)
    }
    out.changed.push(`${g.what} (${[...texts.keys()].join(', ')})`)
  }
  // The app's tests sign people in with a session row of their own: hashed too (best effort; check runs them).
  const testDir = join(root, 'app', 'test')
  if (out.changed.length && existsSync(testDir) && existsSync(join(root, 'app', 'api', '_signin.ts'))) {
    for (const f of readdirSync(testDir).filter((n) => n.endsWith('.ts'))) {
      const rel = `app/test/${f}`
      const text = read(rel)
      let from = '../api/_signin'
      const next = text.replace(/(\.insert\((\w*)[sS]essions\)\.values\(\{ id: )sid,/g, (_, head, kind) => {
        // an account kind's test takes hashToken from its own guard file, as add accounts writes it
        if (kind && kinds.includes(kind)) from = `../api/_${kind}`
        return `${head}hashToken(sid),`
      })
      if (next === text) continue
      writeFileSync(join(root, rel), withImport(next, 'hashToken', from))
      out.changed.push(`${rel} (its signed-in sessions)`)
    }
  }
  return out
}

// ---- notifications (crmrails 0.10): problems by the channel an admin picks, the service's id of each sent message ----
/**
 * An app with crmrails add notifications from before 0.10: the kind 'problems' (the owner's messages about the error log)
 * becomes one an admin picks a channel for (ADMIN_KINDS in app/api/_notify.ts), and the outbox keeps the service's id of a
 * sent message (providerId: Telegram's message_id). Only in files as crmrails wrote them; others get a by-hand line.
 * Returns { changed, byHand, migrate }.
 */
export function ensureNotifyKinds(root) {
  const out = { changed: [], byHand: [], migrate: false }
  const rel = (r) => join(root, r)
  const read = (r) => (existsSync(rel(r)) ? readFileSync(rel(r), 'utf8') : null)
  const notify = read('app/api/_notify.ts')
  // the e-mail-only _notify.ts of every app has no settings page, so no kinds to pick
  if (notify === null || !notify.includes('export async function saveChoices')) return out
  if (!notify.includes('ADMIN_KINDS')) {
    const fresh = readFileSync(join(TEMPLATE_DIR, '..', 'notifications', 'app', 'api', '_notify.ts'), 'utf8')
    const block = fresh.slice(fresh.indexOf('/** Kinds only admins get'), fresh.indexOf('/** Outside accounts (crmrails add accounts)'))
    const end = "  { key: 'assignment', label: t('Assigned to me') },\n]\n"
    const pieces = [end, '    kinds: KINDS(),', '  const kinds = new Set(KINDS().map((k) => k.key))']
    if (pieces.every((p) => notify.includes(p)) && /^import \{[^}]*\beq\b[^}]*\} from 'drizzle-orm'$/m.test(notify) && /^import \{[^}]*\busers\b[^}]*\} from '\.\.\/db\/schema'$/m.test(notify)) {
      writeFileSync(
        rel('app/api/_notify.ts'),
        notify.replace(end, `${end}${block.trimEnd()}\n`).replace('    kinds: KINDS(),', '    kinds: await kindsOf(p),').replace('  const kinds = new Set(KINDS().map((k) => k.key))', '  const kinds = new Set((await kindsOf(p)).map((k) => k.key))'),
      )
      addTexts(root, { known: { 'Problems in the app': 'Проблемы в приложении' } })
      out.changed.push("app/api/_notify.ts (admins pick a channel for 'problems')")
    } else out.byHand.push("app/api/_notify.ts: add ADMIN_KINDS ({ key: 'problems' }) and let an admin pick a channel for them in settingsOf and saveChoices, as in a new app (kindsOf); without it PUT /api/notify refuses 'problems'")
  }
  // providerId: the column, the delivery that keeps it, Telegram's message_id.
  const mailDb = read('app/db/mail.ts')
  const mail = read('app/api/_mail.ts')
  if (mailDb === null || mail === null || mailDb.includes('providerId')) return out
  const sentAt = mailDb.match(/^ {4}sentAt: [^\n]*\n/m)
  const type = 'send: (row: OutboxRow) => Promise<void> }'
  const deliver = "    await channel.send(row)\n    await db.update(mailOutbox).set({ status: 'sent', attempts, error: null, nextAt: null, sentAt: new Date() })"
  if (!sentAt || !mail.includes(type) || !mail.includes(deliver)) {
    out.byHand.push("app/db/mail.ts, app/api/_mail.ts: keep the service's id of a sent message as a new app does (providerId: text('provider_id'), returned by Channel.send and stored when the row is sent)")
    return out
  }
  writeFileSync(rel('app/db/mail.ts'), mailDb.replace(sentAt[0], `${sentAt[0]}    // The service's own id of the sent message (Telegram's message_id), for questions to its support.\n    providerId: text('provider_id'),\n`))
  writeFileSync(rel('app/api/_mail.ts'), mail.replace(type, 'send: (row: OutboxRow) => Promise<string | void> }').replace(deliver, "    const providerId = await channel.send(row)\n    await db.update(mailOutbox).set({ status: 'sent', attempts, error: null, nextAt: null, sentAt: new Date(), providerId: providerId || null })"))
  out.changed.push('app/db/mail.ts, app/api/_mail.ts (the id the service gives a sent message)')
  out.migrate = true
  const tg = read('app/api/_telegram.ts')
  const sent = '    if (res.ok) return\n'
  if (tg?.includes(sent)) {
    writeFileSync(rel('app/api/_telegram.ts'), tg.replace(sent, "    // Telegram's id of the message, kept in the outbox row (providerId) for questions to its support.\n    if (res.ok) return String(((await res.json().catch(() => null)) as { result?: { message_id?: number } } | null)?.result?.message_id ?? '')\n"))
    out.changed.push("app/api/_telegram.ts (keeps Telegram's message_id)")
  }
  const ob = read('app/api/outbox.ts')
  if (ob?.includes('  sentAt: mailOutbox.sentAt,\n}')) writeFileSync(rel('app/api/outbox.ts'), ob.replace('  sentAt: mailOutbox.sentAt,\n}', "  sentAt: mailOutbox.sentAt,\n  // the service's id of a sent message (Telegram's message_id), for its support\n  providerId: mailOutbox.providerId,\n}"))
  return out
}

// ---- first look (crmrails 0.10): the home summary, forms that open where the person is, tables on a phone ----
const BEFORE_010 = join(FRAMEWORK_ROOT, 'src', 'theme', 'before-0.10')

/** `/** … *\/ export function Name…` up to its closing brace at the start of a line, with the comment above it. */
function blockOf(text, name) {
  const at = text.search(new RegExp(`\\nexport function ${name}[(<]`))
  if (at < 0) return null
  const end = text.indexOf('\n}\n', at)
  if (end < 0) return null
  const comment = text.lastIndexOf('\n/**', at)
  const start = comment >= 0 && !text.slice(comment, at).includes('\n}\n') && text.slice(comment, at).trimEnd().endsWith('*/') ? comment : at
  return text.slice(start + 1, end + 3)
}

/** Texts of the 0.10 pages and blocks (their Russian is in template/base/app/locales/ru.ts). */
export const FIRST_LOOK_RU = ['New {thing}', 'What needs you today, and your sections.', 'Sections', 'Menu', 'Filter: {field}', 'Filtered by: {names}', 'Reset filters', 'Fill this in', 'Enter an e-mail address, like name@example.com', 'Enter a number', 'Check this value', '{what} not found or not yours', 'Added: {name}', 'Open', 'Phone code at sign-in', 'Even with your password, nobody can sign in without the code from your phone.', 'Close']

/**
 * An app made before 0.10: the home page with its card markers, the account and team pages, the kit's Table (cards on a
 * phone, the row just added) and the shell (a Menu button with its word) where the app's copies are as crmrails 0.9 wrote
 * them; the blocks pages of 0.10 use (valueLabel, FormCard, FiltersOn, SummaryCard, invalidFields) where missing; the
 * stylesheet; "not found or not yours" in app/i18n.ts. Returns { changed, byHand }.
 */
export function ensureFirstLook(root) {
  const out = { changed: [], byHand: [] }
  const ui = join(root, 'app', 'ui')
  if (!existsSync(join(ui, 'kit.tsx')) || !existsSync(join(ui, 'blocks.tsx'))) return out
  const now = (rel) => readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
  const was = (rel) => readFileSync(join(BEFORE_010, rel), 'utf8')
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null)

  // Whole pages, untouched since 0.9. The home page needs pageOpens and the Rights type of app/rights.ts.
  const rights = read('app/rights.ts') ?? ''
  for (const rel of ['app/ui/pages/Home.tsx', 'app/ui/pages/Account.tsx', 'app/ui/pages/Team.tsx']) {
    const mine = read(rel)
    if (mine === null || mine !== was(rel) || mine === now(rel)) continue
    if (rel.endsWith('Home.tsx') && !(/export function pageOpens\b/.test(rights) && /export type Rights\b/.test(rights))) continue
    // A new app's Team page changes roles through PATCH /api/users/:id; an older app without that route keeps its badge,
    // with the 0.10 words only.
    if (rel.endsWith('Team.tsx') && !/\.patch\('\/:id'/.test(read('app/api/users.ts') ?? '')) {
      const words = [
        ['useQuery } from', 'useQuery, valueLabel } from'],
        ['>{t(u.role)}</Badge>', '>{valueLabel(u.role)}</Badge>'],
        ["t('Two-factor sign-in')", "t('Phone code at sign-in')"],
        ['label: t(r) }', 'label: valueLabel(r) }'],
        ['render: (i) => t(i.role) }', 'render: (i) => valueLabel(i.role) }'],
      ]
      writeFileSync(join(root, rel), words.reduce((text, [a, b]) => text.split(a).join(b), mine))
      out.changed.push(`${rel} (the 0.10 words)`)
      continue
    }
    writeFileSync(join(root, rel), now(rel))
    out.changed.push(rel)
  }

  // blocks.tsx: the new blocks where missing; the shell, if untouched.
  let blocks = read('app/ui/blocks.tsx')
  const added = []
  for (const name of ['valueLabel', 'FormCard', 'FiltersOn', 'SummaryCard']) {
    if (new RegExp(`export function ${name}\\b`).test(blocks)) continue
    blocks = `${blocks.trimEnd()}\n\n${blockOf(now('app/ui/blocks.tsx'), name)}`
    added.push(name)
  }
  const shell = blockOf(blocks, 'AppShell')
  if (shell && shell === blockOf(was('app/ui/blocks.tsx'), 'AppShell')) {
    blocks = blocks.replace(shell, blockOf(now('app/ui/blocks.tsx'), 'AppShell'))
    added.push('AppShell (a Menu button with its word)')
  }
  if (added.length) {
    writeFileSync(join(ui, 'blocks.tsx'), blocks)
    out.changed.push(`app/ui/blocks.tsx (${added.join(', ')})`)
  }

  // kit.tsx: invalidFields where missing; the Table, if untouched.
  let kit = read('app/ui/kit.tsx')
  const kitAdded = []
  const table = blockOf(kit, 'Table')
  if (table && table === blockOf(was('app/ui/kit.tsx'), 'Table')) {
    kit = kit.replace(table, blockOf(now('app/ui/kit.tsx'), 'Table'))
    kitAdded.push('Table: cards on a phone, highlight')
  } else if (table && !table.includes('highlight')) out.byHand.push("app/ui/kit.tsx: the Table was changed by the app; give it highlight and data-label on each cell as a new app's Table has, or pages of 0.10 do not compile")
  if (!/export function invalidFields\b/.test(kit)) {
    kit = `${kit.trimEnd()}\n\n${blockOf(now('app/ui/kit.tsx'), 'invalidFields')}`
    kitAdded.push('invalidFields')
  }
  if (kitAdded.length) {
    writeFileSync(join(ui, 'kit.tsx'), kit)
    out.changed.push(`app/ui/kit.tsx (${kitAdded.join(', ')})`)
  }

  // The stylesheet is crmrails's own (the app's rules are in styles.css): written again with the 0.10 rules.
  const css = read('app/ui/crmrails.css')
  if (css !== null && !css.includes('cr-table--cards')) {
    writeFileSync(join(ui, 'crmrails.css'), frameworkCss())
    out.changed.push('app/ui/crmrails.css')
  }

  // app/i18n.ts: a 404 says the row may be someone else's.
  const i18n = read('app/i18n.ts')
  const oldMissing = "  if (missing) return t('{what} not found', { what: t(missing[1]) })\n"
  if (i18n?.includes(oldMissing)) {
    const tpl = now('app/i18n.ts')
    const from = tpl.indexOf('  // A row of someone else is "not found" too')
    const to = tpl.indexOf('  const exists = ', from)
    writeFileSync(join(root, 'app', 'i18n.ts'), i18n.replace(oldMissing, tpl.slice(from, to)))
    out.changed.push('app/i18n.ts (not found or not yours)')
  }
  const texts = ensureTexts(root, FIRST_LOOK_RU)
  if (texts.length) out.changed.push(`${localeFile(appLang(root))} (${texts.length} texts)`)
  return out
}

// ---- generated-code fixes before 0.10 (a journey of three apps): moves under another person's row, the payments router,
// staff of bookings with no row of their own, the first admin of a deployed app, My account for every role ----

/** Texts of these fixes (Russian in template/base/app/locales/ru.ts). */
export const GEN_FIX_TEXTS = ['Setup code', 'Shown when the app was put online (SETUP_CODE in .env.production).', 'the setup code is wrong']

const DENY_HAND = "throw new HTTPException(403, { message: 'your role may not hand rows to another person' })"
const OLD_ME = "    return c.json({ user, needsSetup: total === 0 })\n"
const NEW_ME = "    return c.json({ user, needsSetup: total === 0, setupCode: total === 0 && !!process.env.SETUP_CODE })\n"
const OLD_SETUP = `  // Only works while there are no users: creates the first admin.
  .post('/setup', rateLimit({ max: 10, windowSec: 600 }), body(credentials.extend({ name: z.string().min(1) })), async (c) => {
    const [{ total }] = await db.select({ total: count() }).from(users)
    if (total > 0) throw new HTTPException(403, { message: 'already set up; ask an admin to add you' })
`
const NEW_SETUP = `  // Only works while there are no users: creates the first admin. On a server, with the setup code ship printed.
  .post('/setup', rateLimit({ max: 10, windowSec: 600 }), body(credentials.extend({ name: z.string().min(1), setupCode: z.string().max(200).optional() })), async (c) => {
    const [{ total }] = await db.select({ total: count() }).from(users)
    if (total > 0) throw new HTTPException(403, { message: 'already set up; ask an admin to add you' })
    if (!setupCodeOk(c.req.valid('json').setupCode)) throw new HTTPException(403, { message: 'the setup code is wrong' })
`
const APP_SETUP = [
  ['  if (!me.data.user) return <SignIn setup={me.data.needsSetup} onDone={me.reload} />', '  if (!me.data.user) return <SignIn setup={me.data.needsSetup} setupCode={me.data.setupCode} onDone={me.reload} />'],
  [
    "function SignIn({ setup, onDone }: { setup: boolean; onDone: () => void }) {\n  const [form, setForm] = useState({ name: '', email: '', password: '', code: '' })\n",
    "function SignIn({ setup, setupCode, onDone }: { setup: boolean; setupCode?: boolean; onDone: () => void }) {\n  // The setup code of a server comes in the link crmrails ship prints (#/?setup=…), or is typed in.\n  const [form, setForm] = useState({ name: '', email: '', password: '', code: '', setupCode: new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('setup') ?? '' })\n",
  ],
  [
    "          {setup && (\n            <Field label={t('Name')}>\n",
    "          {setup && setupCode && (\n            <Field label={t('Setup code')} help={t('Shown when the app was put online (SETUP_CODE in .env.production).')}>\n              <Input value={form.setupCode} onChange={set('setupCode')} autoComplete=\"off\" required />\n            </Field>\n          )}\n          {setup && (\n            <Field label={t('Name')}>\n",
  ],
]
const OLD_PAGE_OPENS = "  return !table || !!(rights?.[table] ?? rights?.['*'])?.can.includes('read')\n"

/**
 * Generated code of earlier versions, where it is as crmrails wrote it: a PATCH that moves a row under another person's row
 * (its owner follows the link) needs reassign; the payments router answers through allow('payments'); a person of a
 * booking's staff whose account no resource links to works on every booking only with rows: 'all' on it; the first admin
 * of a deployed app needs the setup code ship prints (SETUP_CODE); My account opens for every role. Returns { changed, byHand }.
 */
export function ensureGenFixes(root) {
  const out = { changed: [], byHand: [] }
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null)
  const save = (rel, text, what) => {
    writeFileSync(join(root, rel), text)
    out.changed.push(`${rel} (${what})`)
  }
  let config = {}
  try {
    config = loadConfig(root)
  } catch {}

  // A: rows that take their owner from a link (ownerOf<Parent>): a move to another person's parent hands the row over.
  const moved = /^ {4}\/\/ Moved to another ([^\n:]*): it now belongs to that \1's owner\.\n {4}const owner = data\.(\w+) === undefined \? \{\} : \{ ownerId: await (\w+)\(user, data\.\2\) \}\n/m
  for (const [T, e] of Object.entries(config.entities ?? {})) {
    if (e.shared || !e.ownerFrom) continue
    const rel = `app/api/${T}.ts`
    const text = read(rel)
    const m = text && moved.exec(text)
    if (!m) continue
    const patchAt = text.lastIndexOf(".patch('/:id'", m.index)
    if (patchAt < 0 || !/const \[before\] = await db\.select\(\)\.from\(\w+\)\.where\(visibleRow\(user, id\)\)/.test(text.slice(patchAt, m.index)) || !text.includes("from 'hono/http-exception'")) {
      out.byHand.push(`${rel}: in PATCH /:id, after the owner is taken from the new ${m[1]}, answer 403 when handsOver(user, '${T}', { ...data, ...owner }, before) && !can(user, '${T}', 'reassign') (from ./_rights): a move under another person's ${m[1]} hands the row to them`)
      continue
    }
    const now = `    // Moved to another ${m[1]}: it now belongs to that ${m[1]}'s owner; a move that hands it to another person needs reassign.\n    const owner = data.${m[2]} === undefined ? {} : { ownerId: await ${m[3]}(user, data.${m[2]}) }\n    if (handsOver(user, '${T}', { ...data, ...owner }, before) && !can(user, '${T}', 'reassign')) ${DENY_HAND}\n`
    save(rel, withImport(withImport(text.replace(m[0], now), 'can', './_rights'), 'handsOver', './_rights'), `a move under another person's ${m[1]} needs reassign`)
  }

  // E: the same on POST: a new row under another person's parent (a role that sees every parent) is handed to that person.
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  for (const [T, e] of Object.entries(config.entities ?? {})) {
    if (e.shared) continue
    const rel = `app/api/${T}.ts`
    const text = read(rel)
    if (!text || text.includes(`handsOver(user, '${T}', { ...data, ownerId })`) || !text.includes('    const ownerId = await ownerOf')) continue
    const pre = `    if (handsOver(user, '${T}', data) && !can(user, '${T}', 'reassign')) ${DENY_HAND}\n`
    const posted = new RegExp(`^(${esc(pre)})? {4}const ownerId = await (ownerOf(\\w+))\\(user, data\\.\\w+\\)\\n`, 'm')
    const m = posted.exec(text)
    const postAt = m ? text.lastIndexOf(".post('/', ", m.index) : -1
    const singular = (e.singular ?? T).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    if (!m || postAt < 0 || /\n {2}\.\w+\(/.test(text.slice(postAt + 1, m.index)) || !text.includes("from 'hono/http-exception'")) {
      out.byHand.push(`${rel}: in POST /, after the owner is taken from the parent (ownerOf…), answer 403 when handsOver(user, '${T}', { ...data, ownerId }) && !can(user, '${T}', 'reassign') (from ./_rights): a new ${singular} under another person's parent is handed to them`)
      continue
    }
    const parent = m[3].replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    const line = m[0].slice((m[1] ?? '').length)
    const now = `${line}    // Under another person's ${parent}, the new ${singular} is that person's: handing it over needs reassign (admins have it).\n    if (handsOver(user, '${T}', { ...data, ownerId }) && !can(user, '${T}', 'reassign')) ${DENY_HAND}\n`
    save(rel, withImport(withImport(text.slice(0, m.index) + now + text.slice(m.index + m[0].length), 'can', './_rights'), 'handsOver', './_rights'), `a new row under another person's ${parent} needs reassign`)
  }

  // B: the payments router of crmrails add payments, through allow('payments').
  const pay = read('app/api/payments.ts')
  const bare = "export const paymentRoutes = new Hono<Env>()\n  .use('*', requireUser)\n"
  // Only on a payments.ts of 0.9.2 or later (the earlier upgrade of payments did its part, or named it by hand).
  if (pay?.includes(bare) && pay.includes('function rowGone(') && !pay.includes("allow('payments')")) {
    const next = pay.replace(bare, "export const paymentRoutes = new Hono<Env>()\n  // app/rights.ts: a role without payments (or with read only) gets 403 on what it may not do: charge, pay, mark paid.\n  .use('*', requireUser, allow('payments'))\n")
    save('app/api/payments.ts', next.includes("import { rightOf } from './_rights'\n") ? next.replace("import { rightOf } from './_rights'\n", "import { allow, rightOf } from './_rights'\n") : withImport(next, 'allow', './_rights'), "allow('payments'): roles without payments rights may not charge")
  } else if (pay?.includes('export const paymentRoutes') && !pay.includes("allow('payments')")) out.byHand.push("app/api/payments.ts: start the router with .use('*', requireUser, allow('payments')) from ./_rights, so a role without payments in app/rights.ts may not charge, pay or mark paid")

  // C: ownRows of add booking: no resource linked to the person = every booking only for rows: 'all' (the front desk).
  for (const [B, b] of Object.entries(config.bookings ?? {})) {
    const rel = `app/api/_${B}.ts`
    const text = read(rel)
    if (!text || text.includes(`rightOf(user.role, '${B}')`)) continue
    const R = b.resource
    const desk = `rightOf(user.role, '${B}')?.rows === 'all' ? null : []`
    const linked = b.userField && `  const mine = await db.select({ id: ${R}.id }).from(${R}).where(eq(${R}.${b.userField}, user.id))\n  return mine.length ? mine.map((r) => r.id) : null\n}`
    const unlinked = new RegExp(`  // ([^\\n]*) have no link to accounts: everyone signed in works on every one\\. With a user:ref:users field on ${R}:\\n  //   if \\(user\\.role === 'admin'\\) return null\\n  //   const mine = ([^\\n]*)\\n  //   return mine\\.length \\? mine\\.map\\(\\(r\\) => r\\.id\\) : null\\n  return null\\n\\}`)
    const one = (singular) => `No ${singular} links to this account: a role with rows: 'all' on ${B} in app/rights.ts (the front desk) works on every one, any other on none.`
    let next = null
    if (linked && text.split(linked).length === 2) {
      const singular = config.entities?.[R]?.singular?.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase() ?? R
      next = text.replace(linked, `  const mine = await db.select({ id: ${R}.id }).from(${R}).where(eq(${R}.${b.userField}, user.id))\n  if (mine.length) return mine.map((r) => r.id)\n  // ${one(singular)}\n  return ${desk}\n}`)
    } else if (!b.userField && unlinked.test(text)) {
      next = text.replace(unlinked, (_, name, mine) => `  // ${name} have no link to accounts: a role with rows: 'all' on ${B} in app/rights.ts (the front desk) works on every\n  // one, any other on none. With a user:ref:users field on ${R}, each linked person gets their own:\n  //   const mine = ${mine}\n  //   if (mine.length) return mine.map((r) => r.id)\n  return ${desk}\n}`)
    }
    if (!next) {
      out.byHand.push(`${rel}: in ownRows, a person whose account no ${R} row links to works on every booking only when app/rights.ts gives their role rows: 'all' on ${B} (the front desk); answer [] for any other role (rightOf(user.role, '${B}') from ./_rights)`)
      continue
    }
    next = next.replace(/null = every one \(admins, and the front desk( — everyone whose account no ([^)]*) links to)?\)\./, (_, x, who) => `null = every one (admins, and the front desk: rows: 'all' on ${B} in app/rights.ts${who ? `, whose account no ${who} links to` : ''}).`)
    const owned = "import { notFound } from './_owned'\n"
    next = !/^import [^\n]*\brightOf\b/m.test(next) && next.includes(owned) ? next.replace(owned, `${owned}import { rightOf } from './_rights'\n`) : withImport(next, 'rightOf', './_rights')
    save(rel, next, `a person with no ${R} row of their own works on every booking only with rows: 'all'`)
  }

  // D: the first admin of a deployed app needs SETUP_CODE (crmrails ship writes and prints it). Server and page together.
  const auth = read('app/api/auth.ts')
  const app = read('app/ui/App.tsx')
  if (auth?.includes(OLD_SETUP) && !auth.includes('setupCodeOk(')) {
    const tpl = readFileSync(join(TEMPLATE_DIR, 'app', 'api', 'auth.ts'), 'utf8')
    const fnAt = tpl.indexOf('/**\n * SETUP_CODE')
    const fn = tpl.slice(fnAt, tpl.indexOf('\n}\n', fnAt) + 3)
    const anchor = 'const password = z.string()'
    // App.tsx may have the field already (ensureTheme writes a new app's App.tsx over an untouched earlier one).
    if (auth.includes(OLD_ME) && auth.includes(anchor) && app && APP_SETUP.every(([a, b]) => app.includes(a) || app.includes(b))) {
      const next = auth.replace('  // Current user, and whether the app still needs its first (admin) account.\n', '  // Current user, and whether the app still needs its first (admin) account (and its setup code).\n').replace(OLD_ME, NEW_ME).replace(OLD_SETUP, NEW_SETUP).replace(anchor, `${fn}\n${anchor}`)
      const hono = "import { Hono } from 'hono'\n"
      const crypto = "import { createHash, timingSafeEqual } from 'node:crypto'\n"
      save('app/api/auth.ts', next.includes(hono) ? next.replace(hono, crypto + hono) : withImport(next, 'createHash, timingSafeEqual', 'node:crypto'), 'the first admin of a deployed app needs the setup code')
      if (APP_SETUP.some(([a]) => app.includes(a))) save('app/ui/App.tsx', APP_SETUP.reduce((t, [a, b]) => t.replace(a, b), app), 'the setup code field of the first admin')
    } else out.byHand.push("app/api/auth.ts and app/ui/App.tsx: while SETUP_CODE is set (crmrails ship writes it to .env.production), POST /api/auth/setup answers 403 unless the body's setupCode matches it, GET /api/auth/me says setupCode: true, and the first-admin form asks for it, as in a new app")
  } else if (auth?.includes(".post('/setup'") && !auth.includes('setupCodeOk(')) {
    out.byHand.push("app/api/auth.ts and app/ui/App.tsx: POST /api/auth/setup makes the first admin without the setup code: while SETUP_CODE is set (crmrails ship writes it to .env.production), answer 403 unless the body's setupCode matches it (setupCodeOk in a new app's auth.ts), GET /api/auth/me says setupCode: true, and the first-admin form asks for it")
  }

  // G: the Dockerfile trusts no forwarding header (TRUST_PROXY is set in the host's environment, for its proxy's range).
  // TRUST_PROXY=1 of 0.6-0.10.0 trusts only this machine since 0.10.1, and an earlier 0.10.1 build listed the private
  // ranges; both become the comment of a new app. Never a switch to trusting more: owners behind a host's proxy set it there.
  const dockerfile = read('Dockerfile')
  if (dockerfile) {
    const tpl = readFileSync(join(TEMPLATE_DIR, 'Dockerfile'), 'utf8')
    const from = tpl.indexOf('# No TRUST_PROXY here:')
    const block = tpl.slice(from, tpl.indexOf('(crmrails help deploy).\n', from) + '(crmrails help deploy).\n'.length)
    const envLine = /^(ENV NODE_ENV=production PORT=3000 DATA_DIR=\/data (?:DATABASE_PATH=\/data\/data\.db|DATABASE_URL=pglite:\/data\/data\.pglite) UPLOADS_DIR=\/data\/uploads BACKUP_DIR=\/data\/backups) TRUST_PROXY=1\n/m
    const none = "# No TRUST_PROXY: under docker run -p every request comes through Docker's gateway, so forwarding headers are not trusted;\n# on Fly the app reads Fly-Client-IP. Behind a proxy of your own, set TRUST_PROXY to its address (crmrails help deploy).\n"
    const ranges = "# Hosts like Render, Railway and Coolify pass every visitor through their proxy on a private address: X-Forwarded-For\n# from those addresses names the visitor (rate limits count each one). On Fly the app reads Fly-Client-IP. A container\n# exposed straight on a public port (docker run -p, no proxy) gets -e TRUST_PROXY= (empty): crmrails help deploy.\nENV TRUST_PROXY=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7\n"
    const what = "TRUST_PROXY is no longer set in the image: forwarding headers are trusted only where the host sets it; behind a host's proxy on a private address (Render, Railway, Coolify, a Kubernetes ingress) set TRUST_PROXY to that proxy's range in the host's environment settings, or every visitor shares one rate limit (crmrails help deploy)"
    const next = from < 0 ? null : envLine.test(dockerfile) ? dockerfile.replace(envLine, (_, env) => `${env}\n${block}`) : dockerfile.split(ranges).length === 2 ? dockerfile.replace(ranges, block) : dockerfile.split(none).length === 2 ? dockerfile.replace(none, block) : null
    if (next) {
      // A note, not a step by hand: most apps need nothing, and a step by hand makes upgrade exit 1.
      save('Dockerfile', next, what)
    }
  }

  // F: My account (password, two-factor sign-in) opens for every role, not only admins and managers.
  const rights = read('app/rights.ts')
  if (rights?.includes(OLD_PAGE_OPENS)) {
    save('app/rights.ts', rights.replace(OLD_PAGE_OPENS, "  return !table || table === 'account' || !!(rights?.[table] ?? rights?.['*'])?.can.includes('read')\n").replace('other roles Home and the tables they may read', 'other roles Home, My account and the tables they may read'), 'My account opens for every role')
  }
  if (out.changed.length) {
    const texts = ensureTexts(root, GEN_FIX_TEXTS)
    if (texts.length) out.changed.push(`${localeFile(appLang(root))} (${texts.length} texts)`)
  }
  return out
}
