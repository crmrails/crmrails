#!/usr/bin/env node
// A fake Telegram Bot API and a fake Twilio for the smoke test of notifications (not copied into apps).
//   POST /bot<token>/sendMessage   { chat_id, text }      → { ok: true, result: { message_id } }; 401 for another token;
//                                                          403 "bot was blocked by the user" for a chat in /_block
//   POST /bot<token>/setWebhook    { url, secret_token }  → { ok: true, result: true }
//   POST /2010-04-01/Accounts/<sid>/Messages.json  form To, Body, From|MessagingServiceSid, Basic auth sid:token
//                                                          → 201 { sid, status: 'queued' }; 401 on wrong auth;
//                                                          400 { code: 21610 } for a number in /_stop
//   POST /_fail?n=2      the next 2 deliveries (either API) answer 500
//   POST /_block?chat=1  that chat has blocked the bot;  POST /_stop?to=+49…  that number replied STOP
//   GET  /_log           every delivery taken: { telegram: [{ chat, text }], sms: [{ to, body, from }], webhooks: [...], failed: n }
// Settings: FAKE_TELEGRAM_TOKEN, FAKE_TWILIO_SID, FAKE_TWILIO_TOKEN. Usage: node scripts/fake-notify.mjs <port>
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 4030)
const TOKEN = process.env.FAKE_TELEGRAM_TOKEN ?? 'fake-bot-token'
const SID = process.env.FAKE_TWILIO_SID ?? 'ACfake'
const AUTH = process.env.FAKE_TWILIO_TOKEN ?? 'fake-twilio-token'
const log = { telegram: [], sms: [], webhooks: [], failed: 0 }
let failNext = 0
const blocked = new Set()
const stopped = new Set()

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/_log') return send(res, 200, log)
  if (url.pathname === '/_fail') {
    failNext = Number(url.searchParams.get('n') ?? 1)
    return send(res, 200, { ok: true })
  }
  if (url.pathname === '/_block') {
    blocked.add(String(url.searchParams.get('chat')))
    return send(res, 200, { ok: true })
  }
  if (url.pathname === '/_stop') {
    stopped.add(String(url.searchParams.get('to')))
    return send(res, 200, { ok: true })
  }
  const bot = url.pathname.match(/^\/bot([^/]+)\/(sendMessage|setWebhook)$/)
  if (bot && req.method === 'POST') {
    if (bot[1] !== TOKEN) return send(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' })
    const body = JSON.parse(raw || '{}')
    if (bot[2] === 'setWebhook') {
      log.webhooks.push({ url: body.url, secret: body.secret_token })
      return send(res, 200, { ok: true, result: true })
    }
    if (failNext > 0) {
      failNext--
      log.failed++
      return send(res, 500, { ok: false, error_code: 500, description: 'Internal Server Error' })
    }
    if (blocked.has(String(body.chat_id))) return send(res, 403, { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' })
    log.telegram.push({ chat: String(body.chat_id), text: body.text })
    return send(res, 200, { ok: true, result: { message_id: log.telegram.length } })
  }
  const twilio = url.pathname.match(/^\/2010-04-01\/Accounts\/([^/]+)\/Messages\.json$/)
  if (twilio && req.method === 'POST') {
    const auth = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString('utf8')
    if (twilio[1] !== SID || auth !== `${SID}:${AUTH}`) return send(res, 401, { code: 20003, message: 'Authenticate', status: 401 })
    const form = Object.fromEntries(new URLSearchParams(raw))
    if (failNext > 0) {
      failNext--
      log.failed++
      return send(res, 500, { code: 20500, message: 'Internal Server Error', status: 500 })
    }
    if (stopped.has(form.To)) return send(res, 400, { code: 21610, message: 'Attempt to send to unsubscribed recipient', status: 400 })
    log.sms.push({ to: form.To, body: form.Body, from: form.From ?? form.MessagingServiceSid })
    return send(res, 201, { sid: `SM${log.sms.length}`, status: 'queued' })
  }
  send(res, 404, { error: 'not found' })
}).listen(port, '127.0.0.1')
