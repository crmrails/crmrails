// All API routers are mounted here. Keep the chain: it carries types to the pages.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { authRoutes } from './auth'
import { healthRoutes } from './health'
import { teamRoutes } from './users'
// crmrails:imports

const routes = new Hono()
  .basePath('/api')
  .route('/health', healthRoutes)
  .route('/auth', authRoutes)
  .route('/users', teamRoutes)
  // crmrails:routes

export const api = routes.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
  console.error(err)
  return c.json({ error: 'server error' }, 500)
})

export type Api = typeof routes
