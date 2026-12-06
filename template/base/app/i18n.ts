// Text people see: t('English text') in pages, e-mails and server-rendered pages.
// The English text is the key; the translations of the app's language are in the dictionary imported below
// (app/locales/<LANG>.ts). Missing ones fall back to English.
//   t('Contacts')                                   → 'Contactos' when LANG is 'es'
//   t('{n} contacts imported', { n: 5 })            → values replace {name}; a translation 'one|other' picks a form by n
// `crmrails create --lang es` and `crmrails lang es` set the constants and the import; `crmrails check` warns about texts
// missing from the dictionary. Used by the server and the browser alike, so it reads no environment variables.
import texts from './locales/ru'

export const LANG = 'en' as 'en' | 'ru' | 'es' | 'de' | 'pt' | 'fr'
/** Dates, times, numbers and money are formatted for this locale (Intl): 'es-MX', 'de-AT', 'en-GB'… */
export const LOCALE = 'en-US'
/** The currency of money() and print forms when none is given (ISO code). */
export const CURRENCY = 'USD'
/** The first column of calendars: 1 Monday … 7 Sunday (Monday unless --locale gives a Sunday-first one: en-US, pt-BR). */
export const WEEK_START = 1 as number

const dictionary: Record<string, string> = LANG === 'en' ? {} : texts

/** A day 'YYYY-MM-DD' as the app's language writes it, for e-mails and messages: '2026-03-05' → 'Mar 5, 2026', '5 mar 2026'. */
export const shownDay = (day: string) => new Intl.DateTimeFormat(LOCALE, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`))

const plural = new Intl.PluralRules(LOCALE)

export function t(text: string, vars?: Record<string, string | number>): string {
  let out = dictionary[text] ?? text
  // 'un elemento|{n} elementos': the first form when n is one, the last otherwise (Intl.PluralRules of LOCALE).
  if (vars && 'n' in vars && out.includes('|')) {
    const forms = out.split('|')
    out = forms[plural.select(Number(vars.n)) === 'one' ? 0 : forms.length - 1]
  }
  return vars ? out.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m)) : out
}

/**
 * An error message from the server, translated. Server code keeps English; the static messages
 * (and the patterns below) have keys in the dictionary.
 */
export function translateError(message: string): string {
  if (dictionary[message]) return dictionary[message]
  const retry = message.match(/^too many requests, try again in (\d+) s$/)
  if (retry) return t('too many requests, try again in {retry} s', { retry: retry[1] })
  const missing = message.match(/^(.+) not found$/)
  // A row of someone else is "not found" too (a 404 never says whose it is): say both.
  if (missing) {
    const text = t('{what} not found or not yours', { what: t(missing[1]) })
    return text.charAt(0).toLocaleUpperCase() + text.slice(1)
  }
  const exists = message.match(/^(.+) already exists$/)
  if (exists) return t('{what} already exists', { what: t(exists[1]) })
  return message
}
