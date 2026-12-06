// crmrails:public — uptime checks need no sign-in.
// `crmrails ship` reads release (which build answers) and migrations (how many are applied) after a deploy; the pages read
// tz (APP_TZ in .env), the time zone they show times in.
import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'

async function appliedMigrations() {
  try {
    // db.get with raw SQL returns the row as an array of values
    return (await db.get<[number]>(sql`SELECT count(*) FROM __drizzle_migrations`))?.[0] ?? 0
  } catch {
    return 0 // no migrations applied yet: the table does not exist
  }
}

export const healthRoutes = new Hono().get('/', async (c) => {
  await db.get(sql`SELECT 1`)
  return c.json({ ok: true, release: process.env.CRMRAILS_RELEASE ?? 'dev', migrations: await appliedMigrations(), tz: process.env.APP_TZ || undefined })
})
