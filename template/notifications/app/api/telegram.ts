// crmrails:public
// The Telegram bot's webhook (crmrails add notifications --channels telegram): Telegram posts each message sent to the bot
// to /api/telegram/webhook/<TELEGRAM_WEBHOOK_SECRET> with the header X-Telegram-Bot-Api-Secret-Token: <the same secret>
// (bun app/api/_telegram.ts registers both). A wrong path or header: 404, nothing changes.
// "/start <code>" from the "Connect Telegram" link binds that chat to the person the code was made for (once, 15 minutes);
// "/stop" disconnects it. Other messages are not stored (incoming replies are not built).
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { timingSafeEqual } from 'node:crypto'
import { rateLimit } from './_guard'
import { bindTelegram, unbindChat } from './_notify'
import { queueMessage } from './_mail'
import { t } from '../i18n'

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

type Update = { message?: { text?: string; chat?: { id?: number | string } } }

export const telegramRoutes = new Hono().post('/webhook/:secret', rateLimit({ max: 300, windowSec: 60 }), async (c) => {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET ?? ''
  if (secret.length < 16 || !same(c.req.param('secret'), secret) || !same(c.req.header('x-telegram-bot-api-secret-token') ?? '', secret)) {
    throw new HTTPException(404, { message: 'not found' })
  }
  const update: Update = await c.req.json().catch(() => ({}))
  const text = update.message?.text?.trim() ?? ''
  const chatId = update.message?.chat?.id
  if (chatId === undefined || chatId === null) return c.json({ ok: true })
  const chat = String(chatId)
  const start = text.match(/^\/start(?:@\w+)?\s+([A-Za-z0-9_-]{16,64})$/)
  if (start) {
    const bound = await bindTelegram(start[1], chat)
    await queueMessage({ channel: 'telegram', kind: 'connect', to: chat, subject: '', text: bound ? t('Connected: notifications you choose will come here. To stop, send /stop.') : t('This link is used or expired. Open "Connect Telegram" in the app again.') })
  } else if (/^\/stop\b/.test(text)) {
    await unbindChat(chat)
    await queueMessage({ channel: 'telegram', kind: 'connect', to: chat, subject: '', text: t('Disconnected: notifications go by e-mail now.') })
  }
  return c.json({ ok: true })
})
