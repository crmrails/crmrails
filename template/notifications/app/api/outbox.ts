// The outbox for admins (crmrails add notifications): every e-mail, Telegram message and SMS the app sent or tried to send,
// newest first, with the provider's answer when it failed. ?status=failed shows what did not go out. The text is not
// shown (it may hold sign-in links). POST /:id/retry sends a failed one again, with 5 new tries.
import { Hono } from 'hono'
import { z } from 'zod'
import { and, count, desc, eq, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { MAIL_STATUSES, mailOutbox } from '../db/schema'
import { query } from './_validate'
import { requireRole, type Env } from './_guard'
import { notFound } from './_owned'
import { retryFailedMail } from './_mail'

const fields = {
  id: mailOutbox.id,
  channel: mailOutbox.channel,
  kind: mailOutbox.kind,
  to: mailOutbox.to,
  subject: mailOutbox.subject,
  status: mailOutbox.status,
  attempts: mailOutbox.attempts,
  error: mailOutbox.error,
  nextAt: mailOutbox.nextAt,
  createdAt: mailOutbox.createdAt,
  sentAt: mailOutbox.sentAt,
  // the service's id of a sent message (Telegram's message_id), for its support
  providerId: mailOutbox.providerId,
}

export const outboxRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .get('/', query(z.object({ status: z.enum(MAIL_STATUSES).optional(), channel: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) })), async (c) => {
    const { status, channel, limit, offset } = c.req.valid('query')
    const conds: SQL[] = []
    if (status) conds.push(eq(mailOutbox.status, status))
    if (channel) conds.push(eq(mailOutbox.channel, channel))
    const where = conds.length ? and(...conds) : undefined
    const rows = await db.select(fields).from(mailOutbox).where(where).orderBy(desc(mailOutbox.id)).limit(limit).offset(offset)
    const [{ total }] = await db.select({ total: count() }).from(mailOutbox).where(where)
    const [{ failed }] = await db.select({ failed: count() }).from(mailOutbox).where(eq(mailOutbox.status, 'failed'))
    return c.json({ rows, total, failed })
  })
  .post('/:id/retry', async (c) => {
    const id = Number(c.req.param('id'))
    const [row] = await db.update(mailOutbox).set({ attempts: 0, nextAt: null }).where(and(eq(mailOutbox.id, id), eq(mailOutbox.status, 'failed'))).returning({ id: mailOutbox.id })
    if (!row) notFound('failed message')
    await retryFailedMail()
    return c.json({ ok: true })
  })
