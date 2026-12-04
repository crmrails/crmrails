// SMS (crmrails add notifications --channels sms): one fetch per message. SMS_PROVIDER=twilio with TWILIO_ACCOUNT_SID,
// TWILIO_AUTH_TOKEN and TWILIO_FROM (your number +15551234567, or a Messaging Service SID MG…); TWILIO_API_URL replaces
// https://api.twilio.com. Another provider (Vonage, MessageBird) is one more entry in PROVIDERS: crmrails help notifications.
// Cost: every SMS is paid per part of 160 Latin or 70 Cyrillic characters (_notify.ts cuts texts at 320); the daily limits
// SMS_DAILY_PER_PERSON and SMS_DAILY_MAX in _notify.ts cap what a busy day or a misused form can spend.
// This file imports nothing from _mail.ts or _notify.ts but types: _mail.ts lists it in CHANNELS.
import { eq } from 'drizzle-orm'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { db } from '../db/client'
import { notifyContacts } from '../db/schema'
import type { Channel, OutboxRow } from './_mail'

/** fetch for the SMS provider; tests replace it. */
export const smsApi = { fetch: (input: string, init: RequestInit) => fetch(input, init) }

/** Twilio error codes after which trying again cannot help: opted out (21610), not a valid or mobile number. */
const TWILIO_FINAL = new Set([21211, 21408, 21610, 21612, 21614])

const PROVIDERS: Record<string, { ready: () => boolean; send: (row: OutboxRow) => Promise<void> }> = {
  twilio: {
    ready: () => !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM),
    async send(row) {
      const sid = process.env.TWILIO_ACCOUNT_SID ?? ''
      const from = process.env.TWILIO_FROM ?? ''
      const form = new URLSearchParams({ To: row.to, Body: row.text, ...(from.startsWith('MG') ? { MessagingServiceSid: from } : { From: from }) })
      const base = (process.env.TWILIO_API_URL || 'https://api.twilio.com').replace(/\/$/, '')
      const res = await smsApi.fetch(`${base}/2010-04-01/Accounts/${sid}/Messages.json`, {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN ?? ''}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      })
      if (res.ok) return
      const answer = await res.text()
      let code = 0
      try {
        code = Number((JSON.parse(answer) as { code?: number }).code ?? 0)
      } catch {}
      // 21610: the number replied STOP to this sender: no SMS to it until it sends START.
      if (code === 21610) await db.update(notifyContacts).set({ smsStoppedAt: new Date(), updatedAt: new Date() }).where(eq(notifyContacts.phone, row.to))
      throw Object.assign(new Error(`twilio answered ${res.status}: ${answer.slice(0, 200)}`), { permanent: TWILIO_FINAL.has(code) })
    },
  },
}

const provider = () => PROVIDERS[process.env.SMS_PROVIDER ?? '']

export const sms: Channel = {
  ready: () => !!provider()?.ready(),
  send: (row) => provider().send(row),
}

/** A request really comes from Twilio: X-Twilio-Signature is HMAC-SHA1 of the URL and the sorted form fields. */
export function twilioSigned(url: string, form: Record<string, string>, signature: string) {
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!token) return false
  const data = url + Object.keys(form).sort().map((k) => k + form[k]).join('')
  const expected = Buffer.from(createHmac('sha1', token).update(data).digest('base64'))
  const given = Buffer.from(signature)
  return expected.length === given.length && timingSafeEqual(expected, given)
}
