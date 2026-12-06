// Pieces of template/base that generators need, added to apps created before the pieces existed.
// Each function adds only what is missing and returns the paths it changed (for the generator's summary).
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
    if (legacy.includes(text)) {
      copyFileSync(now, backup)
      changed.push('deploy/backup.ts (untouched, so with copies to an S3 bucket)')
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

/** The texts of the Changes page (0.10), for the dictionary of an app not in English. */
export const CHANGES_TEXTS = ['Changes', 'Check this', 'Worth a look', 'For information', 'What each change to the app did, newest first. Items marked "Check this" give someone new access or delete data.', 'No changes yet', 'Each change made with crmrails appears here.', 'Undo this change?', 'The app goes back to how it was before this change: its code and its data together.', 'Undo', 'Nothing that matters to people changed.', 'Undo works on the computer where the app is built.', 'undo works only where the app is built (bun run dev)', 'undo failed', 'this is no longer the latest change; reload the page', 'the changes open only on the computer where the app is built', 'only the first admin of the app sees its changes']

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
  const rightsFile = join(root, 'app', 'rights.ts')
  const rights = readFileSync(rightsFile, 'utf8')
  if (!/export const ADMIN_ONLY\b/.test(rights)) {
    const block = tail('app/rights.ts', '/** Routers only admins open').split('\n').slice(0, 3).join('\n')
    const at = rights.indexOf('/** Tables whose rows keep their owner')
    writeFileSync(rightsFile, at >= 0 ? rights.slice(0, at) + block + '\n' + rights.slice(at) : `${rights.trimEnd()}\n\n${block}`)
    out.changed.push('app/rights.ts (ADMIN_ONLY)')
  }
  ensureTexts(root, CHANGES_TEXTS)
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
