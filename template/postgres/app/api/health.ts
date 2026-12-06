// crmrails:public — uptime checks need no sign-in.
// `crmrails ship` reads release (which build answers) and migrations (how many are applied) after a deploy; the pages read
// tz (APP_TZ in .env), the time zone they show times in.
import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'

async function appliedMigrations() {
  try {
    const { rows } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`)
    return rows[0]?.n ?? 0
  } catch {
    return 0 // no migrations applied yet: the table does not exist
  }
}

export const healthRoutes = new Hono().get('/', async (c) => {
  await db.execute(sql`SELECT 1`)
  return c.json({ ok: true, release: process.env.CRMRAILS_RELEASE ?? 'dev', migrations: await appliedMigrations(), tz: process.env.APP_TZ || undefined })
})
