// The interface language of an app (crmrails.json "lang"): LANG and the formats in app/i18n.ts, its dictionary in
// app/locales/<lang>.ts. English text is the key. Russian comes from template/base/app/locales/ru.ts and the RU tables of
// the generators; es, de, pt and fr from src/locales/<lang>.json (the smoke test checks they hold every Russian key).
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FRAMEWORK_ROOT, TEMPLATE_DIR } from './paths.mjs'
import { loadConfig } from './project.mjs'
import { insertAtMarker } from './packs.mjs'

export const LANGS = ['en', 'ru', 'es', 'de', 'pt', 'fr']
export const LANGUAGE_NAMES = { en: 'English', ru: 'Russian', es: 'Spanish', de: 'German', pt: 'Portuguese', fr: 'French' }
/** Per language: the Intl locale, the currency of money() and print forms, zod's messages (z.locales). */
export const FORMATS = {
  en: { locale: 'en-US', currency: 'USD' },
  ru: { locale: 'ru-RU', currency: 'RUB' },
  es: { locale: 'es-ES', currency: 'EUR' },
  de: { locale: 'de-DE', currency: 'EUR' },
  pt: { locale: 'pt-BR', currency: 'BRL' },
  fr: { locale: 'fr-FR', currency: 'EUR' },
}

/** The first day of the week in a locale: 1 Monday … 7 Sunday (Intl week info; Monday where the runtime has none). */
export function weekStart(locale) {
  try {
    const l = new Intl.Locale(locale)
    const info = typeof l.getWeekInfo === 'function' ? l.getWeekInfo() : l.weekInfo
    if (info?.firstDay >= 1 && info.firstDay <= 7) return info.firstDay
  } catch {}
  return /-(US|CA|BR|MX|JP|IL|PH|IN)$/.test(locale) ? 7 : 1
}

/**
 * WEEK_START when no --locale is given: Monday in English apps (as every app before 0.8, whatever en-US says), else the
 * week of the language's own locale (Monday; Sunday in pt, whose locale is pt-BR). An explicit --locale decides by itself.
 */
export const defaultWeekStart = (lang) => (lang === 'en' ? 1 : weekStart(FORMATS[lang].locale))

export const appLang = (root) => loadConfig(root).lang ?? 'en'
export const localeFile = (lang) => `app/locales/${lang}.ts`
export const lit = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
/** Text that holds a letter outside ASCII is written in the app's language already (labels like make:text:label=Marke). */
export const written = (s) => /(?![\x00-\x7f])\p{L}/u.test(s)

const catalogs = new Map()
/** The framework's texts in lang (es, de, pt, fr): English → translation. Russian: russianCatalog() in commands/lang.mjs. */
export function catalog(lang) {
  if (!catalogs.has(lang)) {
    const path = join(FRAMEWORK_ROOT, 'src', 'locales', `${lang}.json`)
    catalogs.set(lang, existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {})
  }
  return catalogs.get(lang)
}

/** Entries of template/base/app/locales/ru.ts: English → the whole line, as written there. */
export function templateRussian() {
  if (!catalogs.has('ru-lines')) {
    const lines = new Map()
    for (const line of readFileSync(join(TEMPLATE_DIR, 'app', 'locales', 'ru.ts'), 'utf8').split('\n')) {
      const m = line.match(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:/)
      if (m) lines.set(m[2].replace(/\\(.)/g, '$1'), line.trim())
    }
    catalogs.set('ru-lines', lines)
  }
  return catalogs.get('ru-lines')
}

/** Keys of the app's dictionary: app/locales/<lang>.ts and the <lang>.<pack>.ts of frozen packs. */
export function localeKeys(root, lang = appLang(root)) {
  const dir = join(root, 'app', 'locales')
  const keys = new Set()
  if (!existsSync(dir)) return keys
  const own = new RegExp(`^${lang}(\\.[\\w-]+)?\\.ts$`)
  for (const f of readdirSync(dir).filter((f) => own.test(f))) {
    for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:/gm)) keys.add(m[2].replace(/\\(.)/g, '$1'))
  }
  return keys
}

/**
 * Texts a generator's pages and messages show, into the app's dictionary unless there already; nothing in an English app.
 *   known  the framework's texts: { English: Russian } or [English]. The app's language gets the catalog's text (Russian:
 *          the value given, else template ru.ts); one the catalog lacks gets // TODO translate.
 *   names  texts made from the app's names (tables, fields): // TODO translate, unless written in the language already
 *          (or, in es/de/pt/fr, one of the catalog's texts).
 *   own    texts given by an option (--title, label=): taken as written in the app's language (Russian: as names).
 *   translated  { English: text in the app's language | null } made by the generator (null: // TODO translate).
 * Returns the texts left with // TODO translate.
 */
export function addTexts(root, { known = {}, names = [], own = [], translated = {} } = {}) {
  const lang = appLang(root)
  if (lang === 'en') return []
  const file = localeFile(lang)
  if (!existsSync(join(root, file))) return []
  const have = localeKeys(root, lang)
  const todo = []
  const put = (en, line, isTodo) => {
    if (have.has(en)) return
    insertAtMarker(root, { file, marker: 'locales', line })
    have.add(en)
    if (isTodo) todo.push(en)
  }
  const stub = (en) => put(en, `${lit(en)}: ${lit(en)}, // TODO translate`, true)
  const entries = Array.isArray(known) ? known.map((k) => [k, null]) : Object.entries(known)
  for (const [en, ru] of entries) {
    if (lang === 'ru') {
      if (ru) put(en, `${lit(en)}: ${lit(ru)},`)
      else if (templateRussian().has(en)) put(en, templateRussian().get(en))
      else if (!Array.isArray(known)) stub(en)
      continue
    }
    const tr = catalog(lang)[en]
    if (tr != null) put(en, `${lit(en)}: ${lit(tr)},`)
    else stub(en)
  }
  for (const [en, text] of Object.entries(translated)) text ? put(en, `${lit(en)}: ${lit(text)},`) : stub(en)
  // A name that is also one of crmrails's texts (Title, Notes, Teacher) takes its translation.
  for (const en of names) {
    if (written(en)) continue
    const tr = lang === 'ru' ? null : catalog(lang)[en]
    if (tr != null) put(en, `${lit(en)}: ${lit(tr)},`)
    else stub(en)
  }
  for (const en of own) {
    if (written(en)) continue
    if (lang === 'ru') stub(en)
    else put(en, `${lit(en)}: ${lit(en)},`)
  }
  return todo
}

/** A sentence of the framework in lang with its values filled in (Russian: the `ru` text given); null when there is none. */
export function phrase(lang, en, vars, ru = null) {
  const text = lang === 'ru' ? ru : catalog(lang)[en]
  return text == null ? null : text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m))
}

/** The line a generator prints for texts left to translate. */
export const todoLine = (root, todo) => `translate in ${localeFile(appLang(root))} (// TODO translate): ${todo.map((x) => `'${x}'`).join(', ')}`

/**
 * app/locales/<lang>.ts of a new app in lang (not en, ru): the entries of template ru.ts in that language, the same markers.
 * Throws on a key the catalog lacks (the smoke test keeps the catalogs complete).
 */
export function baseDictionary(lang) {
  const tr = catalog(lang)
  const name = LANGUAGE_NAMES[lang]
  const out = []
  for (const line of readFileSync(join(TEMPLATE_DIR, 'app', 'locales', 'ru.ts'), 'utf8').split('\n')) {
    const m = line.match(/^(\s*)(['"])((?:\\.|(?!\2).)*)\2\s*:/)
    if (!m) {
      out.push(line)
      continue
    }
    const en = m[3].replace(/\\(.)/g, '$1')
    if (tr[en] == null) throw new Error(`src/locales/${lang}.json has no '${en}'`)
    out.push(`${m[1]}${lit(en)}: ${lit(tr[en])},`)
  }
  out[0] = `// ${name} texts for t() (app/i18n.ts): 'English text as written in t()': 'translation'. Forms by {n}: 'one|other'.`
  out[1] = `// Add the app's texts above "// crmrails:locales"; crmrails check warns about t() texts missing here.`
  return out.join('\n')
}

/** Writes LANG, LOCALE, CURRENCY, WEEK_START and the dictionary import of app/i18n.ts. */
export function setI18nConstants(root, { lang, locale, currency, week = weekStart(locale) }) {
  const path = join(root, 'app', 'i18n.ts')
  const dict = lang === 'en' ? (existsSync(join(root, 'app', 'locales', 'ru.ts')) ? 'ru' : null) : lang
  let text = readFileSync(path, 'utf8')
  text = text
    .replace(/^export const LANG = '\w+' as /m, `export const LANG = '${lang}' as `)
    .replace(/^export const LOCALE = .*$/m, `export const LOCALE = '${locale}'`)
    .replace(/^export const CURRENCY = .*$/m, `export const CURRENCY = '${currency}'`)
    .replace(/^export const WEEK_START = \d/m, `export const WEEK_START = ${week}`)
  if (dict) text = text.replace(/^import (\w+) from '\.\/locales\/[\w-]+'$/m, `import $1 from './locales/${dict}'`)
  writeFileSync(path, text)
}
