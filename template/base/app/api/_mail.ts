// Outgoing e-mail through an outbox table (app/db/mail.ts):
//   await sendMail({ to, subject, text, html?, replyTo?, headers? })
// Every message is stored first, so you can see what went out and what failed.
//   - NODE_ENV=test, or MAIL_PROVIDER not set: status 'logged', nothing leaves the machine (one console line in dev).
//   - MAIL_PROVIDER=resend (RESEND_API_KEY) or postmark (POSTMARK_TOKEN), from MAIL_FROM: delivered with fetch
//     after the response is sent; status becomes 'sent' or 'failed'.
// A failed message is retried at most 5 times: at server start and on the next sendMail once it is older than 60 s. One
// that failed its last try goes to the error log (app/api/_errors.ts: the owner hears of it, crmrails logs shows it).
// RESEND_API_URL / POSTMARK_API_URL point at another address of the same API (a test server); unset: the provider's own.
// No queue service and no SDK: one fetch per message.
import { and, eq, lt } from 'drizzle-orm'
import { db } from '../db/client'
import { mailOutbox } from '../db/schema'
import { deliveryCause, recordError } from './_errors'

export type Mail = { to: string; subject: string; text: string; html?: string; replyTo?: string; headers?: Record<string, string> }
type Row = typeof mailOutbox.$inferSelect

export const MAIL_MAX_ATTEMPTS = 5
const RETRY_AFTER_MS = 60_000

/** fetch used for delivery; tests replace it. */
export const mailer = { fetch: (input: string, init: RequestInit) => fetch(input, init) }

type Provider = (row: Row, from: string) => Promise<void>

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

/** The provider to send with, or null when mail must stay on this machine. */
function activeProvider(): Provider | null {
  if (process.env.NODE_ENV === 'test') return null
  return providers[process.env.MAIL_PROVIDER ?? ''] ?? null
}

async function deliver(id: number) {
  const provider = activeProvider()
  const [row] = await db.select().from(mailOutbox).where(eq(mailOutbox.id, id))
  if (!provider || !row || row.status === 'sent') return
  const attempts = row.attempts + 1
  try {
    await provider(row, process.env.MAIL_FROM ?? 'no-reply@localhost')
    await db.update(mailOutbox).set({ status: 'sent', attempts, error: null, sentAt: new Date() }).where(eq(mailOutbox.id, id))
  } catch (e) {
    const error = String((e as Error)?.message ?? e).slice(0, 500)
    await db.update(mailOutbox).set({ status: 'failed', attempts, error }).where(eq(mailOutbox.id, id))
    if (attempts >= MAIL_MAX_ATTEMPTS) void recordError({ kind: 'mail', place: 'email', error: e, cause: deliveryCause(error), detail: { provider: process.env.MAIL_PROVIDER ?? '', attempts } })
  }
}

/** Store the message and send it in the background. Returns the outbox row. */
export async function sendMail(mail: Mail): Promise<Row> {
  const provider = activeProvider()
  const [row] = await db
    .insert(mailOutbox)
    .values({ ...mail, status: provider ? 'queued' : 'logged' })
    .returning()
  if (!provider) {
    // In production the console is the platform's log: the message's number only, never its address or subject.
    if (process.env.NODE_ENV === 'production') console.log(`[mail] message ${row.id} not sent: MAIL_PROVIDER is not set`)
    else if (process.env.NODE_ENV !== 'test') console.log(`[mail] not sent (MAIL_PROVIDER is not set): to ${mail.to} — ${mail.subject}`)
    return row
  }
  void deliver(row.id)
  void retryFailedMail({ olderThanMs: RETRY_AFTER_MS })
  return row
}

/** Send failed messages again (at most MAIL_MAX_ATTEMPTS tries each). Called at server start and by sendMail. */
export async function retryFailedMail({ olderThanMs = 0 }: { olderThanMs?: number } = {}) {
  if (!activeProvider()) return
  const rows = await db
    .select({ id: mailOutbox.id })
    .from(mailOutbox)
    .where(and(eq(mailOutbox.status, 'failed'), lt(mailOutbox.attempts, MAIL_MAX_ATTEMPTS), lt(mailOutbox.createdAt, new Date(Date.now() - olderThanMs))))
  for (const r of rows) void deliver(r.id)
}
