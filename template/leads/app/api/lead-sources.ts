// Where a lead came from (UTM, referrer, page, which form or webhook): the Source tab of a record's page.
// Only for someone who may see the record itself; crmrails add form / add embed / add hook list its table below.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { and, desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { leadSources } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { assertVisible } from './_owned'
// crmrails:lead-imports

const tables = {
  // crmrails:lead-tables
}

export const leadSourceRoutes = new Hono<Env>().use('*', requireUser).get('/:entity/:id', async (c) => {
  const entity = c.req.param('entity')
  const id = Number(c.req.param('id'))
  const table = Object.entries(tables).find(([name]) => name === entity)?.[1]
  if (!table || !Number.isInteger(id)) throw new HTTPException(404, { message: 'record not found' })
  await assertVisible(c.get('user'), table, id, 'record')
  const [row] = await db
    .select({
      via: leadSources.via,
      utmSource: leadSources.utmSource,
      utmMedium: leadSources.utmMedium,
      utmCampaign: leadSources.utmCampaign,
      utmContent: leadSources.utmContent,
      utmTerm: leadSources.utmTerm,
      referrer: leadSources.referrer,
      page: leadSources.page,
      createdAt: leadSources.createdAt,
    })
    .from(leadSources)
    .where(and(eq(leadSources.entity, entity), eq(leadSources.rowId, id)))
    .orderBy(desc(leadSources.id))
    .limit(1)
  return c.json({ source: row ?? null })
})
