// Telegram through the Bot API (crmrails add notifications --channels telegram): one fetch (sendMessage) per message.
// .env: TELEGRAM_BOT_TOKEN (from @BotFather), TELEGRAM_BOT_USERNAME (the bot's name without @, for the t.me link),
// TELEGRAM_WEBHOOK_SECRET (16+ random letters and digits: the webhook's path and the secret_token Telegram sends back).
// Once after deploy (and after changing APP_URL or the secret): bun app/api/_telegram.ts — registers
// <APP_URL>/api/telegram/webhook/<secret> with Telegram (setWebhook). TELEGRAM_API_URL replaces https://api.telegram.org.
// This file imports nothing from _mail.ts or _notify.ts but types: _mail.ts lists it in CHANNELS.
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { notifyContacts } from '../db/schema'
import type { Channel } from './_mail'

const apiUrl = (method: string) => `${(process.env.TELEGRAM_API_URL || 'https://api.telegram.org').replace(/\/$/, '')}/bot${process.env.TELEGRAM_BOT_TOKEN ?? ''}/${method}`

/** fetch for the Bot API; tests replace it. */
export const telegramApi = { fetch: (input: string, init: RequestInit) => fetch(input, init) }

const post = (method: string, payload: unknown) => telegramApi.fetch(apiUrl(method), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

export const telegram: Channel = {
  ready: () => !!process.env.TELEGRAM_BOT_TOKEN,
  async send(row) {
    const res = await post('sendMessage', { chat_id: row.to, text: row.text.slice(0, 4096), link_preview_options: { is_disabled: true } })
    // Telegram's id of the message, kept in the outbox row (providerId) for questions to its support.
    if (res.ok) return String(((await res.json().catch(() => null)) as { result?: { message_id?: number } } | null)?.result?.message_id ?? '')
    const answer = (await res.text()).slice(0, 200)
    // 403: the person blocked the bot; 400 "chat not found": the chat is gone. Trying again cannot help: e-mail from now on.
    if (res.status === 403 || (res.status === 400 && /chat not found/i.test(answer))) {
      await db.update(notifyContacts).set({ telegramChatId: null, updatedAt: new Date() }).where(eq(notifyContacts.telegramChatId, row.to))
      throw Object.assign(new Error(`telegram answered ${res.status}: ${answer}; the chat is disconnected`), { permanent: true })
    }
    throw new Error(`telegram answered ${res.status}: ${answer}`)
  },
}

/** Tells Telegram where the webhook is (app/api/telegram.ts) and which secret it must send with each update. */
export async function setWebhook() {
  const base = process.env.APP_URL?.replace(/\/$/, '')
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET ?? ''
  if (!process.env.TELEGRAM_BOT_TOKEN || !base?.startsWith('https://') || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) {
    throw new Error('set TELEGRAM_BOT_TOKEN, APP_URL (https://…) and TELEGRAM_WEBHOOK_SECRET (16+ letters, digits, _ or -) first')
  }
  const res = await post('setWebhook', { url: `${base}/api/telegram/webhook/${secret}`, secret_token: secret, allowed_updates: ['message'] })
  if (!res.ok) throw new Error(`telegram answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
  return `${base}/api/telegram/webhook/…`
}

if (import.meta.main) console.log(`webhook set: ${await setWebhook()}`)
