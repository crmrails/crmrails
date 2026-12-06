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

/** The texts of DayInput, for the dictionary of an app not in English. */
export const DATE_TEXTS = ['Write a date like {example}', 'Pick a date', 'Time']
