// Telegram (crmrails add notifications --channels telegram): the connect code, the webhook's secret, the channel choice.
// The webhook is called in-process; nothing is sent to Telegram (NODE_ENV=test).
import { afterAll, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { notifyContacts, notifyCodes } from '../db/schema'
import { api } from '../api'
import { notify } from '../api/_notify'
import { as } from './harness'

const before = process.env.TELEGRAM_WEBHOOK_SECRET
const SECRET = 'test-webhook-secret-0123456789'
process.env.TELEGRAM_WEBHOOK_SECRET = SECRET
afterAll(() => {
  if (before === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET
  else process.env.TELEGRAM_WEBHOOK_SECRET = before
})

/** What Telegram posts when someone writes to the bot. */
const hook = (text: string, chat: number, { path = SECRET, header = SECRET } = {}) =>
  api.request(`/api/telegram/webhook/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': header }, body: JSON.stringify({ message: { text, chat: { id: chat } } }) }, { ip: 'test-telegram' })
const chatOf = async (userId: number) => (await db.select().from(notifyContacts).where(and(eq(notifyContacts.person, 'user'), eq(notifyContacts.personId, userId))))[0]?.telegramChatId ?? null
const codeOf = (url: string) => new URL(url).searchParams.get('start') ?? ''

test('Connect Telegram: the code binds the chat of whoever asked for it, once; a wrong secret changes nothing', async () => {
  const a = await as('manager')
  const b = await as('manager')
  const link = await a.request('POST', '/notify/telegram')
  expect(link.status).toBe(200)
  const code = codeOf(link.body.url)
  expect(code.length).toBeGreaterThanOrEqual(16)
  expect((await hook(`/start ${code}`, 111, { path: 'wrong-secret-0123456789' })).status).toBe(404)
  expect((await hook(`/start ${code}`, 111, { header: 'wrong-secret-0123456789' })).status).toBe(404)
  expect(await chatOf(a.user.id)).toBeNull()
  expect((await hook(`/start ${code}`, 111)).status).toBe(200)
  expect(await chatOf(a.user.id)).toBe('111')
  // Used: another chat cannot take it.
  await hook(`/start ${code}`, 222)
  expect(await chatOf(a.user.id)).toBe('111')
  // B's code binds B, whatever B's request named.
  const other = await b.request('POST', '/notify/telegram', { userId: a.user.id, personId: a.user.id })
  await hook(`/start ${codeOf(other.body.url)}`, 333)
  expect(await chatOf(a.user.id)).toBe('111')
  expect(await chatOf(b.user.id)).toBe('333')
})

test('an expired code binds nothing', async () => {
  const a = await as('manager')
  const code = codeOf((await a.request('POST', '/notify/telegram')).body.url)
  await db.update(notifyCodes).set({ expiresAt: new Date(Date.now() - 1000) }).where(and(eq(notifyCodes.person, 'user'), eq(notifyCodes.personId, a.user.id)))
  await hook(`/start ${code}`, 444)
  expect(await chatOf(a.user.id)).toBeNull()
})

test('reminders go to Telegram once chosen, other kinds by e-mail; /stop sends them by e-mail again', async () => {
  const a = await as('manager')
  expect((await a.request('PUT', '/notify', { choices: { reminder: 'telegram' } })).status).toBe(400)
  await hook(`/start ${codeOf((await a.request('POST', '/notify/telegram')).body.url)}`, 555)
  expect((await a.request('PUT', '/notify', { choices: { reminder: 'telegram' } })).status).toBe(200)
  expect(await notify(a.user, { kind: 'reminder', text: 'Soon' })).toMatchObject({ channel: 'telegram', to: '555' })
  expect((await notify(a.user, { kind: 'booking', text: 'Booked' }))?.channel).toBe('email')
  // By address too: a reminder to this person's e-mail reaches their Telegram.
  expect((await notify(a.user.email, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('telegram')
  await hook('/stop', 555)
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('email')
})
