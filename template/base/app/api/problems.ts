// The Problems page (/#/problems): the app's error log (app/db/errors.ts), for admins only (ADMIN_ONLY in app/rights.ts;
// crmrails check fails if anyone else can read it). Each problem comes with its plain words (app/problems.ts) and its
// technical details for the developer. POST /:id/fixed marks one fixed; it opens again if it happens again.
// In an app with organizations an admin sees the problems of their own organization's people.
import { Hono } from 'hono'
import { z } from 'zod'
import { and, count, desc, eq, isNull, sql, type SQL } from 'drizzle-orm'
import { db } from '../db/client'
import { appErrors } from '../db/schema'
import { plainProblem } from '../problems'
import { query } from './_validate'
import { requireRole, type Env } from './_guard'
import { notFound } from './_owned'

/** The organization of the admin (apps with organizations), else null: the whole app. */
const orgOf = (user: object): number | null => ('orgId' in user && typeof user.orgId === 'number' ? user.orgId : null)
const inScope = (user: object): SQL | undefined => {
  const org = orgOf(user)
  return org === null ? undefined : eq(appErrors.orgId, org)
}

export const problemRoutes = new Hono<Env>()
  .use('*', requireRole('admin'))
  .get('/', query(z.object({ show: z.enum(['open', 'fixed', 'all']).default('open'), limit: z.coerce.number().int().min(1).max(200).default(100) })), async (c) => {
    const { show, limit } = c.req.valid('query')
    const scope = inScope(c.get('user'))
    const state = show === 'open' ? isNull(appErrors.fixedAt) : show === 'fixed' ? sql`${appErrors.fixedAt} is not null` : undefined
    const rows = await db.select().from(appErrors).where(and(scope, state)).orderBy(desc(appErrors.lastSeen)).limit(limit)
    const [{ open }] = await db.select({ open: count() }).from(appErrors).where(and(scope, isNull(appErrors.fixedAt), eq(appErrors.level, 'error')))
    return c.json({ rows: rows.map((r) => ({ ...r, people: r.userIds?.length ?? 0, ...plainProblem(r) })), open })
  })
  .post('/:id/fixed', async (c) => {
    const id = Number(c.req.param('id'))
    const [row] = await db
      .update(appErrors)
      .set({ fixedAt: new Date() })
      .where(and(eq(appErrors.id, id), inScope(c.get('user'))))
      .returning({ id: appErrors.id })
    if (!row) notFound('problem')
    return c.json({ ok: true })
  })
