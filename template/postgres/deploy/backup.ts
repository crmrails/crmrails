// Backups of the Postgres database and the uploaded files. On a server set up by `crmrails ship init` a daily timer runs
// it; in a container (Dockerfile) deploy/start.ts runs it once a day; `crmrails ship backup` runs it now.
//   bun deploy/backup.ts                 db-<day>.dump and uploads-<day>.tgz, the newest KEEP of each kind kept
//   bun deploy/backup.ts --pre <release> pre-<release>.dump, the copy ship takes before a deploy (newest 5 kept)
//   bun deploy/backup.ts --upload <file> only copy that file to the bucket
// The database: pg_dump in its custom format (pg_restore reads it), so pg_dump must be installed (ship init and the
// Dockerfile do it). Settings (environment): DATABASE_URL (postgres://…), UPLOADS_DIR (default uploads), BACKUP_DIR
// (default backups), KEEP (default 14), BACKUP_DATE (YYYY-MM-DD, only for tests). With BACKUP_S3_BUCKET every backup is also
// copied to that bucket (deploy/s3.ts), so it survives losing the server's disk. Restore one: crmrails ship restore <name>.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { s3FromEnv, sendOffsite } from './s3'

const url = process.env.DATABASE_URL ?? ''
const uploads = process.env.UPLOADS_DIR ?? 'uploads'
const dir = process.env.BACKUP_DIR ?? 'backups'
const keep = Math.max(1, Number(process.env.KEEP ?? 14))
const day = process.env.BACKUP_DATE ?? new Date().toISOString().slice(0, 10)
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`BACKUP_DATE must look like 2026-01-31, got ${day}`)
const [mode, arg] = process.argv.slice(2)
const s3 = s3FromEnv()

mkdirSync(dir, { recursive: true })
const made: string[] = []

/** A consistent snapshot while the app keeps running (pg_dump reads in one transaction). */
function dump(out: string) {
  if (!/^postgres(ql)?:\/\//.test(url)) {
    if (url) console.log(`backup: DATABASE_URL is ${url.split(':')[0]}:…, not a Postgres server; the database was not saved`)
    return
  }
  rmSync(out, { force: true })
  const r = Bun.spawnSync(['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--file', out, url])
  if (r.exitCode !== 0) throw new Error(`pg_dump failed: ${r.stderr.toString()}`)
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
  dump(join(dir, `pre-${arg}.dump`))
  prune('pre-', '.dump', 5)
} else {
  dump(join(dir, `db-${day}.dump`))
  if (existsSync(uploads)) {
    const out = join(dir, `uploads-${day}.tgz`)
    const tar = Bun.spawnSync(['tar', 'czf', out, '-C', uploads, '.'])
    if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`)
    made.push(out)
  }
  prune('db-', '.dump', keep)
  prune('uploads-', '.tgz', keep)
}

if (mode !== '--upload') console.log(made.length ? `backup: ${made.join(', ')}` : `backup: nothing to save (no Postgres server in DATABASE_URL, no ${uploads}/)`)
if (s3 && made.length) console.log(await sendOffsite(s3, made))
else if (!s3 && mode !== '--upload') console.log('offsite: not set up (BACKUP_S3_BUCKET); the backups are on this disk only')
