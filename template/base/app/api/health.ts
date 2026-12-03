// crmrails:public — uptime checks need no sign-in.
// `crmrails ship` reads release (which build answers) and migrations (how many are applied) after a deploy.
import { Hono } from 'hono'
import { sql } from 'drizzle-orm'
import { db } from '../db/client'

function appliedMigrations() {
  try {
    // db.get with raw SQL returns the row as an array of values
    return db.get<[number]>(sql`SELECT count(*) FROM __drizzle_migrations`)?.[0] ?? 0
  } catch {
    return 0 // no migrations applied yet: the table does not exist
  }
}

export const healthRoutes = new Hono().get('/', (c) => {
  db.get(sql`SELECT 1`)
  return c.json({ ok: true, release: process.env.CRMRAILS_RELEASE ?? 'dev', migrations: appliedMigrations() })
})
