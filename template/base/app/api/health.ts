// crmrails:public — uptime checks need no sign-in.
import { Hono } from 'hono'

export const healthRoutes = new Hono().get('/', (c) => c.json({ ok: true }))
