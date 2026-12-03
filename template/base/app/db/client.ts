// Database connection and the migration gate. Do not edit for normal tasks.
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as schema from './schema'

const sqlite = new Database(process.env.DATABASE_PATH ?? 'data.db', { create: true })
sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')

export const db = drizzle(sqlite, { schema })

const MIGRATIONS = './drizzle'
const ALLOW = '-- crmrails:allow-data-loss'

/** Same rule as `crmrails check`: a migration that deletes data needs explicit approval. */
function dataLoss(sql: string): string[] {
  const rebuilt = new Set([...sql.matchAll(/ALTER TABLE [`"]?__new_(\w+)[`"]? RENAME TO/gi)].map((m) => m[1]))
  const found: string[] = []
  for (const m of sql.matchAll(/DROP TABLE (?:IF EXISTS )?[`"]?(\w+)[`"]?/gi)) if (!rebuilt.has(m[1])) found.push(`DROP TABLE ${m[1]}`)
  for (const m of sql.matchAll(/ALTER TABLE [`"]?(\w+)[`"]? DROP COLUMN [`"]?(\w+)[`"]?/gi)) found.push(`DROP COLUMN ${m[1]}.${m[2]}`)
  for (const m of sql.matchAll(/^\s*(DELETE FROM|TRUNCATE)\s+[`"]?(\w+)/gim)) found.push(`${m[1]} ${m[2]}`)
  return found
}

export function runMigrations() {
  if (!existsSync(MIGRATIONS)) return
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
    const sql = readFileSync(join(MIGRATIONS, f), 'utf8')
    const loss = sql.includes(ALLOW) ? [] : dataLoss(sql)
    if (loss.length) {
      throw new Error(`migration ${f} deletes data (${loss.join(', ')}). Ask the user; if they agree add "${ALLOW}" to the file.`)
    }
  }
  migrate(db, { migrationsFolder: MIGRATIONS })
}
