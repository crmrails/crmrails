// crmrails:public — open to anyone: pay links (/#/pay/<token>) and the providers' webhooks (crmrails add payments).
// A pay link shows one charge's amount and status, nothing of the row it is for. A webhook changes a payment only after
// its provider verified it (verifyWebhook in app/api/_payments.ts); applyWebhook counts each event once.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { rateLimit } from './_guard'
import { recordError } from './_errors'
import { logError } from './_clean'
import { activeProvider, manual, providers } from './_payments'
import { applyWebhook, paymentByLink, publicCharge, returnUrl, startPayment } from './_billing'

// A webhook that fails the check. Anyone can post to this address, so one is noise: a warning in the error log. The owner
// hears (one problem, cause 'signature') only when it repeats for the provider the app uses: 3 in an hour after it has
// verified one since the start, 10 in an hour before; or at once when the provider cannot check at all (no secret in .env).
const HOUR = 3600_000
const refusedAt = new Map<string, number[]>()
const verified = new Set<string>()
function refused(name: string, failure: unknown) {
  // Manual payments have no webhooks: nothing could be verified, so there is nothing to record.
  if (providers[name] === manual) return
  const now = Date.now()
  const recent = [...(refusedAt.get(name) ?? []).filter((at) => now - at < HOUR), now].slice(-20)
  refusedAt.set(name, recent)
  let inUse = verified.has(name)
  try {
    inUse ||= activeProvider().name === name
  } catch {}
  const alarm = inUse && ((failure !== null && /not set/.test(String((failure as Error)?.message))) || recent.length >= (verified.has(name) ? 3 : 10))
  if (alarm) refusedAt.delete(name)
  const message = failure ? undefined : alarm ? 'webhooks not verified, again and again' : 'a webhook not verified'
  void recordError({ kind: 'payment', place: name, error: failure ?? undefined, message, level: alarm ? 'error' : 'warning', cause: alarm ? 'signature' : 'signature-once', status: 400 })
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
      // A wrong webhook secret leaves every payment unpaid: the error log, and the owner when it repeats (refused above).
      refused(name, failure)
      throw new HTTPException(400, { message: 'webhook not verified' })
    }
    verified.add(name)
    if (result !== 'ignored') await applyWebhook(name, result)
    return c.json({ ok: true })
  })
