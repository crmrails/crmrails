// The outbox: every message to a person (e-mail, Telegram, SMS) is a row of mail_outbox (app/db/mail.ts), stored first.
//   await sendMail({ to, subject, text, html?, replyTo?, headers? })   an e-mail (sign-in links, invites: always e-mail)
//   await notify(person, { kind, subject, text, link })                app/api/_notify.ts: the channel the person chose
// Delivery: one fetch per message, after the response is sent; status becomes 'sent' or 'failed'.
//   - NODE_ENV=test, or no provider for the channel: status 'logged', nothing leaves the machine (one console line in dev).
//   - E-mail: MAIL_PROVIDER=resend (RESEND_API_KEY) or postmark (POSTMARK_TOKEN), from MAIL_FROM. Other channels: CHANNELS below.
// A failed message is tried again after 1, 2, 4 and 8 minutes (OUTBOX_BACKOFF_MS, default 60000, doubles), 5 tries in all:
// at server start, on the next message and once a minute. A row is claimed ('sending') before it is sent, so two retries
// never send it twice. Admins see every row and the failures on /#/outbox (app/api/outbox.ts); a message that failed its
// last try also goes to the error log (app/api/_errors.ts: the owner hears of it, crmrails logs shows it).
// RESEND_API_URL / POSTMARK_API_URL point at another address of the same API (a test server); unset: the provider's own.
import { and, eq, inArray, isNull, lt, lte, or } from 'drizzle-orm'
import { db } from '../db/client'
import { mailOutbox } from '../db/schema'
import { deliveryCause, recordError } from './_errors'
// crmrails:channel-imports

export type Mail = { to: string; subject: string; text: string; html?: string; replyTo?: string; headers?: Record<string, string> }
export type OutboxRow = typeof mailOutbox.$inferSelect
export type Message = Mail & { channel: string; kind?: string | null }

/**
 * A way to reach people. ready: its provider is configured (else rows stay 'logged'). send throws when it failed; an error
 * with permanent: true (a blocked bot, a number that opted out) is not tried again. It may answer the service's id of the
 * message (kept as providerId).
 */
export type Channel = { ready: () => boolean; send: (row: OutboxRow) => Promise<string | void> }

export const MAIL_MAX_ATTEMPTS = 5
const backoffMs = () => Number(process.env.OUTBOX_BACKOFF_MS) || 60_000
/** How long a 'sending' row may take before a retry treats it as lost. */
const LEASE_MS = 10 * 60_000

/** fetch used for e-mail delivery; tests replace it. */
export const mailer = { fetch: (input: string, init: RequestInit) => fetch(input, init) }

type Provider = (row: OutboxRow, from: string) => Promise<void>

const providers: Record<string, Provider> = {
  resend: async (row, from) => {
    const res = await mailer.fetch(`${process.env.RESEND_API_URL ?? 'https://api.resend.com'}/emails`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.RESEND_API_KEY ?? ''}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: row.to, subject: row.subject, text: row.text, html: row.html ?? undefined, reply_to: row.replyTo ?? undefined, headers: row.headers ?? undefined }),
    })
    if (!res.ok) throw new Error(`resend answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
  },
  postmark: async (row, from) => {
    const res = await mailer.fetch(`${process.env.POSTMARK_API_URL ?? 'https://api.postmarkapp.com'}/email`, {
      method: 'POST',
      headers: { 'x-postmark-server-token': process.env.POSTMARK_TOKEN ?? '', accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        From: from,
        To: row.to,
        Subject: row.subject,
        TextBody: row.text,
        HtmlBody: row.html ?? undefined,
        ReplyTo: row.replyTo ?? undefined,
        Headers: Object.entries(row.headers ?? {}).map(([Name, Value]) => ({ Name, Value })),
      }),
    })
    if (!res.ok) throw new Error(`postmark answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
  },
}

/** The channels of this app. crmrails add notifications --channels telegram,sms adds the others (app/api/_telegram.ts, _sms.ts). */
export const CHANNELS: Record<string, Channel> = {
  email: {
    ready: () => !!providers[process.env.MAIL_PROVIDER ?? ''],
    send: (row) => providers[process.env.MAIL_PROVIDER ?? ''](row, process.env.MAIL_FROM ?? 'no-reply@localhost'),
  },
  // crmrails:channels
}

/** The channel when its messages may leave the machine now, else null. */
function live(channel: string): Channel | null {
  const c = CHANNELS[channel]
  return process.env.NODE_ENV !== 'test' && c?.ready() ? c : null
}

const errorText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 500)

async function deliver(id: number) {
  const now = new Date()
  // Claim the row: only one delivery at a time, and never one that is sent already.
  const [row] = await db
    .update(mailOutbox)
    .set({ status: 'sending', nextAt: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(mailOutbox.id, id), or(inArray(mailOutbox.status, ['queued', 'failed']), and(eq(mailOutbox.status, 'sending'), lte(mailOutbox.nextAt, now)))))
    .returning()
  if (!row) return
  const channel = live(row.channel)
  const attempts = row.attempts + 1
  try {
    if (!channel) throw new Error(`no provider for ${row.channel} now`)
    const providerId = await channel.send(row)
    await db.update(mailOutbox).set({ status: 'sent', attempts, error: null, nextAt: null, sentAt: new Date(), providerId: providerId || null }).where(eq(mailOutbox.id, id))
  } catch (e) {
    const last = attempts >= MAIL_MAX_ATTEMPTS || (e as { permanent?: boolean })?.permanent === true
    await db
      .update(mailOutbox)
      .set({ status: 'failed', attempts: last ? Math.max(attempts, MAIL_MAX_ATTEMPTS) : attempts, error: errorText(e), nextAt: last ? null : new Date(Date.now() + backoffMs() * 2 ** (attempts - 1)) })
      .where(eq(mailOutbox.id, id))
    if (last) void recordError({ kind: 'mail', place: row.channel, error: e, cause: (e as { permanent?: boolean })?.permanent ? 'refused' : deliveryCause(errorText(e)), detail: { what: row.kind ?? '', attempts } })
  }
}

/** Store a message for any channel and send it in the background. Returns the outbox row. */
export async function queueMessage(message: Message, { status }: { status?: 'limited' } = {}): Promise<OutboxRow> {
  const channel = live(message.channel)
  const [row] = await db
    .insert(mailOutbox)
    .values({ ...message, status: status ?? (channel ? 'queued' : 'logged') })
    .returning()
  if (status) return row
  if (!channel) {
    // In production the console is the platform's log: the message's number only, never its address or text.
    if (process.env.NODE_ENV === 'production') console.log(`[${message.channel}] message ${row.id} not sent: no provider set`)
    else if (process.env.NODE_ENV !== 'test') console.log(`[${message.channel}] not sent (no provider set): to ${message.to} — ${message.subject || message.text.slice(0, 60)}`)
    return row
  }
  void deliver(row.id)
  void retryFailedMail()
  return row
}

/** Store the e-mail and send it in the background. Returns the outbox row. */
export async function sendMail(mail: Mail): Promise<OutboxRow> {
  return queueMessage({ ...mail, channel: 'email' })
}

let timer: ReturnType<typeof setInterval> | null = null

/**
 * Send failed messages whose time has come again (at most MAIL_MAX_ATTEMPTS tries each). server.ts calls it at start, which
 * also starts the check once a minute; queueMessage calls it too.
 */
export async function retryFailedMail({ now = new Date() }: { now?: Date } = {}) {
  if (process.env.NODE_ENV === 'test') return
  if (!timer) {
    timer = setInterval(() => void retryFailedMail(), Math.min(60_000, backoffMs()))
    timer.unref?.()
  }
  const rows = await db
    .select({ id: mailOutbox.id })
    .from(mailOutbox)
    .where(
      or(
        and(eq(mailOutbox.status, 'failed'), lt(mailOutbox.attempts, MAIL_MAX_ATTEMPTS), or(isNull(mailOutbox.nextAt), lte(mailOutbox.nextAt, now))),
        and(eq(mailOutbox.status, 'sending'), lte(mailOutbox.nextAt, now)),
      ),
    )
  for (const r of rows) void deliver(r.id)
}
