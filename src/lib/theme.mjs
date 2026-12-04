// The app's look: design tokens (src/theme/tokens.json) and component styles (src/theme/components.css) become
// app/ui/crmrails.css; `crmrails theme` writes the owner's knobs to app/ui/theme.css, app/ui/index.html (attributes on
// <html>, the font link, <title>), app/ui/brand.ts (name, logo) and crmrails.json "theme". `check` reads theme.css back
// and warns when its colours fail WCAG AA.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FRAMEWORK_ROOT } from './paths.mjs'

const THEME_DIR = join(FRAMEWORK_ROOT, 'src', 'theme')
export const TOKENS = JSON.parse(readFileSync(join(THEME_DIR, 'tokens.json'), 'utf8'))

export const KNOBS = {
  neutral: ['cool', 'neutral', 'warm'],
  radius: ['sharp', 'default', 'round'],
  density: ['comfortable', 'compact'],
  mode: ['light', 'dark', 'auto'],
}
export const DEFAULT_ACCENT = '#2b54d6'
export const DEFAULT_FONT = 'Geist'
export const DEFAULT_THEME = { name: null, logo: null, accent: DEFAULT_ACCENT, neutral: 'cool', font: DEFAULT_FONT, radius: 'default', density: 'comfortable', mode: 'auto' }
const SYSTEM_SANS = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
const ACCENT_KEYS = ['accent', 'accent-hover', 'accent-soft', 'accent-text', 'on-accent']

// The neutral ramp per tone (README "Theming knobs"); cool is the tokens.json default.
const NEUTRALS = {
  neutral: {
    light: { bg: '#f8f8f8', 'surface-sunken': '#f3f3f4', 'surface-hover': '#f4f4f5', line: '#e5e5e7', 'line-strong': '#d4d4d8', 'border-control': '#87878f', text: '#161618', 'text-muted': '#5c5c66', 'text-subtle': '#66666f' },
    dark: { bg: '#0f0f10', surface: '#161618', 'surface-sunken': '#111112', 'surface-hover': '#1e1e21', 'surface-raised': '#1c1c1f', line: '#29292d', 'line-strong': '#36363b', 'border-control': '#6a6a73', text: '#ececee', 'text-muted': '#a4a4ad', 'text-subtle': '#90909a' },
  },
  warm: {
    light: { bg: '#f8f7f4', 'surface-sunken': '#f3f1ec', 'surface-hover': '#f4f2ee', line: '#e7e4de', 'line-strong': '#d6d2ca', 'border-control': '#8a857c', text: '#1a1814', 'text-muted': '#5f5a51', 'text-subtle': '#69645b' },
    dark: { bg: '#100f0d', surface: '#181613', 'surface-sunken': '#12110f', 'surface-hover': '#201e1a', 'surface-raised': '#1e1c18', line: '#2c2924', 'line-strong': '#3a362f', 'border-control': '#6f6a60', text: '#eeebe5', 'text-muted': '#aba59b', 'text-subtle': '#969086' },
  },
}
const RADII = { sharp: [2, 3, 4, 6], round: [6, 8, 12, 16] }

/** Colour tokens of one mode and neutral tone: { bg: '#f7f8fa', ... }. */
export function colours(mode, neutral = 'cool') {
  const out = {}
  for (const tok of TOKENS.color.tokens) out[tok.name] = tok.value[mode]
  Object.assign(out, NEUTRALS[neutral]?.[mode] ?? {})
  for (const [k, v] of Object.entries(out)) if (v === '{accent}') out[k] = out.accent
  return out
}

// ---- colour maths: WCAG contrast and OKLCH, as the design system's ThemeKnobs demo computes them ----
export function parseHex(h) {
  const m = String(h).trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (!m) return null
  const s = m[1].length === 3 ? [...m[1]].map((c) => c + c).join('') : m[1]
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16) / 255)
}
const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const unlin = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)
const lum = (rgb) => {
  const [r, g, b] = rgb.map(lin)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
/** WCAG 2.1 contrast ratio of two colours (hex strings or [r,g,b] 0..1). */
export function contrast(a, b) {
  const x = lum(typeof a === 'string' ? parseHex(a) : a)
  const y = lum(typeof b === 'string' ? parseHex(b) : b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}
function toOk(rgb) {
  const [r, g, b] = rgb.map(lin)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}
function fromOk([L, A, B]) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map((c) => Math.min(1, Math.max(0, unlin(c))))
}
/** The same hue at OKLCH lightness L (chroma scaled by cScale). */
function withL(rgb, L, cScale = 1) {
  const o = toOk(rgb)
  const C = Math.hypot(o[1], o[2]) * cScale
  const h = Math.atan2(o[2], o[1])
  return fromOk([L, C * Math.cos(h), C * Math.sin(h)])
}
const hex = (rgb) => '#' + rgb.map((c) => Math.round(c * 255).toString(16).padStart(2, '0')).join('')
const WHITE = [1, 1, 1]
const NEAR_BLACK = '#0a1022'

/**
 * The accent family of one mode from any colour, in OKLCH. Light: the accent is darkened until white on it is ≥ 4.5:1
 * (so very light hues such as yellow become ochre), accent-text further until ≥ 4.5:1 on surface and accent-soft.
 * Dark: lightened until ≥ 4.5:1 on the dark surface, near-black text on it.
 */
export function deriveAccent(base, mode, surface) {
  const b = parseHex(base)
  if (!b) throw new Error(`accent ${base}: give a hex colour like #2b54d6`)
  const s = parseHex(surface)
  const L = toOk(b)[0]
  if (mode === 'light') {
    let a = b
    let l = L
    while (contrast(WHITE, a) < 4.5 && l > 0.05) {
      l -= 0.01
      a = withL(b, l)
    }
    const soft = withL(b, 0.955, 0.25)
    let tl = Math.min(l, toOk(a)[0])
    let text = withL(b, tl)
    while ((contrast(text, s) < 4.5 || contrast(text, soft) < 4.5) && tl > 0.05) {
      tl -= 0.01
      text = withL(b, tl)
    }
    return { accent: hex(a), 'accent-hover': hex(withL(b, toOk(a)[0] - 0.06)), 'accent-soft': hex(soft), 'accent-text': hex(text), 'on-accent': '#ffffff' }
  }
  let l = Math.max(L, 0.72)
  let a = withL(b, l)
  while ((contrast(a, s) < 4.5 || contrast(a, NEAR_BLACK) < 4.5) && l < 0.97) {
    l += 0.01
    a = withL(b, l)
  }
  const soft = withL(b, 0.28, 0.35)
  let tl = Math.max(l + 0.06, 0.8)
  let text = withL(b, Math.min(tl, 0.98))
  while ((contrast(text, s) < 4.5 || contrast(text, soft) < 4.5) && tl < 0.98) {
    tl += 0.01
    text = withL(b, tl)
  }
  return { accent: hex(a), 'accent-hover': hex(withL(b, Math.min(0.97, l + 0.05))), 'accent-soft': hex(soft), 'accent-text': hex(text), 'on-accent': NEAR_BLACK }
}

// ---- CSS ----
// Dark tokens apply with data-theme="dark", and with "auto" (or no data-theme) when the system is dark.
const AUTO = ':root:not([data-theme="light"]):not([data-theme="dark"])'
const decls = (obj, indent = '  ') => Object.entries(obj).map(([k, v]) => `${indent}--${k}: ${v};`).join('\n')

/** One block for light and two for dark (explicit, and auto under prefers-color-scheme), for `extra` attribute selectors. */
function modeBlocks(light, dark, extra = '') {
  const out = []
  if (light && Object.keys(light).length) out.push(`${extra ? `:root${extra}` : ':root'} {\n${decls(light)}\n}`)
  if (dark && Object.keys(dark).length) {
    out.push(`[data-theme="dark"]${extra} {\n${decls(dark)}\n}`)
    out.push(`@media (prefers-color-scheme: dark) {\n  ${AUTO}${extra} {\n${decls(dark, '    ')}\n  }\n}`)
  }
  return out.join('\n')
}

function scaleTokens() {
  const out = {}
  for (const tok of TOKENS.spacing.tokens) out[tok.name.replace('.', '_')] = tok.value
  for (const tok of TOKENS.radius.tokens) out[tok.name] = tok.value
  for (const tok of TOKENS.size.tokens) out[tok.name] = tok.value
  out['font-sans'] = TOKENS.type.families.sans
  out['font-mono'] = TOKENS.type.families.mono
  return out
}

/** app/ui/crmrails.css: every token as a CSS variable, the knobs as attribute overrides, then the component styles. */
export function frameworkCss() {
  const light = colours('light')
  const dark = colours('dark')
  const shadow = (mode) => Object.fromEntries(TOKENS.shadow.tokens.map((t) => [t.name, t.value[mode]]))
  const parts = [
    '/* crmrails theme: tokens and component styles (cr- classes) for every page.',
    '   Written by crmrails; `crmrails theme` rewrites it. Change the look with `crmrails theme` (app/ui/theme.css)',
    '   and put your own rules in app/ui/styles.css, which loads after this file. */',
    '',
    '/* ---------- tokens ---------- */',
    `:root {\n${decls({ ...scaleTokens(), ...light, ...shadow('light') })}\n  color-scheme: light;\n}`,
    `[data-theme="dark"] {\n${decls({ ...dark, ...shadow('dark') })}\n  color-scheme: dark;\n}`,
    `@media (prefers-color-scheme: dark) {\n  ${AUTO} {\n${decls({ ...dark, ...shadow('dark') }, '    ')}\n    color-scheme: dark;\n  }\n}`,
    '',
    '/* ---------- knobs: data-neutral, data-radius, data-density on <html> ---------- */',
  ]
  for (const [tone, ramp] of Object.entries(NEUTRALS)) parts.push(modeBlocks(ramp.light, ramp.dark, `[data-neutral="${tone}"]`))
  for (const [name, [xs, sm, md, lg]] of Object.entries(RADII)) parts.push(`[data-radius="${name}"] { --radius-xs: ${xs}px; --radius-sm: ${sm}px; --radius-md: ${md}px; --radius-lg: ${lg}px; }`)
  parts.push('[data-density="compact"] { --control-sm: 24px; --control-md: 30px; --row-height: 32px; }', '')
  parts.push(readFileSync(join(THEME_DIR, 'components.css'), 'utf8').trimEnd(), '')
  return parts.join('\n')
}

/** The font family for --font-sans: a Google family name with the system stack behind it, or the system stack alone. */
function fontStack(font) {
  if (!font || font === 'system') return SYSTEM_SANS
  return `"${font.replace(/"/g, '')}", ${SYSTEM_SANS}`
}

/** A Google Fonts stylesheet URL for the family (Geist Mono always comes along for IDs and codes); null for system. */
export function fontHref(font) {
  const fam = (name, w) => `family=${encodeURIComponent(name).replace(/%20/g, '+')}:wght@${w}`
  const sans = !font || font === 'system' ? null : font === DEFAULT_FONT ? fam('Geist', '400..700') : fam(font, '400;500;600')
  return `https://fonts.googleapis.com/css2?${[sans, fam('Geist Mono', '400..600')].filter(Boolean).join('&')}&display=swap`
}

/** The accent family in both modes for a theme ({} for the shipped cobalt: its tuned tokens stay). */
export function accentFamily(theme) {
  const accent = (theme.accent ?? DEFAULT_ACCENT).toLowerCase()
  if (accent === DEFAULT_ACCENT) return { light: {}, dark: {} }
  const neutral = theme.neutral ?? 'cool'
  return { light: deriveAccent(accent, 'light', colours('light', neutral).surface), dark: deriveAccent(accent, 'dark', colours('dark', neutral).surface) }
}

/** app/ui/theme.css for a theme: the font and the accent family; the knobs themselves are attributes on <html>. */
export function themeCss(theme) {
  const t = { ...DEFAULT_THEME, ...theme }
  const fam = accentFamily(t)
  const light = { 'font-sans': fontStack(t.font), ...fam.light }
  if (Object.keys(fam.light).length) light['focus-ring'] = fam.light.accent
  const dark = { ...fam.dark }
  if (Object.keys(fam.dark).length) dark['focus-ring'] = fam.dark.accent
  const knobs = [`--accent "${t.accent}"`, `--neutral ${t.neutral}`, `--font ${/\s/.test(t.font) ? `"${t.font}"` : t.font}`, `--radius ${t.radius}`, `--density ${t.density}`, `--mode ${t.mode}`].join(' ')
  return [
    '/* The app\'s theme, written by `crmrails theme` (also stored in crmrails.json "theme").',
    `   Made with: crmrails theme ${knobs}`,
    '   The accent family is derived so text keeps WCAG AA contrast; `crmrails check` warns if values here fail it.',
    '   Neutral tone, radius, density and mode are attributes on <html> in index.html. */',
    modeBlocks(light, dark),
    '',
  ].join('\n')
}

// ---- reading theme.css back (check) ----
/** Hex colour variables of each block of app/ui/theme.css: { light: {...}, dark: {...} }. */
export function readThemeCss(text) {
  const out = { light: {}, dark: {} }
  const body = text.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const m of body.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim()
    const mode = /data-theme="dark"|:not\(\[data-theme="light"\]\)/.test(sel) ? 'dark' : sel.endsWith(':root') || sel === ':root' || /^:root\b|^html\b/.test(sel) ? 'light' : null
    if (!mode) continue
    for (const d of m[2].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) if (parseHex(d[2])) out[mode][d[1]] = d[2].trim().toLowerCase()
  }
  return out
}

// What must hold, per mode: [foreground, background, minimum, what it is].
const PAIRS = [
  ['on-accent', 'accent', 4.5, 'text on the accent (primary buttons)'],
  ['accent-text', 'surface', 4.5, 'links (accent-text) on surface'],
  ['accent-text', 'accent-soft', 4.5, 'accent-text on accent-soft (current nav item, selected rows)'],
  ['focus-ring', 'surface', 3, 'the focus ring on surface'],
  ['accent', 'surface', 3, 'accent fills (checkboxes, switches) on surface'],
  ['text', 'surface', 4.5, 'text on surface'],
  ['text', 'bg', 4.5, 'text on bg'],
  ['text-muted', 'surface', 4.5, 'text-muted on surface'],
  ['text-subtle', 'surface', 4.5, 'text-subtle on surface'],
  ['border-control', 'surface', 3, 'input edges (border-control) on surface'],
]

/** Colour pairs of the app's theme that fail WCAG AA: [{ mode, fg, bg, ratio, min, what }]. */
export function contrastProblems(theme, cssText) {
  const set = readThemeCss(cssText ?? '')
  const problems = []
  for (const mode of ['light', 'dark']) {
    const c = { ...colours(mode, theme?.neutral ?? 'cool'), ...set[mode] }
    // focus-ring follows accent unless theme.css names it.
    if (!set[mode]['focus-ring']) c['focus-ring'] = c.accent
    for (const [fg, bg, min, what] of PAIRS) {
      if (!parseHex(c[fg]) || !parseHex(c[bg])) continue
      // Only pairs theme.css touches: the shipped tokens are checked once, in the design system.
      if (!set[mode][fg] && !set[mode][bg] && !(fg === 'focus-ring' && set[mode].accent)) continue
      const ratio = contrast(c[fg], c[bg])
      if (ratio < min) problems.push({ mode, fg, bg, ratio: Math.round(ratio * 100) / 100, min, what })
    }
  }
  return problems
}

/** check: warnings for app/ui/theme.css colours that fail WCAG AA. */
export function themeWarnings(root, config) {
  const rel = 'app/ui/theme.css'
  const path = join(root, rel)
  if (!existsSync(path)) return []
  const text = readFileSync(path, 'utf8')
  return contrastProblems(config.theme, text).map((p) => ({
    check: 'theme',
    file: rel,
    message: `${p.what} is ${p.ratio}:1 in ${p.mode} mode (--${p.fg} on --${p.bg}); WCAG AA needs ${p.min}:1`,
    fix: 'run bunx crmrails theme --accent <colour> to derive readable values, or pick a darker (light mode) / lighter (dark mode) colour',
  }))
}

export { ACCENT_KEYS }
