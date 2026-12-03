// Text people see: t('English text') in pages, e-mails and server-rendered pages.
// The English text is the key; translations live in app/locales/ru.ts. Missing ones fall back to English.
//   t('Contacts')                                   → 'Контакты' when LANG is 'ru'
//   t('{n} contacts imported', { n: 5 })            → values replace {name}
// `crmrails create --lang ru` sets LANG; in a ru app `crmrails check` warns about texts missing from the dictionary.
// Used by the server and the browser alike, so it reads no environment variables.
import ru from './locales/ru'

export const LANG = 'en' as 'en' | 'ru'
export const LOCALE = LANG === 'ru' ? 'ru-RU' : 'en-US'

const dictionary: Record<string, string> = LANG === 'ru' ? ru : {}

export function t(text: string, vars?: Record<string, string | number>): string {
  const out = dictionary[text] ?? text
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
  if (missing) return t('{what} not found', { what: t(missing[1]) })
  const exists = message.match(/^(.+) already exists$/)
  if (exists) return t('{what} already exists', { what: t(exists[1]) })
  return message
}
