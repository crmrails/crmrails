// All API routers are mounted here. Keep the chain: it carries types to the pages.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { accountRoutes } from './account'
import { authRoutes } from './auth'
import { healthRoutes } from './health'
import { teamRoutes } from './users'
import { changesRoutes } from './changes'
import { isForeignKeyError } from '../db/client'
// crmrails:imports

const routes = new Hono()
  .basePath('/api')
  .route('/health', healthRoutes)
  .route('/auth', authRoutes)
  .route('/users', teamRoutes)
  .route('/account', accountRoutes)
  .route('/changes', changesRoutes)
  // crmrails:routes

export const api = routes.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status)
  // A delete blocked by a foreign key (onDelete: 'restrict'): the record still has children.
  if (isForeignKeyError(err)) {
    return c.json({ error: 'this record still has linked records; remove or move them first' }, 409)
  }
  console.error(err)
  return c.json({ error: 'server error' }, 500)
})

export type Api = typeof routes
