// All API routers are mounted here. Keep the chain: it carries types to the pages.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { accountRoutes } from './account'
import { authRoutes } from './auth'
import { healthRoutes } from './health'
import { teamRoutes } from './users'
import { changesRoutes } from './changes'
import { isForeignKeyError } from '../db/client'
import { errorWatch } from './_errors'
import { logError } from './_clean'
import { problemRoutes } from './problems'
// crmrails:imports

const routes = new Hono()
  .basePath('/api')
  // Unhandled errors (500) and slow requests go to the error log (app/api/_errors.ts, the Problems page).
  .use('*', errorWatch)
  .route('/health', healthRoutes)
  .route('/auth', authRoutes)
  .route('/users', teamRoutes)
  .route('/account', accountRoutes)
  .route('/changes', changesRoutes)
  .route('/problems', problemRoutes)
  // crmrails:routes

export const api = routes.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
  // A delete blocked by a foreign key (onDelete: 'restrict'): the record still has children.
  if (isForeignKeyError(err)) {
    return c.json({ error: 'this record still has linked records; remove or move them first' }, 409)
  }
  // The console is the platform's log: the error is printed cleaned (no e-mail, phone or secret; app/api/_clean.ts).
  logError(`[api] ${c.req.method} ${c.req.routePath} failed:`, err)
  return c.json({ error: 'server error' }, 500)
})

export type Api = typeof routes
