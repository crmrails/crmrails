// Database connection and the migration gate. Do not edit for normal tasks.
// Postgres, from DATABASE_URL in .env:
//   postgres://user:password@host:5432/name   a Postgres server (Neon, Supabase, Railway, your own), through node-postgres
//   pglite:./data.pglite                        Postgres compiled to WebAssembly, inside this process, data in that folder
//   pglite:memory                               the same, empty, in memory (tests, crmrails check and try)
// db.transaction(async (tx) => …) takes the app's write lock first (pg_advisory_xact_lock) and runs alone, on every
// server of the app, as on SQLite: a check inside it (a total within bounds, a free seat) holds. A helper called inside it
// that queries db is part of the transaction too, as on SQLite.
import { PGlite } from '@electric-sql/pglite'
import { sql } from 'drizzle-orm'
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite'
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import pg from 'pg'
import * as schema from './schema'

const url = process.env.DATABASE_URL ?? 'pglite:./data.pglite'
const lite = url.startsWith('pglite:') ? new PGlite(url === 'pglite:memory' ? undefined : url.slice('pglite:'.length)) : null
const pool = lite ? null : new pg.Pool({ connectionString: url })

/** Slow queries: app/api/_errors.ts sets onSlow (a warning in the error log); SLOW_QUERY_MS, default 500. */
export const queryWatch: { slowMs: number; onSlow?: (query: string, ms: number) => void } = { slowMs: Number(process.env.SLOW_QUERY_MS) || 500 }

/** A query function that reports a slow query to queryWatch (promise and callback forms of node-postgres and PGlite). */
function timed<F extends (...args: never[]) => unknown>(fn: F): F {
  const run = fn as unknown as (...args: unknown[]) => unknown
  return function (this: unknown, ...args: unknown[]) {
    const started = performance.now()
    const first = args[0] as string | { text?: string } | undefined
    const text = typeof first === 'string' ? first : (first?.text ?? '')
    const done = () => {
      const ms = performance.now() - started
      if (ms > queryWatch.slowMs) queryWatch.onSlow?.(text, ms)
    }
    const last = args.at(-1)
    if (typeof last === 'function') return run.call(this, ...args.slice(0, -1), (...r: unknown[]) => (done(), last(...r)))
    const out = run.apply(this, args)
    if (out instanceof Promise) out.then(done, () => {})
    return out
  } as unknown as F
}
// Every connection of the pool (transactions included); PGlite: queries outside transactions.
pool?.on('connect', (client) => {
  client.query = timed(client.query)
})
if (lite) lite.query = timed(lite.query)

const real: NodePgDatabase<typeof schema> = lite ? (drizzlePglite(lite, { schema }) as unknown as NodePgDatabase<typeof schema>) : drizzle(pool!, { schema })

/** The transaction a piece of code runs in, while it is open. */
type Slot = { active: boolean; tx?: Tx }
const current = new AsyncLocalStorage<Slot>()

/** The database; inside db.transaction(…) its queries go to that transaction. */
export const db = new Proxy(real, {
  get(target, prop) {
    const slot = current.getStore()
    const to = slot?.active && slot.tx && prop !== 'transaction' ? slot.tx : target
    const value = Reflect.get(to, prop)
    return typeof value === 'function' ? value.bind(to) : value
  },
})

export type Tx = Parameters<Parameters<typeof real.transaction>[0]>[0]

/** Any number: the key of the app's write lock. */
const WRITE_LOCK = 4_242_001
let open: Promise<void> | null = null

const begin = real.transaction.bind(real)
real.transaction = (async (fn, config) => {
  const outer = current.getStore()
  if (outer?.active && outer.tx) return outer.tx.transaction(fn)
  // One transaction of this process at a time, so the waiting ones hold no connection; the lock covers other servers.
  while (open) await open
  const slot: Slot = { active: true }
  const run = current.run(slot, () =>
    begin(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${WRITE_LOCK})`)
      slot.tx = tx
      return fn(tx)
    }, config),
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
}) as typeof real.transaction

/** Runs fn outside any open transaction: its queries wait for the transaction and stay when it rolls back (the error log). */
export const outsideTransaction = <T>(fn: () => T): T => current.exit(fn)

const causeOf = (e: unknown) => {
  let x = e as { cause?: unknown; code?: string; table?: string; detail?: string } | undefined
  while (x?.cause) x = x.cause as typeof x
  return x
}

/** The columns of the unique rule a failed write broke, as table.column ('deals.title'), or null. */
export function uniqueViolation(e: unknown): string[] | null {
  const c = causeOf(e)
  if (c?.code !== '23505') return null
  const columns = /Key \((.+?)\)=/.exec(c.detail ?? '')?.[1].split(', ') ?? []
  return columns.map((col) => `${c.table}.${col.replace(/"/g, '')}`)
}

/** A write refused by a foreign key: a delete of a row that still has linked rows (onDelete: 'restrict'), or a link to a missing row. */
export const isForeignKeyError = (e: unknown) => causeOf(e)?.code === '23503'

const MIGRATIONS = './drizzle'
const ALLOW = '-- crmrails:allow-data-loss'

/** Same rule as `crmrails check`: a migration that deletes data needs explicit approval. */
function dataLoss(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(/DROP TABLE (?:IF EXISTS )?[`"]?(\w+)[`"]?/gi)) found.push(`DROP TABLE ${m[1]}`)
  for (const m of text.matchAll(/ALTER TABLE [`"]?(\w+)[`"]? DROP COLUMN [`"]?(\w+)[`"]?/gi)) found.push(`DROP COLUMN ${m[1]}.${m[2]}`)
  for (const m of text.matchAll(/^\s*(DELETE FROM|TRUNCATE)\s+[`"]?(\w+)/gim)) found.push(`${m[1]} ${m[2]}`)
  return found
}

export async function runMigrations() {
  if (!existsSync(MIGRATIONS)) return
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
    const text = readFileSync(join(MIGRATIONS, f), 'utf8')
    const loss = text.includes(ALLOW) ? [] : dataLoss(text)
    if (loss.length) {
      throw new Error(`migration ${f} deletes data (${loss.join(', ')}). Ask the user; if they agree add "${ALLOW}" to the file.`)
    }
  }
  if (lite) await migratePglite(real as never, { migrationsFolder: MIGRATIONS })
  else await migrate(real, { migrationsFolder: MIGRATIONS })
}

/** Ends the connection (PGlite keeps a process alive until it is closed). */
export async function closeDb() {
  await lite?.close()
  await pool?.end()
}
