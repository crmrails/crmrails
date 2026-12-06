// A problem of the error log (app/db/errors.ts) in plain words, for the owner: what happened and what to do. Used by the
// Problems page and by the message to the owner (app/api/_errors.ts). Built only from the kind of problem, the place and
// the cause, never from the error message, so it carries no data of the app's people.
import { t } from './i18n'

export type ProblemFacts = {
  kind: string
  place: string
  cause?: string | null
  level?: string
  detail?: Record<string, string | number> | null
}

/** 'GET /api/deals/:id' → 'deals': the part of the app a route belongs to. */
function areaOf(place: string) {
  const path = place.split(' ')[1] ?? place
  const part = path.replace(/^\/api\//, '').split('/')[0] || path
  const name = part.charAt(0).toUpperCase() + part.slice(1)
  return t(name)
}

/** The channel of a message in words, and the settings that make it work. */
function channelOf(channel: string) {
  if (channel === 'telegram') return { name: t('Telegram'), settings: 'TELEGRAM_BOT_TOKEN' }
  if (channel === 'sms') return { name: t('SMS'), settings: 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN' }
  return { name: t('E-mail'), settings: 'MAIL_PROVIDER, RESEND_API_KEY / POSTMARK_TOKEN' }
}

const ASK = () => t('Ask your developer to look at it; the details below are for them.')

/** { title: what happened, todo: what the owner can do }. */
export function plainProblem(p: ProblemFacts): { title: string; todo: string } {
  const seconds = (Number(p.detail?.ms ?? 0) / 1000).toFixed(1)
  switch (p.kind) {
    case 'request': {
      const area = areaOf(p.place)
      const method = p.place.split(' ')[0]
      const title =
        method === 'POST'
          ? t('Saving in “{area}” failed with an error', { area })
          : method === 'DELETE'
            ? t('Deleting in “{area}” failed with an error', { area })
            : method === 'PATCH' || method === 'PUT'
              ? t('Saving changes in “{area}” failed with an error', { area })
              : t('Opening “{area}” failed with an error', { area })
      return { title, todo: t('People saw an error message there. {ask}', { ask: ASK() }) }
    }
    case 'job':
      return { title: t('The scheduled job “{name}” failed', { name: p.place }), todo: t('It runs again at its next time. {ask}', { ask: ASK() }) }
    case 'reminder':
      return { title: t('The reminders “{name}” could not be sent', { name: p.place }), todo: t('People may not get these reminders. {ask}', { ask: ASK() }) }
    case 'mail': {
      const { name, settings } = channelOf(p.place)
      const what = p.detail?.what === 'reminder' ? t('Reminders by {channel}', { channel: name }) : t('Messages by {channel}', { channel: name })
      const why =
        p.cause === 'key'
          ? t('the service rejects the key')
          : p.cause === 'refused'
            ? t('the service refused them')
            : p.cause === 'limit'
              ? t('the service says too many were sent')
              : p.cause === 'service-down'
                ? t('the service had a failure')
                : p.cause === 'no-provider'
                  ? t('the service is not set up')
                  : t('the service could not be reached')
      return { title: t('{what} could not be sent: {why}', { what, why }), todo: t('Ask your developer to check the settings {settings}.', { settings }) }
    }
    case 'payment':
      if (p.cause === 'signature-once') return { title: t('A payment confirmation from {provider} was refused: the signature does not match', { provider: p.place }), todo: t('Nothing is broken if it is rare: anyone can send such a request. If it repeats, the app tells you.') }
      return p.cause === 'signature'
        ? { title: t('Payment confirmations from {provider} are refused: the signature does not match', { provider: p.place }), todo: t('Payments may stay unpaid in the app. Ask your developer to check the webhook secret of {provider}.', { provider: p.place }) }
        : { title: t('Payment confirmations from {provider} failed', { provider: p.place }), todo: t('Payments may stay unpaid in the app. {ask}', { ask: ASK() }) }
    case 'start':
      return { title: t('The app could not start: updating the database failed'), todo: t('Ask your developer before you try again.') }
    case 'slow-request':
      return { title: t('A page is slow: “{area}” took {s} s', { area: areaOf(p.place), s: seconds }), todo: t('Nothing is broken. If people find it slow, ask your developer to speed it up.') }
    case 'slow-query':
      return { title: t('A database query took {s} s', { s: seconds }), todo: t('Nothing is broken. If people find it slow, ask your developer to speed it up.') }
    default:
      return { title: t('Something failed in the background'), todo: ASK() }
  }
}

/** Who it happened to, in words: 'manager, visitor' (a job or a message: the app itself). */
export const whoOf = (roles: string[] | null | undefined) => (roles?.length ? roles.map((r) => t(r)).join(', ') : t('the app itself'))
