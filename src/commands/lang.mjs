// crmrails lang <code> [--locale es-MX] [--currency MXN]: the interface language of an existing app. One language per app:
// LANG, LOCALE, CURRENCY, WEEK_START and the dictionary import in app/i18n.ts, <html lang>, crmrails.json "lang", and
// app/locales/<code>.ts: crmrails's own texts the app uses from its translations, the app's own texts (table and field
// names, labels, messages) as // TODO translate. A dictionary already there (switching back) keeps its entries.
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, listFiles, loadConfig, saveConfig } from '../lib/project.mjs'
import { TEMPLATE_DIR } from '../lib/paths.mjs'
import { FORMATS, LANGS, LANGUAGE_NAMES, baseDictionary, catalog, lit, localeFile, localeKeys, setI18nConstants, weekStart, defaultWeekStart, written } from '../lib/i18n.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { checkFormat } from './create.mjs'
import { RU as ACCOUNTS_RU } from './accounts.mjs'
import { RU as BOOKING_RU } from './booking.mjs'
import { DAYS_RU } from './booking-days.mjs'
import { CLASSES_RU } from './classes-pages.mjs'
import { RU as LEADS_RU } from './leads.mjs'
import { RU as NOTIFY_RU } from './notifications.mjs'
import { RU as PAYMENTS_RU } from './payments.mjs'
import { INVOICES_RU } from './invoices.mjs'
import { RU as TENANTS_RU } from './tenants.mjs'
import { REMINDER_RU } from './jobs.mjs'
import { TOTALS_RU } from './total.mjs'
import { VIEW_RU } from './view.mjs'
import { RIGHTS_RU } from '../lib/rights.mjs'
import { ru as EXAMPLE_RU } from '../examples/crm.mjs'

const USAGE = `usage: crmrails lang <${LANGS.join('|')}> [--locale es-MX] [--currency MXN]`
const unescape = (s) => s.replace(/\\(.)/g, '$1')

/** Every Russian text crmrails writes: template/base/app/locales/ru.ts and the RU tables of the generators. */
export function russianCatalog() {
  const out = {}
  for (const m of readFileSync(join(TEMPLATE_DIR, 'app', 'locales', 'ru.ts'), 'utf8').matchAll(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:\s*(['"])((?:\\.|(?!\3).)*)\3\s*,/gm)) out[unescape(m[2])] = unescape(m[4])
  return { ...out, ...ACCOUNTS_RU, ...BOOKING_RU, ...DAYS_RU, ...CLASSES_RU, ...LEADS_RU, ...NOTIFY_RU, ...PAYMENTS_RU, ...INVOICES_RU, ...TENANTS_RU, ...REMINDER_RU, ...TOTALS_RU, ...VIEW_RU, ...RIGHTS_RU, ...EXAMPLE_RU }
}

/** crmrails's texts in lang: English → translation. */
export const frameworkCatalog = (lang) => (lang === 'ru' ? russianCatalog() : lang === 'en' ? {} : catalog(lang))

/** String literals of the app's code (pages, API, jobs), unescaped: the texts it may show. */
function literals(root) {
  const out = new Set()
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules' || name === 'locales')) {
    if (!/\.tsx?$/.test(rel)) continue
    for (const m of readFileSync(join(root, 'app', rel), 'utf8').matchAll(/'((?:\\.|[^'\\\n])*)'|"((?:\\.|[^"\\\n])*)"/g)) out.add(unescape(m[1] ?? m[2]))
  }
  return out
}

/** Entries of app/locales/<lang>.ts: English → text, without the TODO ones. */
function entries(root, lang) {
  const path = join(root, localeFile(lang))
  const out = new Map()
  if (!existsSync(path)) return out
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*(['"])((?:\\.|(?!\1).)*)\1\s*:\s*(['"])((?:\\.|(?!\3).)*)\3\s*,?\s*(\/\/.*)?$/)
    if (m && !/TODO translate/.test(m[5] ?? '')) out.set(unescape(m[2]), unescape(m[4]))
  }
  return out
}

export function setLang(code, { locale = null, currency = null } = {}) {
  if (!code) throw new Error(USAGE)
  if (!LANGS.includes(code)) throw new Error(`${code}: the languages are ${LANGS.join(', ')} (crmrails help languages)`)
  checkFormat({ locale, currency })
  const root = findRoot()
  const config = loadConfig(root)
  const from = config.lang ?? 'en'
  const out = []

  let fromCrmrails = 0
  const todo = []
  if (code !== 'en') {
    const file = localeFile(code)
    const path = join(root, file)
    if (!existsSync(path)) {
      if (code === 'ru') copyFileSync(join(TEMPLATE_DIR, 'app', 'locales', 'ru.ts'), path)
      else writeFileSync(path, baseDictionary(code))
    }
    const have = localeKeys(root, code)
    const known = frameworkCatalog(code)
    const used = literals(root)
    // crmrails's own texts the code uses: its translations.
    for (const [en, text] of Object.entries(known)) {
      if (have.has(en) || !used.has(en)) continue
      insertAtMarker(root, { file, marker: 'locales', line: `${lit(en)}: ${lit(text)},` })
      have.add(en)
      fromCrmrails++
    }
    // The app's own texts (its names, labels and messages in the old dictionary, its t('…') texts): to translate.
    for (const en of [...(from === 'en' ? [] : entries(root, from).keys()), ...tKeys(root)]) {
      if (have.has(en) || written(en) || known[en]) continue
      insertAtMarker(root, { file, marker: 'locales', line: `${lit(en)}: ${lit(en)}, // TODO translate` })
      have.add(en)
      todo.push(en)
    }
  }
  // The same language again keeps the app's LOCALE and CURRENCY unless they are given.
  const now = readFileSync(join(root, 'app', 'i18n.ts'), 'utf8')
  const kept = (name) => (from === code ? now.match(new RegExp(`^export const ${name} = '([\\w-]+)'`, 'm'))?.[1] : null)
  const keptWeek = from === code ? Number(now.match(/^export const WEEK_START = (\d)/m)?.[1] ?? 0) || null : null
  // WEEK_START: from --locale when given; else the app's own (same language) or the language's default (Monday in English).
  const week = locale ? weekStart(locale) : (keptWeek ?? defaultWeekStart(code))
  const formats = { lang: code, locale: locale ?? kept('LOCALE') ?? FORMATS[code].locale, currency: (currency ?? kept('CURRENCY') ?? FORMATS[code].currency).toUpperCase(), week }
  setI18nConstants(root, formats)
  const html = join(root, 'app', 'ui', 'index.html')
  if (existsSync(html)) writeFileSync(html, readFileSync(html, 'utf8').replace(/<html lang="[\w-]+"/, `<html lang="${code}"`))
  saveConfig(root, { ...loadConfig(root), lang: code })

  out.push(`the interface is in ${LANGUAGE_NAMES[code]} now (was ${LANGUAGE_NAMES[from] ?? from}): app/i18n.ts LANG '${code}', LOCALE '${formats.locale}', CURRENCY '${formats.currency}'`)
  if (code !== 'en') out.push(`  ${localeFile(code)}: ${fromCrmrails} texts from crmrails's translations${todo.length ? `, ${todo.length} of the app's own with // TODO translate` : ''}`)
  // Texts written straight into the code in the old language (labels given in Russian) are not keys of any dictionary.
  const inCode = from !== code ? textsInCode(root) : []
  if (inCode.length) out.push(`  written in the code, not translated by the dictionary (labels given in the old language): ${inCode.slice(0, 12).map((x) => `'${x}'`).join(', ')}${inCode.length > 12 ? ` and ${inCode.length - 12} more` : ''}; change them where they are written (or the label= of the field)`)
  if (from !== 'en' && from !== code && existsSync(join(root, localeFile(from)))) out.push(`  ${localeFile(from)} stays (unused now); delete it if you will not switch back`)
  out.push('  one language for everyone: people cannot pick their own (crmrails help languages)')
  out.push('next: translate the TODO texts, then bunx crmrails check')
  console.log(out.join('\n'))
  return 0
}

/** The literal t('…') keys of the app's code. */
function tKeys(root) {
  const out = new Set()
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules' || name === 'locales')) {
    if (!/\.tsx?$/.test(rel) || /\.test\.tsx?$/.test(rel) || rel === 'i18n.ts') continue
    for (const m of readFileSync(join(root, 'app', rel), 'utf8').matchAll(/(?<![\w.$])t\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) out.add(unescape(m[2]))
  }
  return [...out]
}

/** t('…') keys written in a language (letters outside ASCII): they show as written whatever LANG is. */
const textsInCode = (root) => tKeys(root).filter(written)
