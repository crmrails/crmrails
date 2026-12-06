// Backups of the database and the uploaded files. On a server set up by `crmrails ship init` a daily timer runs it; in a
// container (Dockerfile) deploy/start.ts runs it once a day; `crmrails ship backup` runs it now. Plain Bun:
//   bun deploy/backup.ts                 db-<time>.db and uploads-<time>.tgz (2026-01-31T1430Z, UTC), the newest KEEP
//                                        of each kind kept
//   bun deploy/backup.ts --pre <release> pre-<release>.db, the copy ship takes before a deploy (newest 5 kept)
//   bun deploy/backup.ts --upload <file> only copy that file to the bucket
// Settings (environment): DATABASE_PATH (default data.db), UPLOADS_DIR (default uploads), BACKUP_DIR (default backups),
// KEEP (default 14), BACKUP_DATE (2026-01-31 or 2026-01-31T1430Z, only for tests; default now, UTC). Every file is made
// readable by its owner only (600). With BACKUP_S3_BUCKET every backup is also copied to that bucket (deploy/s3.ts), so it
// survives losing the server's disk. Restore one: crmrails ship restore <name>.
import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { s3FromEnv, sendOffsite } from './s3'

const dbPath = process.env.DATABASE_PATH ?? 'data.db'
const uploads = process.env.UPLOADS_DIR ?? 'uploads'
const dir = process.env.BACKUP_DIR ?? 'backups'
const keep = Math.max(1, Number(process.env.KEEP ?? 14))
// The time in UTC to the minute: a second backup on the same day does not replace the first (here or in the bucket).
const day = process.env.BACKUP_DATE ?? new Date().toISOString().slice(0, 16).replace(':', '') + 'Z'
if (!/^\d{4}-\d{2}-\d{2}(T\d{4}Z)?$/.test(day)) throw new Error(`BACKUP_DATE must look like 2026-01-31T1430Z, got ${day}`)
const [mode, arg] = process.argv.slice(2)
const s3 = s3FromEnv()

// A backup holds every row, password hashes included: readable by the owner of the file only (600), from the start.
process.umask(0o077)
mkdirSync(dir, { recursive: true })
const made: string[] = []
const own = (file: string) => chmodSync(file, 0o600)

/** A consistent copy while the app keeps running (WAL): VACUUM INTO, the source opened read-only. */
function copyDb(out: string) {
  rmSync(out, { force: true })
  const db = new Database(dbPath, { readonly: true })
  db.run('VACUUM INTO ?', [out])
  db.close()
  own(out)
  made.push(out)
}

/** Keep the newest `n` files of a kind; the date or release in the name sorts by age. */
function prune(prefix: string, suffix: string, n: number) {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
    .sort()
  for (const old of files.slice(0, Math.max(0, files.length - n))) rmSync(join(dir, old))
}

if (mode === '--upload') {
  if (!arg || !existsSync(arg)) throw new Error(`--upload needs a file that exists, got ${arg}`)
  made.push(arg)
} else if (mode === '--pre') {
  if (!arg || !/^[\w.-]+$/.test(arg)) throw new Error('--pre needs the release id')
  if (existsSync(dbPath)) copyDb(join(dir, `pre-${arg}.db`))
  prune('pre-', '.db', 5)
} else {
  if (existsSync(dbPath)) copyDb(join(dir, `db-${day}.db`))
  if (existsSync(uploads)) {
    const out = join(dir, `uploads-${day}.tgz`)
    const tar = Bun.spawnSync(['tar', 'czf', out, '-C', uploads, '.'])
    if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`)
    own(out)
    made.push(out)
  }
  prune('db-', '.db', keep)
  prune('uploads-', '.tgz', keep)
}

if (mode !== '--upload') console.log(made.length ? `backup: ${made.join(', ')}` : `backup: nothing to save (no ${dbPath}, no ${uploads}/)`)
if (s3 && made.length) console.log(await sendOffsite(s3, made))
else if (!s3 && mode !== '--upload') console.log('offsite: not set up (BACKUP_S3_BUCKET); the backups are on this disk only')
