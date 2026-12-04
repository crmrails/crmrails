// The signed-in person's own account: change the password, turn two-factor sign-in on or off.
// Every route acts on c.get('user') only; changing the password signs out the person's other sessions.
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { body } from './_validate'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { users } from '../db/schema'
import { SESSION_COOKIE, rateLimit, requireUser, type Env } from './_guard'
import { endSessions, newRecoveryCodes, newTotpSecret, passwordOk, totpMatch, totpUri } from './_signin'
import { t } from '../i18n'
import { hashPassword } from './_password'

const me = async (id: number) => (await db.select().from(users).where(eq(users.id, id)))[0]

/** The account of the session, after its current password was checked (400 when it is wrong). */
async function withPassword(id: number, current: string) {
  const row = await me(id)
  if (!row || !(await passwordOk(current, row.passwordHash))) throw new HTTPException(400, { message: 'the current password is wrong' })
  return row
}

export const accountRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', async (c) => {
    const row = await me(c.get('user').id)
    return c.json({ twoFactor: !!row?.totpOn, recoveryCodesLeft: row?.recoveryCodes?.length ?? 0, emailVerified: !!row?.emailVerifiedAt })
  })
  .post('/password', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ current: z.string().min(1), password: z.string().min(8).max(200) })), async (c) => {
    const { current, password } = c.req.valid('json')
    const user = await withPassword(c.get('user').id, current)
    await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, user.id))
    await endSessions(user.id, getCookie(c, SESSION_COOKIE))
    return c.json({ ok: true })
  })
  // Step 1: a new secret for the authenticator app (not on yet). Step 2 (/two-factor/on) turns it on with a code from the app.
  .post('/two-factor/start', async (c) => {
    const user = c.get('user')
    if ((await me(user.id))?.totpOn) throw new HTTPException(409, { message: 'two-factor sign-in is already on' })
    const secret = newTotpSecret()
    await db.update(users).set({ totpSecret: secret, totpLastStep: null }).where(eq(users.id, user.id))
    return c.json({ secret, uri: totpUri(secret, user.email, t('CRM')) })
  })
  // Answers the recovery codes once; only their hashes are kept.
  .post('/two-factor/on', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ code: z.string().trim().min(6).max(10) })), async (c) => {
    const row = await me(c.get('user').id)
    if (!row?.totpSecret || row.totpOn) throw new HTTPException(409, { message: 'start two-factor sign-in first' })
    const step = totpMatch(row.totpSecret, c.req.valid('json').code.replace(/\s/g, ''), null)
    if (step === null) throw new HTTPException(400, { message: 'wrong code' })
    const { codes, hashes } = newRecoveryCodes()
    await db.update(users).set({ totpOn: true, totpLastStep: step, recoveryCodes: hashes }).where(eq(users.id, row.id))
    return c.json({ recoveryCodes: codes })
  })
  .post('/two-factor/off', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ current: z.string().min(1) })), async (c) => {
    const user = await withPassword(c.get('user').id, c.req.valid('json').current)
    await db.update(users).set({ totpOn: false, totpSecret: null, totpLastStep: null, recoveryCodes: null }).where(eq(users.id, user.id))
    return c.json({ ok: true })
  })
