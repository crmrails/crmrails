// SMS (crmrails add notifications --channels sms): a confirmed number first, the daily limits, STOP. Nothing is sent to
// the provider (NODE_ENV=test); the code is read back from the outbox.
import { afterAll, expect, test } from 'bun:test'
import { and, count, desc, eq, ne } from 'drizzle-orm'
import { createHmac } from 'node:crypto'
import { db } from '../db/client'
import { mailOutbox } from '../db/schema'
import { api } from '../api'
import { notify } from '../api/_notify'
import { as } from './harness'

const saved = { ...process.env }
afterAll(() => {
  for (const k of ['SMS_DAILY_PER_PERSON', 'SMS_DAILY_MAX', 'SMS_WEBHOOK_SECRET', 'TWILIO_AUTH_TOKEN', 'APP_URL']) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const smsTo = async (phone: string) => (await db.select({ n: count() }).from(mailOutbox).where(and(eq(mailOutbox.channel, 'sms'), eq(mailOutbox.to, phone), ne(mailOutbox.status, 'limited'))))[0].n
const codeSentTo = async (phone: string) => (await db.select().from(mailOutbox).where(and(eq(mailOutbox.to, phone), eq(mailOutbox.kind, 'verify'))).orderBy(desc(mailOutbox.id)).limit(1))[0]?.text.match(/\d{6}/)?.[0] ?? ''

/** A confirmed number for a new manager, with reminders by SMS. */
async function withPhone(phone: string) {
  const a = await as('manager')
  expect((await a.request('POST', '/notify/phone', { phone: 'not a number' })).status).toBe(400)
  expect((await a.request('POST', '/notify/phone', { phone })).status).toBe(200)
  const number = phone.replace(/[\s()-]/g, '')
  expect((await a.request('PUT', '/notify', { choices: { reminder: 'sms' } })).status).toBe(400)
  const code = await codeSentTo(number)
  expect((await a.request('POST', '/notify/phone/confirm', { code: code === '000000' ? '111111' : '000000' })).status).toBe(400)
  expect((await a.request('POST', '/notify/phone/confirm', { code })).status).toBe(200)
  expect((await a.request('PUT', '/notify', { choices: { reminder: 'sms' } })).status).toBe(200)
  return { a, number }
}

test('SMS go only to a confirmed number, and at most SMS_DAILY_PER_PERSON a day; the rest by e-mail', async () => {
  process.env.SMS_DAILY_PER_PERSON = '3'
  const { a, number } = await withPhone('+49 170 1110001')
  expect(await notify(a.user, { kind: 'reminder', text: 'Soon' })).toMatchObject({ channel: 'sms', to: number })
  for (let i = 0; i < 4; i++) await notify(a.user, { kind: 'reminder', text: 'Soon' })
  // The code was one; two reminders more reached the limit of 3; the others went by e-mail.
  expect(await smsTo(number)).toBe(3)
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('email')
  expect((await a.request('POST', '/notify/phone', { phone: number })).status).toBe(429)
  delete process.env.SMS_DAILY_PER_PERSON
})

test('the whole app stops sending SMS at SMS_DAILY_MAX', async () => {
  const { a } = await withPhone('+49 170 1110002')
  process.env.SMS_DAILY_MAX = '1'
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('email')
  delete process.env.SMS_DAILY_MAX
})

test('STOP from the number (signed by Twilio) stops SMS; a forged one changes nothing; START allows them again', async () => {
  const { a, number } = await withPhone('+49 170 1110003')
  process.env.SMS_WEBHOOK_SECRET = 'test-sms-secret-0123456789'
  process.env.TWILIO_AUTH_TOKEN = 'test-twilio-token'
  process.env.APP_URL = 'https://crm.example.test'
  const reply = (word: string, signature?: string) => {
    const form = { From: number, Body: word }
    const url = 'https://crm.example.test/api/sms/inbound/test-sms-secret-0123456789'
    const signed = createHmac('sha1', 'test-twilio-token').update(url + Object.keys(form).sort().map((k) => k + form[k as keyof typeof form]).join('')).digest('base64')
    return api.request('/api/sms/inbound/test-sms-secret-0123456789', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature ?? signed }, body: new URLSearchParams(form).toString() }, { ip: 'test-sms' })
  }
  expect((await reply('STOP', 'forged')).status).toBe(404)
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('sms')
  expect((await reply('STOP')).status).toBe(200)
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('email')
  await reply('START')
  expect((await notify(a.user, { kind: 'reminder', text: 'Soon' }))?.channel).toBe('sms')
})
