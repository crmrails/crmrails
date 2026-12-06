import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync, readFileSync, renameSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { findRoot, listFiles } from '../lib/project.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { dialectOf } from '../lib/dialect.mjs'
import { databaseUrl } from './db.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { SYSTEM_TABLE, envKeys } from '../lib/model.mjs'
import { lossWords } from '../lib/changes.mjs'

const SNAP_DIR = '.crmrails/snapshots'
const UNDONE_DIR = '.crmrails/undone'
// Never copied into a snapshot, never removed by undo: dependencies, data, secrets, files people uploaded.
const SKIP = new Set(['node_modules', '.crmrails', '.git', 'data.db', 'data.db-wal', 'data.db-shm', 'data.pglite', '.env', '.env.production', 'uploads', 'backups'])
const DB_COPY = '.db/data.db'
// Postgres apps: a pg_dump of a postgres:// database, or the PGlite folder packed with tar (a fresh one is 39 MB, 5 packed).
const PG_DUMP = '.db/data.dump'
const PGLITE_COPY = '.db/data.pglite.tgz'

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-')
// What a snapshot keeps about itself next to the app's files; never copied back by undo.
const META = new Set(['.note', '.no-database', '.code.json', '.env-keys.json', '.after-import.json'])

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
  // Which settings had keys then (names only, never values): crmrails changes says when one is added or removed.
  writeFileSync(join(dest, '.env-keys.json'), JSON.stringify(envKeys(root)))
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
  console.log(`snapshot ${id} saved${db ? ' (code and the database)' : ` (code; ${why})`}. Restore with "crmrails undo"; crmrails changes says what changed since.`)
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

/**
 * The fingerprint of a database (src/status/rows.ts): per table, row ids and a hash of their values. `cols`: hash only
 * these columns of each table (the snapshot's), so a column the change added does not make every row look edited.
 */
function fingerprint(root, source, cols) {
  const tools = {}
  for (const t of ['psql', 'pg_restore']) if (run(t, ['--version']).status === 0) tools[t === 'psql' ? 'psql' : 'pgRestore'] = t
  const r = run('bun', [join(FRAMEWORK_ROOT, 'src', 'status', 'rows.ts'), JSON.stringify({ ...source, cols, skip: `${SYSTEM_TABLE.source}|\\.`, ...tools })], { cwd: root })
  if (r.status !== 0) throw new Error(`could not read the data to compare: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
  return JSON.parse(r.stdout.trim().split('\n').pop()).tables
}

/**
 * The fingerprint of the app's database as it is now (only the columns `cols` of each table, when given); null when the
 * app has no database of a kind `kind` names ('sqlite', 'pglite', 'url'; any when not given). tmp: a scratch folder.
 */
function fingerprintNow(root, tmp, cols, kind = null) {
  if (dialectOf(root) !== 'postgres') {
    const db = databasePath(root)
    if ((kind && kind !== 'sqlite') || !db || !existsSync(db)) return null
    return fingerprint(root, { sqlite: db }, cols)
  }
  const src = postgresSource(root)
  if (src.folder && (!kind || kind === 'pglite')) {
    // A copy of the folder: the running app may hold the folder itself open.
    mkdirSync(tmp, { recursive: true })
    const copy = run('cp', ['-R', src.folder, join(tmp, 'now')])
    if (copy.status !== 0) throw new Error(`could not copy the database: ${copy.stderr.trim()}`)
    return fingerprint(root, { pglite: join(tmp, 'now') }, cols)
  }
  if (src.url && (!kind || kind === 'url')) return fingerprint(root, { url: src.url }, cols)
  return null
}

/** Rows of `now` added or changed against `then`, per table: [{ table, added, changed }]. */
function rowsSince(then, now) {
  const out = []
  for (const [table, t] of Object.entries(now)) {
    const was = then[table]
    const ids = Object.keys(t.rows)
    const added = was ? ids.filter((id) => !(id in was.rows)).length : ids.length
    const changed = was && !t.partial ? ids.filter((id) => id in was.rows && was.rows[id] !== t.rows[id]).length : 0
    if (added || changed) out.push({ table, added, changed })
  }
  return out
}

/** Where an import keeps the fingerprint of the data it left (in the snapshot taken before it). */
const AFTER_IMPORT = '.after-import.json'

/**
 * After an import wrote rows: the fingerprint of the data as the import left it, kept in the snapshot taken before it, so
 * undo can tell rows entered after the import from the rows the import wrote. Never throws (undo then does not compare).
 */
export function markImported(root, id) {
  const snap = join(root, SNAP_DIR, id)
  const tmp = join(root, '.crmrails', 'tmp', `import-${stamp()}`)
  try {
    if (!existsSync(snap)) return
    const now = fingerprintNow(root, tmp)
    if (now) writeFileSync(join(snap, AFTER_IMPORT), JSON.stringify(now))
  } catch {
    rmSync(join(snap, AFTER_IMPORT), { force: true })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * What putting snapshot `snap` back would lose: rows added or changed since it was taken, per table (by the table's
 * SQL name): [{ table, added, changed }]. Empty when the snapshot has no database or nothing was entered since. A
 * snapshot taken before an import is compared with the data as the import left it: the rows it wrote are the change.
 */
export function dataSince(root, snap) {
  const tmp = join(root, '.crmrails', 'tmp', `undo-${stamp()}`)
  try {
    let then
    let now
    if (existsSync(join(snap, AFTER_IMPORT))) {
      then = JSON.parse(readFileSync(join(snap, AFTER_IMPORT), 'utf8'))
      now = fingerprintNow(root, join(tmp, 'n'), colsOf(then))
      if (!now) return []
    } else if (existsSync(join(snap, DB_COPY))) {
      then = fingerprint(root, { sqlite: join(snap, DB_COPY) })
      now = fingerprintNow(root, join(tmp, 'n'), colsOf(then), 'sqlite')
      if (!now) return []
    } else if (existsSync(join(snap, PGLITE_COPY))) {
      if (!postgresSource(root).folder) return []
      mkdirSync(join(tmp, 'then'), { recursive: true })
      const untar = run('tar', ['-xzf', join(snap, PGLITE_COPY), '-C', join(tmp, 'then')])
      if (untar.status !== 0) throw new Error(`could not unpack the snapshot's database: ${untar.stderr.trim()}`)
      then = fingerprint(root, { pglite: join(tmp, 'then') })
      now = fingerprintNow(root, join(tmp, 'n'), colsOf(then), 'pglite')
      if (!now) return []
    } else if (existsSync(join(snap, PG_DUMP))) {
      if (!postgresSource(root).url) return []
      then = fingerprint(root, { dump: join(snap, PG_DUMP) })
      now = fingerprintNow(root, join(tmp, 'n'), colsOf(then), 'url')
      if (!now) return []
    } else return []
    return rowsSince(then, now)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
const colsOf = (tables) => Object.fromEntries(Object.entries(tables).map(([t, x]) => [t, x.cols]))

/**
 * crmrails undo: puts the last snapshot back, code and data together. Refuses (exit 1, nothing changed) when data was
 * entered or changed after it, unless force; check: only says whether it would refuse; expect: the snapshot the person
 * saw (the Changes page), refused when a newer one was taken meanwhile; json: one JSON object instead of text.
 */
export async function undo({ code = false, force = false, check = false, expect = null, json = false } = {}) {
  const root = findRoot()
  const dir = join(root, SNAP_DIR)
  const snaps = existsSync(dir) ? readdirSync(dir).filter((d) => /^\d{4}-/.test(d)).sort() : []
  const say = (o) => {
    if (json) console.log(JSON.stringify(o))
    else console.log(o.text)
    return o.ok ? 0 : 1
  }
  if (!snaps.length) {
    if (json) return say({ ok: false, text: 'no snapshots to restore' })
    throw new Error('no snapshots to restore')
  }
  const id = snaps.at(-1)
  if (expect && expect !== id) return say({ ok: false, stale: true, snapshot: id, text: `the latest change is another one now (${id}); look at the list again` })
  const src = join(dir, id)
  // A snapshot taken before an import: the rows it wrote are the change itself, so putting them back is the point; rows
  // entered after the import are not (dataSince compares with the data as the import left it). An import that left no
  // such record (made by an earlier crmrails) is not compared.
  const importing = /^before import /.test(existsSync(join(src, '.note')) ? readFileSync(join(src, '.note'), 'utf8') : '')
  if (!code && !force && (!importing || existsSync(join(src, AFTER_IMPORT)))) {
    const lost = dataSince(root, src)
    if (lost.length) {
      const words = lossWords(root, lost)
      return say({ ok: false, refused: true, snapshot: id, lost, text: `${words}\nIf the person agrees to lose it: crmrails undo --force (the database as it is now is kept in ${UNDONE_DIR}/); --code puts back the code only.` })
    }
  }
  if (check) return say({ ok: true, snapshot: id, text: `crmrails undo would put back snapshot ${id}; nothing entered since would be lost` })
  const keep = new Set(listFiles(src, (rel) => rel === '.db').filter((f) => !META.has(f)))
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
  try {
    const { refreshChangesLog } = await import('./changes.mjs')
    refreshChangesLog(root)
  } catch {}
  return say({ ok: true, snapshot: id, text: out.join('\n') })
}
