import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync, readFileSync, renameSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { findRoot, listFiles } from '../lib/project.mjs'
import { hasBun, run } from '../lib/run.mjs'

const SNAP_DIR = '.crmrails/snapshots'
const UNDONE_DIR = '.crmrails/undone'
// Never copied into a snapshot, never removed by undo: dependencies, data, secrets, files people uploaded.
const SKIP = new Set(['node_modules', '.crmrails', '.git', 'data.db', 'data.db-wal', 'data.db-shm', '.env', '.env.production', 'uploads', 'backups'])
const DB_COPY = '.db/data.db'

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')

/** The app's local database file (DATABASE_PATH, default data.db), or null when it is in memory. */
export function databasePath(root) {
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

/** Copy the app's source and its local database into .crmrails/snapshots/<time>. */
export function takeSnapshot(root, note = '') {
  const id = stamp()
  const dest = join(root, SNAP_DIR, id)
  for (const rel of listFiles(root, (rel, name) => SKIP.has(name))) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true })
    copyFileSync(join(root, rel), join(dest, rel))
  }
  const db = databasePath(root)
  if (db && existsSync(db)) copyDatabase(db, join(dest, DB_COPY))
  writeFileSync(join(dest, '.note'), note)
  return id
}

export async function snapshot() {
  const root = findRoot()
  const id = takeSnapshot(root, 'manual')
  const db = existsSync(join(root, SNAP_DIR, id, DB_COPY))
  console.log(`snapshot ${id} saved${db ? ' (code and the database)' : ' (code; there is no database yet)'}. Restore with "crmrails undo".`)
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

export async function undo({ code = false } = {}) {
  const root = findRoot()
  const dir = join(root, SNAP_DIR)
  const snaps = existsSync(dir) ? readdirSync(dir).sort() : []
  if (!snaps.length) throw new Error('no snapshots to restore')
  const id = snaps.at(-1)
  const src = join(dir, id)
  const keep = new Set(listFiles(src, (rel) => rel === '.db').filter((f) => f !== '.note'))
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
  else if (existsSync(snapDb)) {
    const r = restoreDatabase(root, snapDb)
    if (r) {
      out.push(
        `database restored to ${id}${r.saved ? `; data entered since then was saved in ${r.saved}` : ''}.`,
        'If the app is running, restart it (stop bun run dev and start it again).',
      )
    }
  } else out.push('The snapshot has no database (there was none when it was taken); the database was not touched.')
  rmSync(src, { recursive: true })
  console.log(out.join('\n'))
  return 0
}
