import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync, readFileSync, renameSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { findRoot, listFiles } from '../lib/project.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { dialectOf } from '../lib/dialect.mjs'
import { databaseUrl } from './db.mjs'

const SNAP_DIR = '.crmrails/snapshots'
const UNDONE_DIR = '.crmrails/undone'
// Never copied into a snapshot, never removed by undo: dependencies, data, secrets, files people uploaded.
const SKIP = new Set(['node_modules', '.crmrails', '.git', 'data.db', 'data.db-wal', 'data.db-shm', 'data.pglite', '.env', '.env.production', 'uploads', 'backups'])
const DB_COPY = '.db/data.db'
// Postgres apps: a pg_dump of a postgres:// database, or the PGlite folder packed with tar (a fresh one is 39 MB, 5 packed).
const PG_DUMP = '.db/data.dump'
const PGLITE_COPY = '.db/data.pglite.tgz'

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')

/**
 * The app's local database file (DATABASE_PATH, default data.db), or null when it is in memory. A Postgres app has no file
 * here: see postgresSource.
 */
export function databasePath(root) {
  if (dialectOf(root) === 'postgres') return null
  const path = process.env.DATABASE_PATH ?? 'data.db'
  if (path === ':memory:') return null
  return isAbsolute(path) ? path : join(root, path)
}

/**
 * A consistent copy of a SQLite database, also while the app runs (WAL): VACUUM INTO through bun.
 * The source is opened read-write (VACUUM INTO does not change it): a read-only open fails with
 * SQLITE_CANTOPEN on a WAL database whose -shm file was removed by a clean close.
 */
export function copyDatabase(src, dest) {
  if (!hasBun()) throw new Error('bun is needed to copy the database; install bun (https://bun.sh)')
  mkdirSync(dirname(dest), { recursive: true })
  rmSync(dest, { force: true })
  const script = "import { Database } from 'bun:sqlite'; const [src, dest] = process.argv.slice(-2); const d = new Database(src, { readwrite: true, create: false }); d.run('VACUUM INTO ?', [dest]); d.close()"
  const r = run('bun', ['-e', script, src, dest])
  if (r.status !== 0) throw new Error(`could not copy the database ${src}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
}

/**
 * Where a Postgres app keeps its data on this machine: { folder } for PGlite (DATABASE_URL pglite:./dir, the default),
 * { url } for a postgres:// database (saved with pg_dump when it is on PATH), or { why } when it is not saved.
 */
function postgresSource(root) {
  const url = databaseUrl(root)
  if (url === 'pglite:memory') return { why: 'the database is in memory' }
  if (url.startsWith('pglite:')) {
    const dir = url.slice('pglite:'.length)
    const folder = isAbsolute(dir) ? dir : join(root, dir)
    return existsSync(folder) ? { folder } : { why: 'there is no database yet' }
  }
  if (run('pg_dump', ['--version']).status !== 0) return { why: 'pg_dump is not installed, so the Postgres database is not copied (crmrails help database)' }
  return { url }
}

/**
 * Copy the app's Postgres data into the snapshot `dest`; the reason when it is not copied. A database pg_dump cannot read
 * (down, or a server newer than pg_dump) leaves a code-only snapshot instead of stopping the command that took it.
 */
function copyPostgres(root, dest) {
  const src = postgresSource(root)
  if (src.folder) {
    mkdirSync(join(dest, '.db'), { recursive: true })
    const r = run('tar', ['-czf', join(dest, PGLITE_COPY), '-C', src.folder, '.'])
    if (r.status !== 0) throw new Error(`could not pack the PGlite folder ${src.folder}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
    return null
  }
  if (src.url) {
    mkdirSync(join(dest, '.db'), { recursive: true })
    const r = run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', join(dest, PG_DUMP), src.url])
    if (r.status === 0) return null
    rmSync(join(dest, PG_DUMP), { force: true })
    return `pg_dump failed, so the database is not copied: ${(r.stderr || r.stdout).trim().split('\n')[0].slice(0, 300)}`
  }
  return src.why
}

/** Copy the app's source and its local database into .crmrails/snapshots/<time>. */
export function takeSnapshot(root, note = '') {
  const id = stamp()
  const dest = join(root, SNAP_DIR, id)
  for (const rel of listFiles(root, (rel, name) => SKIP.has(name))) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true })
    copyFileSync(join(root, rel), join(dest, rel))
  }
  let why = null
  if (dialectOf(root) === 'postgres') why = copyPostgres(root, dest)
  else {
    const db = databasePath(root)
    if (db && existsSync(db)) copyDatabase(db, join(dest, DB_COPY))
  }
  writeFileSync(join(dest, '.note'), note)
  if (why) writeFileSync(join(dest, '.no-database'), why)
  return id
}

const hasDatabase = (snap) => [DB_COPY, PG_DUMP, PGLITE_COPY].some((f) => existsSync(join(snap, f)))
/** Whether snapshot `id` holds a copy of the database (crmrails undo puts the data back too). */
export const snapshotHasDatabase = (root, id) => hasDatabase(join(root, SNAP_DIR, id))

export async function snapshot() {
  const root = findRoot()
  const id = takeSnapshot(root, 'manual')
  const db = hasDatabase(join(root, SNAP_DIR, id))
  const noDb = join(root, SNAP_DIR, id, '.no-database')
  const why = existsSync(noDb) ? readFileSync(noDb, 'utf8') : 'there is no database yet'
  console.log(`snapshot ${id} saved${db ? ' (code and the database)' : ` (code; ${why})`}. Restore with "crmrails undo".`)
  return 0
}

/** Put the snapshot's database back; the current one is moved to .crmrails/undone/<time>/ first, so nothing is lost. */
function restoreDatabase(root, snapDb) {
  const db = databasePath(root)
  if (!db) return null
  const time = stamp()
  const keep = join(root, UNDONE_DIR, time)
  for (const suffix of ['', '-wal', '-shm']) {
    if (!existsSync(db + suffix)) continue
    mkdirSync(keep, { recursive: true })
    renameSync(db + suffix, join(keep, 'data.db' + suffix))
  }
  mkdirSync(dirname(db), { recursive: true })
  copyFileSync(snapDb, db)
  return { time, saved: existsSync(keep) ? `${UNDONE_DIR}/${time}` : null }
}

/**
 * Put a Postgres snapshot back: a PGlite folder is swapped (the current one goes to .crmrails/undone/<time>/); a postgres://
 * database is saved with pg_dump to .crmrails/undone/<time>/data.dump, its tables are dropped and the snapshot is loaded.
 */
function restorePostgres(root, snap) {
  const src = postgresSource(root)
  const time = stamp()
  const keep = join(root, UNDONE_DIR, time)
  if (existsSync(join(snap, PGLITE_COPY))) {
    const url = databaseUrl(root)
    if (!url.startsWith('pglite:') || url === 'pglite:memory') throw new Error(`the snapshot holds a PGlite folder, but DATABASE_URL is ${url.split(':')[0]}:…; put the PGlite DATABASE_URL back or run crmrails undo --code`)
    const dir = url.slice('pglite:'.length)
    const folder = isAbsolute(dir) ? dir : join(root, dir)
    if (existsSync(folder)) {
      mkdirSync(keep, { recursive: true })
      renameSync(folder, join(keep, 'data.pglite'))
    }
    mkdirSync(folder, { recursive: true })
    const r = run('tar', ['-xzf', join(snap, PGLITE_COPY), '-C', folder])
    if (r.status !== 0) throw new Error(`could not unpack the PGlite folder: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
    return { saved: existsSync(keep) ? `${UNDONE_DIR}/${time}` : null }
  }
  if (!src.url) throw new Error(`the snapshot holds a pg_dump, but ${src.why ?? 'DATABASE_URL is not a postgres:// database'}; run crmrails undo --code to restore the code only`)
  for (const tool of ['pg_restore', 'psql']) if (run(tool, ['--version']).status !== 0) throw new Error(`${tool} is not installed; it is needed to put the database back (or run crmrails undo --code)`)
  mkdirSync(keep, { recursive: true })
  const saved = run('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', join(keep, 'data.dump'), src.url])
  if (saved.status !== 0) throw new Error(`could not save the current database first: ${(saved.stderr || saved.stdout).trim().split('\n').pop()}`)
  const drop =
    'DROP SCHEMA IF EXISTS drizzle CASCADE; DO $$ DECLARE r record; BEGIN FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = \'public\' LOOP ' +
    "EXECUTE 'DROP TABLE IF EXISTS public.' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;"
  const dropped = run('psql', [src.url, '-v', 'ON_ERROR_STOP=1', '-q', '-c', drop])
  if (dropped.status !== 0) throw new Error(`could not empty the database: ${(dropped.stderr || dropped.stdout).trim().split('\n').pop()}`)
  const loaded = run('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', src.url, join(snap, PG_DUMP)])
  if (loaded.status !== 0) throw new Error(`could not load the snapshot (the database before undo is in ${UNDONE_DIR}/${time}/data.dump): ${(loaded.stderr || loaded.stdout).trim().split('\n').pop()}`)
  return { saved: `${UNDONE_DIR}/${time}` }
}

export async function undo({ code = false } = {}) {
  const root = findRoot()
  const dir = join(root, SNAP_DIR)
  const snaps = existsSync(dir) ? readdirSync(dir).sort() : []
  if (!snaps.length) throw new Error('no snapshots to restore')
  const id = snaps.at(-1)
  const src = join(dir, id)
  const keep = new Set(listFiles(src, (rel) => rel === '.db').filter((f) => f !== '.note' && f !== '.no-database'))
  // Remove source files created after the snapshot, then restore the snapshot's files.
  for (const rel of listFiles(root, (r, name) => SKIP.has(name))) {
    if (!keep.has(rel)) rmSync(join(root, rel))
  }
  for (const rel of keep) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    copyFileSync(join(src, rel), join(root, rel))
  }
  const note = readFileSync(join(src, '.note'), 'utf8')
  const out = [`restored snapshot ${id}${note ? ` (${note})` : ''}. If package.json changed, run "bun install".`]
  const snapDb = join(src, DB_COPY)
  if (code) out.push('The database was not touched (--code).')
  else if (existsSync(join(src, PG_DUMP)) || existsSync(join(src, PGLITE_COPY))) {
    const r = restorePostgres(root, src)
    out.push(
      `database restored to ${id}${r.saved ? `; data entered since then was saved in ${r.saved}` : ''}.`,
      'If the app is running, restart it (stop bun run dev and start it again).',
    )
  } else if (existsSync(snapDb)) {
    const r = restoreDatabase(root, snapDb)
    if (r) {
      out.push(
        `database restored to ${id}${r.saved ? `; data entered since then was saved in ${r.saved}` : ''}.`,
        'If the app is running, restart it (stop bun run dev and start it again).',
      )
    }
  } else {
    const noDb = join(src, '.no-database')
    out.push(`The snapshot has no database (${existsSync(noDb) ? readFileSync(noDb, 'utf8') : 'there was none when it was taken'}); the database was not touched.`)
  }
  rmSync(src, { recursive: true })
  console.log(out.join('\n'))
  return 0
}
