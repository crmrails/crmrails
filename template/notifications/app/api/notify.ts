// "Where to notify me" for the signed-in staff member (crmrails add notifications): the channel per kind, Telegram, a phone
// number for SMS. Every route acts on c.get('user') only; the rules are in app/api/_notify.ts.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { NOTIFY_CHANNELS } from '../db/schema'
import { body } from './_validate'
import { rateLimit, requireUser, type Env } from './_guard'
import { confirmPhone, disconnectTelegram, forgetPhone, saveChoices, sendPhoneCode, settingsOf, telegramLink, type Person } from './_notify'

const me = (c: Context<Env>): Person => ({ person: 'user', personId: c.get('user').id, email: c.get('user').email })

export const notifyRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', async (c) => c.json(await settingsOf(me(c))))
  .put('/', body(z.object({ choices: z.record(z.string().max(40), z.enum(NOTIFY_CHANNELS)) })), async (c) => c.json(await saveChoices(me(c), c.req.valid('json').choices)))
  .post('/telegram', rateLimit({ max: 10, windowSec: 600 }), async (c) => c.json(await telegramLink(me(c))))
  .delete('/telegram', async (c) => c.json(await disconnectTelegram(me(c))))
  .post('/phone', rateLimit({ max: 5, windowSec: 3600 }), body(z.object({ phone: z.string().trim().min(8).max(30) })), async (c) => c.json(await sendPhoneCode(me(c), c.req.valid('json').phone)))
  .post('/phone/confirm', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ code: z.string().trim().min(4).max(10) })), async (c) => c.json(await confirmPhone(me(c), c.req.valid('json').code)))
  .delete('/phone', async (c) => c.json(await forgetPhone(me(c))))
