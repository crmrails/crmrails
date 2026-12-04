// crmrails theme: the app's name, logo, accent and neutral colours, font, radius, density and light/dark mode.
// Writes app/ui/theme.css (font and accent family), app/ui/index.html (knob attributes on <html>, the font link, <title>),
// app/ui/brand.ts (name, logo), and the "theme" block of crmrails.json; rewrites app/ui/crmrails.css from this crmrails.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { DEFAULT_ACCENT, DEFAULT_FONT, DEFAULT_THEME, KNOBS, accentFamily, colours, contrast, contrastProblems, fontHref, frameworkCss, parseHex, themeCss } from '../lib/theme.mjs'
import { ensureTheme } from '../lib/upgrade.mjs'

export const THEME_OPTIONS = ['--name', '--logo', '--accent', '--neutral', '--font', '--radius', '--density', '--mode']
const LOGO_TYPES = ['.svg', '.png', '.jpg', '.jpeg', '.webp']

/** Theme options from command-line arguments: { accent: '#e11d48', mode: 'dark' }; unknown values throw. */
export function parseThemeArgs(args, { strict = true } = {}) {
  const out = {}
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s)
    if (!THEME_OPTIONS.includes(flag)) {
      if (strict && args[i].startsWith('--')) throw new Error(`unknown option ${flag}. Options: ${THEME_OPTIONS.join(' ')}`)
      continue
    }
    const value = inline ?? args[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`)
    out[flag.slice(2)] = value
  }
  return validate(out)
}

function validate(t) {
  for (const k of ['neutral', 'radius', 'density', 'mode']) {
    if (t[k] !== undefined && !KNOBS[k].includes(t[k])) throw new Error(`--${k} ${t[k]}: one of ${KNOBS[k].join(', ')}`)
  }
  if (t.accent !== undefined) {
    const v = t.accent.startsWith('#') ? t.accent : `#${t.accent}`
    if (!parseHex(v)) throw new Error(`--accent ${t.accent}: a hex colour like #2b54d6`)
    const rgb = parseHex(v)
    t.accent = '#' + rgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')
  }
  if (t.font !== undefined && t.font !== 'system' && !/^[A-Za-z0-9 ]{2,60}$/.test(t.font)) throw new Error(`--font ${t.font}: a Google Fonts family name (Inter, "IBM Plex Sans") or system`)
  if (t.name !== undefined && !t.name.trim()) throw new Error('--name needs text')
  if (t.logo !== undefined && t.logo !== 'none' && !LOGO_TYPES.includes(extname(t.logo).toLowerCase())) throw new Error(`--logo ${t.logo}: an ${LOGO_TYPES.join(', ')} file (or none)`)
  return t
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')

/** app/ui/index.html: the knobs as attributes on <html>, the font links, the title. */
function writeIndex(root, theme) {
  const path = join(root, 'app', 'ui', 'index.html')
  let html = readFileSync(path, 'utf8')
  html = html.replace(/<html\b([^>]*)>/, (m, attrs) => {
    const keep = attrs.replace(/\s+data-(theme|neutral|radius|density)="[^"]*"/g, '')
    return `<html${keep} data-theme="${theme.mode}" data-neutral="${theme.neutral}" data-radius="${theme.radius}" data-density="${theme.density}">`
  })
  const fonts = [
    '<!-- crmrails:fonts -->',
    '    <link rel="preconnect" href="https://fonts.googleapis.com" />',
    '    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />',
    `    <link rel="stylesheet" href="${esc(fontHref(theme.font))}" />`,
    '    <!-- crmrails:fonts-end -->',
  ].join('\n')
  html = html.replace(/<!-- crmrails:fonts -->[\s\S]*?<!-- crmrails:fonts-end -->/, fonts)
  if (theme.name) html = html.replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(theme.name)}</title>`)
  writeFileSync(path, html)
}

/** app/ui/brand.ts: the name and, with a logo, its import (Bun bundles the file; assets.d.ts types it). */
function writeBrand(root, theme) {
  const ui = join(root, 'app', 'ui')
  const lines = ["// The app's name and logo, written by `crmrails theme --name <text> --logo <file>`.", "// null: the name is t('CRM') and the logo is the name's first letter on an accent tile."]
  let logo = 'null'
  if (theme.logo) {
    lines.push(`import logo from './${theme.logo}'`)
    logo = 'logo'
    const dts = join(ui, 'assets.d.ts')
    if (!existsSync(dts)) {
      writeFileSync(dts, `// Image files imported by pages (the logo in brand.ts): Bun bundles them and gives their URL.\n${LOGO_TYPES.map((x) => `declare module '*${x}' {\n  const url: string\n  export default url\n}`).join('\n')}\n`)
    }
  }
  lines.push('', `export const BRAND: { name: string | null; logo: string | null } = { name: ${theme.name ? JSON.stringify(theme.name) : 'null'}, logo: ${logo} }`, '')
  writeFileSync(join(ui, 'brand.ts'), lines.join('\n'))
}

/** Write every file of the theme for `theme` (a full set of knobs) and store it in crmrails.json. */
export function applyTheme(root, theme) {
  writeFileSync(join(root, 'app', 'ui', 'crmrails.css'), frameworkCss())
  writeFileSync(join(root, 'app', 'ui', 'theme.css'), themeCss(theme))
  writeIndex(root, theme)
  writeBrand(root, theme)
  const config = loadConfig(root)
  config.theme = Object.fromEntries(Object.entries(theme).filter(([k, v]) => v !== null && v !== DEFAULT_THEME[k]))
  if (!Object.keys(config.theme).length) delete config.theme
  saveConfig(root, config)
}

/** The stored theme with `changes` on top; a logo file is copied into app/ui/. */
export function nextTheme(root, changes) {
  const theme = { ...DEFAULT_THEME, ...(loadConfig(root).theme ?? {}) }
  for (const [k, v] of Object.entries(changes)) {
    if (k === 'logo') continue
    theme[k] = v
  }
  if (changes.logo === 'none') theme.logo = null
  else if (changes.logo) {
    const src = resolve(changes.logo)
    if (!existsSync(src)) throw new Error(`--logo ${changes.logo}: no such file`)
    const name = `logo${extname(src).toLowerCase()}`
    copyFileSync(src, join(root, 'app', 'ui', name))
    theme.logo = name
  }
  return theme
}

export async function theme(args) {
  const root = findRoot()
  const changes = parseThemeArgs(args)
  const upgraded = ensureTheme(root)
  const t = nextTheme(root, changes)
  applyTheme(root, t)
  const out = []
  if (upgraded.length) out.push(...upgraded.map((l) => `upgraded ${l}`))
  out.push(`theme: ${Object.keys(changes).length ? 'changed ' + Object.keys(changes).join(', ') : 'rewritten'}; crmrails theme --name ${JSON.stringify(t.name ?? '')} --accent ${t.accent} --neutral ${t.neutral} --font ${t.font} --radius ${t.radius} --density ${t.density} --mode ${t.mode}${t.logo ? ` --logo app/ui/${t.logo}` : ''}`)
  const fam = accentFamily(t)
  for (const mode of ['light', 'dark']) {
    const f = Object.keys(fam[mode]).length ? fam[mode] : Object.fromEntries(['accent', 'accent-hover', 'accent-soft', 'accent-text', 'on-accent'].map((k) => [k, colours(mode, t.neutral)[k]]))
    const surface = colours(mode, t.neutral).surface
    out.push(`  ${mode.padEnd(5)} accent ${f.accent}  hover ${f['accent-hover']}  soft ${f['accent-soft']}  text ${f['accent-text']}  on-accent ${f['on-accent']}  (on-accent ${contrast(f['on-accent'], f.accent).toFixed(2)}:1, accent-text ${contrast(f['accent-text'], surface).toFixed(2)}:1 on surface)`)
  }
  if (t.accent !== DEFAULT_ACCENT && fam.light.accent && fam.light.accent !== t.accent) out.push(`  ${t.accent} is too light for white text, so buttons and links use ${fam.light.accent}; the logo keeps its own colours`)
  if (t.font !== DEFAULT_FONT && t.font !== 'system') out.push(`  font ${t.font} from Google Fonts (weights 400, 500, 600), the system font while it loads or if it has no such family`)
  out.push('  wrote app/ui/theme.css, app/ui/index.html, app/ui/brand.ts, app/ui/crmrails.css, crmrails.json "theme"; your own rules go in app/ui/styles.css')
  const problems = contrastProblems(t, readFileSync(join(root, 'app', 'ui', 'theme.css'), 'utf8'))
  for (const p of problems) out.push(`  warning: ${p.what} is ${p.ratio}:1 in ${p.mode} mode, AA needs ${p.min}:1`)
  console.log(out.join('\n'))
  return 0
}

