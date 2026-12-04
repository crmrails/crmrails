// The app's database: SQLite (the default) or Postgres (crmrails.json "db": "postgres", `crmrails create --db postgres`).
// Generators write one code path: awaited drizzle queries, db.transaction(async (tx) => …), no SQL that only one
// database reads. Table definitions differ between the two, so in a Postgres app every file a command writes is passed
// through toPostgres(): sqliteTable → pgTable, timestamps, booleans, JSON, ids, money in bigint, LIKE → ILIKE.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listFiles } from './project.mjs'
import { awaitTestFile } from './awaits.mjs'

export const DIALECTS = ['sqlite', 'postgres']

/** 'postgres' when crmrails.json says "db": "postgres", else 'sqlite'. */
export function dialectOf(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'crmrails.json'), 'utf8')).db === 'postgres' ? 'postgres' : 'sqlite'
  } catch {
    return 'sqlite'
  }
}

/** Source of a regex that finds a table definition in app/db: `export const x = sqliteTable(` or `pgTable(`. */
export const TABLE_FN = '(?:sqliteTable|pgTable)'
/** The import of column builders in an app/db file, either dialect. */
export const CORE_IMPORT = /import\s*\{([^}]*)\}\s*from\s*['"]drizzle-orm\/(sqlite|pg)-core['"]/

// Names in drizzle-orm/sqlite-core and their drizzle-orm/pg-core counterparts.
const RENAMES = {
  sqliteTable: 'pgTable',
  SQLiteTable: 'PgTable',
  SQLiteColumn: 'PgColumn',
  AnySQLiteColumn: 'AnyPgColumn',
  SQLiteTableWithColumns: 'PgTableWithColumns',
  SQLiteSelect: 'PgSelect',
  SQLiteTransaction: 'PgTransaction',
}
// Column builders whose import follows their use.
const BUILDERS = ['integer', 'text', 'real', 'serial', 'timestamp', 'boolean', 'jsonb', 'bigint', 'doublePrecision']

const word = (name) => new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, 'g')

/**
 * The same file for a Postgres app. Idempotent: Postgres code passes through unchanged.
 *   integer('id').primaryKey({ autoIncrement: true })   → serial('id').primaryKey()
 *   integer('x', { mode: 'timestamp' })                 → timestamp('x', { withTimezone: true })
 *   integer('x', { mode: 'boolean' })                   → boolean('x')
 *   text('x', { mode: 'json' })                         → jsonb('x')
 *   integer('x_cents')                                  → bigint('x_cents', { mode: 'number' })   (money up to ±1e12)
 *   real('x')                                           → doublePrecision('x')
 *   like(column, pattern)                               → ilike(column, pattern)   (case-insensitive, as SQLite's LIKE)
 */
export function toPostgres(text) {
  if (!/drizzle-orm|sqliteTable|SQLite[A-Z]/.test(text)) return text
  let out = text
  out = out.replace(/\binteger\((['"`])id\1\)\.primaryKey\(\{\s*autoIncrement:\s*true\s*\}\)/g, "serial('id').primaryKey()")
  out = out.replace(/\binteger\(([^(),]+),\s*\{\s*mode:\s*['"]timestamp(?:_ms)?['"]\s*\}\)/g, '$timestamp($1, { withTimezone: true })')
  out = out.replace(/\binteger\(([^(),]+),\s*\{\s*mode:\s*['"]boolean['"]\s*\}\)/g, '$boolean($1)')
  out = out.replace(/\btext\(([^(),]+),\s*\{\s*mode:\s*['"]json['"]\s*\}\)/g, '$jsonb($1)')
  out = out.replace(/\binteger\(((['"`])[\w${}.]*_cents\2)\)/g, "$bigint($1, { mode: 'number' })")
  out = out.replace(/(?<![\w$.])real\(/g, '$doublePrecision(')
  // The $ marks builders inserted above, so the default-value rewrite below cannot touch user code twice.
  out = out.replace(/\$(timestamp|boolean|jsonb|bigint|doublePrecision)\(/g, '$1(')
  for (const [from, to] of Object.entries(RENAMES)) out = out.replace(word(from), to)
  out = out.replace(/(['"])drizzle-orm\/sqlite-core\1/g, "'drizzle-orm/pg-core'")
  // Imports of builders: exactly the ones the file uses.
  out = out.replace(/import(\s+type)?\s*\{([^}]*)\}\s*from\s*'drizzle-orm\/pg-core'/g, (m, isType, list) => {
    const names = list.split(',').map((n) => n.trim()).filter(Boolean)
    const body = out.replace(m, '')
    const keep = names.filter((n) => !BUILDERS.includes(n.replace(/^type\s+/, '')) || new RegExp(`(?<![\\w$.])${n}\\(`).test(body))
    if (!isType) for (const b of BUILDERS) if (!keep.includes(b) && new RegExp(`(?<![\\w$.'"])${b}\\(\\s*['"\`]`).test(body)) keep.push(b)
    return `import${isType ?? ''} { ${[...new Set(keep)].join(', ')} } from 'drizzle-orm/pg-core'`
  })
  // LIKE: SQLite ignores the case of Latin letters, Postgres does not; ILIKE keeps searches case-insensitive.
  const orm = out.match(/import\s*\{([^}]*)\}\s*from\s*'drizzle-orm'/)
  if (orm && /(?<![\w$.])like(?![\w$])/.test(orm[1])) {
    out = out.replace(orm[0], orm[0].replace(/(?<![\w$.])like(?![\w$])/, 'ilike'))
    out = out.replace(/(?<![\w$.'"])like\(/g, 'ilike(')
    // ilike may now be imported twice
    out = out.replace(/import\s*\{([^}]*)\}\s*from\s*'drizzle-orm'/, (m, list) => `import { ${[...new Set(list.split(',').map((n) => n.trim()).filter(Boolean))].join(', ')} } from 'drizzle-orm'`)
  }
  return out
}

const CODE = /\.(ts|tsx)$/

/** The text of every code file of the app (app/, server.ts, deploy/), to see later what a command wrote. */
export function codeState(root) {
  const state = new Map()
  for (const rel of listFiles(join(root, 'app'), (r, name) => name === 'node_modules').map((f) => `app/${f}`)) {
    if (CODE.test(rel)) state.set(rel, readFileSync(join(root, rel), 'utf8'))
  }
  for (const rel of ['server.ts', 'drizzle.config.ts']) if (existsSync(join(root, rel))) state.set(rel, readFileSync(join(root, rel), 'utf8'))
  return state
}

/**
 * What every command that writes code does last, to the code files that changed since `before` (all of them without it):
 * test files get their harness calls awaited (src/lib/awaits.mjs); in a Postgres app every file goes through toPostgres.
 */
export function convertChanged(root, before = new Map()) {
  const postgres = dialectOf(root) === 'postgres'
  const changed = []
  for (const [rel, text] of codeState(root)) {
    if (before.get(rel) === text) continue
    let out = /\.test\.tsx?$/.test(rel) ? awaitTestFile(text) : text
    if (postgres) out = toPostgres(out)
    if (out !== text) {
      writeFileSync(join(root, rel), out)
      changed.push(rel)
    }
  }
  return changed
}
