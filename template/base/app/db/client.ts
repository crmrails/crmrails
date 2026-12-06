// Database connection and the migration gate. Do not edit for normal tasks.
// SQLite through drizzle's async driver: every query is awaited, the same code as on Postgres.
// db.transaction(async (tx) => …) takes the write lock first (BEGIN IMMEDIATE) and runs alone; queries from other
// requests wait until it ends, so a check inside it (a total within bounds, a free seat) holds. A helper called inside it
// that queries db is part of the transaction too.
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { drizzle as drizzleSync } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as schema from './schema'

export const sqlite = new Database(process.env.DATABASE_PATH ?? 'data.db', { create: true })
sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')

/** The transaction a piece of code runs in, while it is open. */
type Slot = { active: boolean; tx?: Tx }
const current = new AsyncLocalStorage<Slot>()
let open: Promise<void> | null = null

/** Slow queries: app/api/_errors.ts sets onSlow (a warning in the error log); SLOW_QUERY_MS, default 500. */
export const queryWatch: { slowMs: number; onSlow?: (query: string, ms: number) => void } = { slowMs: Number(process.env.SLOW_QUERY_MS) || 500 }

export const db = drizzle(
  async (query, params, method) => {
    // A transaction is running: the queries of other requests wait for it.
    while (open && !current.getStore()?.active) await open
    const started = performance.now()
    const stmt = sqlite.query(query)
    let rows: unknown[] = []
    if (method === 'run') stmt.run(...(params as never[]))
    else rows = stmt.values(...(params as never[]))
    const ms = performance.now() - started
    if (ms > queryWatch.slowMs) queryWatch.onSlow?.(query, ms)
    return { rows: method === 'get' ? rows[0] : rows } as { rows: unknown[] }
  },
  { schema },
)

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

const begin = db.transaction.bind(db)
db.transaction = (async (fn, config) => {
  const outer = current.getStore()
  if (outer?.active && outer.tx) return outer.tx.transaction(fn)
  while (open) await open
  const slot: Slot = { active: true }
  const run = current.run(slot, () =>
    begin(
      (tx) => {
        slot.tx = tx
        return fn(tx)
      },
      { behavior: 'immediate', ...config },
    ),
  )
  const mine = run.then(
    () => {},
    () => {},
  )
  open = mine
  try {
    return await run
  } finally {
    slot.active = false
    slot.tx = undefined
    if (open === mine) open = null
  }
}) as typeof db.transaction

/** Runs fn outside any open transaction: its queries wait for the transaction and stay when it rolls back (the error log). */
export const outsideTransaction = <T>(fn: () => T): T => current.exit(fn)

const causeOf = (e: unknown) => {
  let x = e as { cause?: unknown; message?: string } | undefined
  while (x?.cause) x = x.cause as typeof x
  return x
}

/** The columns of the unique rule a failed write broke, as table.column ('deals.title'), or null. */
export function uniqueViolation(e: unknown): string[] | null {
  const m = /UNIQUE constraint failed: (.+)$/m.exec(String(causeOf(e)?.message ?? ''))
  return m ? m[1].split(', ') : null
}

/** A write refused by a foreign key: a delete of a row that still has linked rows (onDelete: 'restrict'), or a link to a missing row. */
export const isForeignKeyError = (e: unknown) => /FOREIGN KEY constraint failed/.test(String(causeOf(e)?.message ?? ''))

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

export async function runMigrations() {
  if (!existsSync(MIGRATIONS)) return
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
    const sql = readFileSync(join(MIGRATIONS, f), 'utf8')
    const loss = sql.includes(ALLOW) ? [] : dataLoss(sql)
    if (loss.length) {
      throw new Error(`migration ${f} deletes data (${loss.join(', ')}). Ask the user; if they agree add "${ALLOW}" to the file.`)
    }
  }
  migrate(drizzleSync(sqlite), { migrationsFolder: MIGRATIONS })
}

/** Closes the database file. */
export async function closeDb() {
  sqlite.close()
}
