// Put a backup back. `crmrails ship restore <name>` runs it on a server while the app is stopped; in a container
// deploy/start.ts runs it before the app starts when CRMRAILS_RESTORE is set (ship rollback --data, ship restore on Fly).
//   bun deploy/restore.ts --list    the backups on this disk and in the bucket (BACKUP_S3_BUCKET), as JSON, oldest first;
//                                   bucketFiles also gives each file's size and time
//   bun deploy/restore.ts <name> [--force]   fetch <name> from the bucket unless it is in BACKUP_DIR, then put it back:
//     <name>.db       the SQLite database (DATABASE_PATH)
//     <name>.dump     the Postgres database (DATABASE_URL): the app's tables are dropped, then pg_restore loads the dump
//     uploads-*.tgz   the uploads folder (UPLOADS_DIR)
// A database backup whose migrations are not this code's (drizzle/meta/_journal.json: made by another version of the app,
// or by another app) is refused before anything changes, since the app would not start on it; --force puts it back anyway.
// What it replaces is kept first, as backups/replaced-<time>.db|.dump|.tgz (mode 600). Never run it while the app is writing.
import { Database } from 'bun:sqlite'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getObject, listObjects, s3FromEnv } from './s3'

const dir = process.env.BACKUP_DIR ?? 'backups'
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function run(cmd: string[], input?: string) {
  const r = Bun.spawnSync(cmd, { stdin: input === undefined ? 'ignore' : Buffer.from(input) })
  if (r.exitCode !== 0) throw new Error(`${cmd[0]} failed: ${r.stderr.toString().trim().split('\n').slice(-3).join(' ')}`)
}

/** A copy of the data: readable by the owner of the file only. */
const own = (file: string) => existsSync(file) && chmodSync(file, 0o600)

/** When each migration of this code was made (drizzle/meta/_journal.json), in order; null without a journal. */
function codeMigrations(): number[] | null {
  const journal = join(import.meta.dir, '..', 'drizzle', 'meta', '_journal.json')
  if (!existsSync(journal)) return null
  return (JSON.parse(readFileSync(journal, 'utf8')).entries ?? []).map((e: { when: number }) => Number(e.when))
}

/** When each migration the backup's database had run was made (drizzle's __drizzle_migrations); null when it has none. */
function backupMigrations(file: string): number[] | null {
  if (file.endsWith('.dump')) {
    // The rows of drizzle.__drizzle_migrations, as pg_restore writes them (COPY … FROM stdin, tab-separated).
    const r = Bun.spawnSync(['pg_restore', '--data-only', '--schema=drizzle', '--table=__drizzle_migrations', '--file=-', file])
    if (r.exitCode !== 0) return null
    const text = r.stdout.toString()
    const head = text.match(/^COPY drizzle\.__drizzle_migrations \(([^)]*)\) FROM stdin;$/m)
    if (!head) return null
    const at = head[1].split(',').map((c) => c.trim().replace(/"/g, '')).indexOf('created_at')
    const rows = text.slice(head.index! + head[0].length + 1).split('\n\\.')[0].split('\n').filter(Boolean)
    return rows.map((row) => Number(row.split('\t')[at]))
  }
  const db = new Database(file, { readonly: true })
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get()) return null
    return db.query<{ at: number }, []>('SELECT created_at AS at FROM __drizzle_migrations ORDER BY created_at').all().map((r) => Number(r.at))
  } finally {
    db.close()
  }
}

/**
 * Why the app would not start on this database backup, or null when it would: every migration the backup ran must be one
 * of this code's, and none of this code's older than the backup's newest may be missing from it (drizzle would skip it,
 * or run one again and stop on "table already exists"). Newer migrations of the code are fine: they run at the next start.
 */
export function versionProblem(file: string): string | null {
  const code = codeMigrations()
  const had = backupMigrations(file)
  if (!code || !had) return null
  const mine = new Set(code)
  const newest = Math.max(0, ...had)
  const foreign = had.filter((w) => !mine.has(w)).length
  const skipped = code.filter((w) => w <= newest && !had.includes(w)).length
  if (!foreign && !skipped) return null
  return (
    `this backup is from another version of the app: its database ${foreign ? `has ${foreign} change(s) of its tables this code does not know` : `lacks ${skipped} change(s) of its tables that this code made before it`}, ` +
    'so the app would not start on it. Restore it into the code it came from (deploy that version, or ship rollback to it, then restore), ' +
    'or add --force to put it back anyway'
  )
}

/** The backup as a file in BACKUP_DIR, fetched from the bucket when it is not here. */
export async function fetchBackup(name: string) {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`"${name}" is not a backup name (e.g. db-2026-01-31T1430Z.db)`)
  const path = join(dir, name)
  if (existsSync(path)) return path
  const s3 = s3FromEnv()
  const bytes = s3 ? await getObject(s3, name) : null
  if (!bytes) throw new Error(`no backup ${name} in ${dir}${s3 ? ` or in s3://${s3.bucket}/${s3.prefix}` : ' (and no bucket is set up: BACKUP_S3_BUCKET)'}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, bytes, { mode: 0o600 })
  return path
}

/** Put the backup `name` back; answers what was done, for the log. force: also a backup made by another version. */
export async function restore(name: string, { force = false }: { force?: boolean } = {}) {
  const file = await fetchBackup(name)
  if (!force && (name.endsWith('.db') || name.endsWith('.dump'))) {
    const problem = versionProblem(file)
    if (problem) throw new Error(problem)
  }
  const saved = join(dir, `replaced-${stamp()}`)
  if (name.endsWith('.tgz')) {
    const uploads = process.env.UPLOADS_DIR ?? 'uploads'
    if (existsSync(uploads)) {
      run(['tar', 'czf', `${saved}.tgz`, '-C', uploads, '.'])
      own(`${saved}.tgz`)
    }
    rmSync(uploads, { recursive: true, force: true })
    mkdirSync(uploads, { recursive: true })
    run(['tar', 'xzf', file, '-C', uploads])
    return `restore: ${uploads}/ from ${name}${existsSync(`${saved}.tgz`) ? ` (the replaced files are in ${saved}.tgz)` : ''}`
  }
  if (name.endsWith('.dump')) {
    const url = process.env.DATABASE_URL ?? ''
    if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('a .dump backup goes into a Postgres server: DATABASE_URL must be postgres://…')
    run(['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--file', `${saved}.dump`, url])
    own(`${saved}.dump`)
    // The app's tables and drizzle's migration journal go first, so tables made after the backup are gone too.
    const drop = `DROP SCHEMA IF EXISTS drizzle CASCADE;
DO $$ DECLARE r record; BEGIN FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP EXECUTE 'DROP TABLE IF EXISTS public.' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;`
    const load = (dump: string) => {
      run(['psql', url, '-v', 'ON_ERROR_STOP=1', '-q'], drop)
      run(['pg_restore', '--no-owner', '--no-privileges', '--exit-on-error', '--dbname', url, dump])
    }
    try {
      load(file)
    } catch (e) {
      // The tables were dropped already: put back what was there, then say what failed.
      load(`${saved}.dump`)
      throw new Error(`${(e as Error).message}; the database was put back as it was (from ${saved}.dump)`)
    }
    return `restore: the database from ${name} (the replaced one is in ${saved}.dump)`
  }
  if (!name.endsWith('.db')) throw new Error(`${name}: a backup is a .db, .dump or uploads-*.tgz file`)
  const dbPath = process.env.DATABASE_PATH ?? 'data.db'
  if (existsSync(dbPath)) {
    const db = new Database(dbPath, { readonly: true })
    db.run('VACUUM INTO ?', [`${saved}.db`])
    db.close()
    own(`${saved}.db`)
  }
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  copyFileSync(file, `${dbPath}.restore`)
  renameSync(`${dbPath}.restore`, dbPath)
  return `restore: the database from ${name}${existsSync(`${saved}.db`) ? ` (the replaced one is in ${saved}.db)` : ''}`
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const force = args.includes('--force')
  const [arg] = args.filter((a) => a !== '--force')
  if (!arg) throw new Error('usage: bun deploy/restore.ts --list | <backup name> [--force]')
  if (arg === '--list') {
    const s3 = s3FromEnv()
    // By name: each kind together, oldest first (the names carry the time: db-2026-01-31T1430Z.db).
    const here = existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('.')).sort() : []
    const bucketFiles = s3 ? await listObjects(s3) : null
    console.log(JSON.stringify({ here, bucket: bucketFiles?.map((o) => o.name) ?? null, bucketFiles }))
  } else console.log(await restore(arg, { force }))
}
