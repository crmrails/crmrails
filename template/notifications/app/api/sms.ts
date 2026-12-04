// crmrails:public
// Replies to our SMS (crmrails add notifications --channels sms): set <APP_URL>/api/sms/inbound/<SMS_WEBHOOK_SECRET> as the
// number's "A message comes in" webhook at Twilio. Each request must carry Twilio's signature (X-Twilio-Signature, made
// with TWILIO_AUTH_TOKEN over that URL); a wrong path or signature: 404, nothing changes.
// STOP (STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT) stops SMS to that number, START (UNSTOP, YES) allows them again; the
// person's other notifications go by e-mail meanwhile. The text of other replies is not stored (incoming replies are not built).
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { timingSafeEqual } from 'node:crypto'
import { rateLimit } from './_guard'
import { phoneOf, stopSms } from './_notify'
import { twilioSigned } from './_sms'

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const STOP = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'СТОП']
const START = ['START', 'UNSTOP', 'YES']

export const smsRoutes = new Hono().post('/inbound/:secret', rateLimit({ max: 300, windowSec: 60 }), async (c) => {
  const secret = process.env.SMS_WEBHOOK_SECRET ?? ''
  if (secret.length < 16 || !same(c.req.param('secret'), secret)) throw new HTTPException(404, { message: 'not found' })
  const raw = await c.req.parseBody()
  const form = Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'))
  const url = process.env.APP_URL ? `${process.env.APP_URL.replace(/\/$/, '')}/api/sms/inbound/${secret}` : c.req.url
  if (!twilioSigned(url, form, c.req.header('x-twilio-signature') ?? '')) throw new HTTPException(404, { message: 'not found' })
  const phone = phoneOf(form.From ?? '')
  const word = (form.Body ?? '').trim().toUpperCase()
  if (phone && STOP.includes(word)) await stopSms(phone, true)
  else if (phone && START.includes(word)) await stopSms(phone, false)
  return c.body('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', 200, { 'content-type': 'text/xml' })
})
