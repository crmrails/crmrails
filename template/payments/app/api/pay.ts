// crmrails:public — open to anyone: pay links (/#/pay/<token>) and the providers' webhooks (crmrails add payments).
// A pay link shows one charge's amount and status, nothing of the row it is for. A webhook changes a payment only after
// its provider verified it (verifyWebhook in app/api/_payments.ts); applyWebhook counts each event once.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, desc, eq, gt } from 'drizzle-orm'
import { db } from '../db/client'
import { paymentEvents, payments } from '../db/schema'
import { clientIp, rateLimit } from './_guard'
import { recordError } from './_errors'
import { logError } from './_clean'
import { activeProvider, manual, providers } from './_payments'
import { applyWebhook, paymentByLink, publicCharge, returnUrl, startPayment } from './_billing'

// A webhook that fails the check. Anyone can post to this address, so a refused one is a warning in the error log. The
// owner hears (one problem, cause 'signature') only when the check stops passing for the provider the app uses:
//  - at once when the provider cannot check at all (no secret in .env);
//  - 3 refused in an hour from addresses that delivered a verified webhook of it before (the secret changed there);
//  - 5 refused in an hour, from any address, when not one webhook of it was verified in that hour and the refused ones
//    could be the provider's own: none of its webhooks was ever verified (a wrong secret from the start), or a checkout
//    of it is open (a pending charge) that started after its last verified webhook, however long ago that was, or one
//    open while that webhook is under QUIET_DAYS old. A wrong secret refuses every webhook, also after a restart (when no
//    address is known yet); the time of the last verified one is kept in payment_events, so posts from strangers stay
//    warnings while the provider's webhooks keep passing, and in a quiet shop with no checkout open (a refused webhook
//    would have nothing to confirm).
const HOUR = 3600_000
const QUIET_DAYS = 30
const refusedAt = new Map<string, number[]>()
const knownRefusedAt = new Map<string, number[]>()
/** Provider → the addresses its verified webhooks came from (the last 50). */
const verifiedFrom = new Map<string, string[]>()
/** Provider → when a webhook of it last passed in this process (ignored events too, which payment_events does not keep). */
const verifiedAt = new Map<string, number>()
/**
 * Whether refused webhooks of this provider may be its own: none verified in the last hour (in this process, or as the
 * newest row of payment_events), and either none ever verified, or a checkout of it open that started after the last
 * verified one (after a long quiet spell too), or one open while the last verified one is under QUIET_DAYS old.
 */
async function mayBeGenuine(name: string, now: number) {
  try {
    const [last] = await db.select({ at: paymentEvents.createdAt }).from(paymentEvents).where(eq(paymentEvents.provider, name)).orderBy(desc(paymentEvents.id)).limit(1)
    const lastAt = Math.max(verifiedAt.get(name) ?? 0, last?.at.getTime() ?? 0)
    if (!lastAt) return true
    if (now - lastAt < HOUR) return false
    const since = now - lastAt > QUIET_DAYS * 86400_000 ? new Date(lastAt) : null
    const [open] = await db
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.provider, name), eq(payments.status, 'pending'), since ? gt(payments.createdAt, since) : undefined))
      .limit(1)
    return !!open
  } catch {
    return false
  }
}
async function refused(name: string, failure: unknown, ip: string) {
  // Manual payments have no webhooks: nothing could be verified, so there is nothing to record.
  if (providers[name] === manual) return
  const now = Date.now()
  const within = (list: Map<string, number[]>, add: boolean) => {
    const recent = (list.get(name) ?? []).filter((at) => now - at < HOUR)
    if (add) recent.push(now)
    list.set(name, recent.slice(-20))
    return recent.length
  }
  const known = within(knownRefusedAt, verifiedFrom.get(name)?.includes(ip) ?? false)
  const fromAnyone = within(refusedAt, true)
  let inUse = verifiedFrom.has(name)
  try {
    inUse ||= activeProvider().name === name
  } catch {}
  const noSecret = failure !== null && /not set/.test(String((failure as Error)?.message))
  const alarm = inUse && (noSecret || known >= 3 || (fromAnyone >= 5 && (await mayBeGenuine(name, now))))
  if (alarm) {
    knownRefusedAt.delete(name)
    refusedAt.delete(name)
  }
  const message = failure ? undefined : alarm ? 'webhooks not verified, again and again' : 'a webhook not verified'
  void recordError({ kind: 'payment', place: name, error: failure ?? undefined, message, level: alarm ? 'error' : 'warning', cause: alarm ? 'signature' : 'signature-once', status: 400 })
}
function passed(name: string, ip: string) {
  const from = (verifiedFrom.get(name) ?? []).filter((a) => a !== ip)
  verifiedFrom.set(name, [...from, ip].slice(-50))
  verifiedAt.set(name, Date.now())
}

export const payRoutes = new Hono()
  .get('/link/:token', rateLimit({ max: 30, windowSec: 60 }), async (c) => c.json(publicCharge(await paymentByLink(c.req.param('token')))))
  // The payer pressed Pay: start a payment of the charge's own amount and send them to the provider.
  .post('/link/:token', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
    const token = c.req.param('token')
    return c.json(await startPayment(await paymentByLink(token), returnUrl(`/pay/${token}`)))
  })
  // Payment providers call this: <APP_URL>/api/pay/webhook/<provider>.
  .post('/webhook/:provider', rateLimit({ max: 300, windowSec: 60 }), async (c) => {
    const name = c.req.param('provider')
    const provider = Object.hasOwn(providers, name) ? providers[name] : undefined
    if (!provider) throw new HTTPException(404, { message: 'not found' })
    const raw = await c.req.text()
    let result
    let failure: unknown = null
    try {
      result = await provider.verifyWebhook(c.req.raw, raw)
    } catch (e) {
      // A provider that throws (a missing secret in .env) verified nothing.
      if (process.env.NODE_ENV !== 'test') logError(`[pay] ${name} webhook:`, e)
      result = null
      failure = e
    }
    if (!result) {
      // A wrong webhook secret leaves every payment unpaid: the error log, and the owner when it keeps failing (refused above).
      await refused(name, failure, clientIp(c))
      throw new HTTPException(400, { message: 'webhook not verified' })
    }
    passed(name, clientIp(c))
    if (result !== 'ignored') await applyWebhook(name, result)
    return c.json({ ok: true })
  })
