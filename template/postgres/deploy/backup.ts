// Backups of the Postgres database and the uploaded files. On a server set up by `crmrails ship init` a daily timer
// runs it; `crmrails ship backup` runs it now; `crmrails ship` makes one before each deploy (pre-<release>.dump).
//   bun deploy/backup.ts
// The database: pg_dump in its custom format (pg_restore reads it), so pg_dump must be installed (ship init does it).
// Settings (environment): DATABASE_URL (postgres://…), UPLOADS_DIR (default uploads), BACKUP_DIR (default backups),
// KEEP (newest copies of each kind to keep, default 14), BACKUP_DATE (YYYY-MM-DD, only for tests; default today).
// Restore one by hand: pg_restore --clean --if-exists --no-owner --dbname "$DATABASE_URL" backups/db-<day>.dump
// Backups on the same disk do not survive losing that disk: `crmrails ship backup --pull` copies the newest ones off it.
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const url = process.env.DATABASE_URL ?? ''
const uploads = process.env.UPLOADS_DIR ?? 'uploads'
const dir = process.env.BACKUP_DIR ?? 'backups'
const keep = Math.max(1, Number(process.env.KEEP ?? 14))
const day = process.env.BACKUP_DATE ?? new Date().toISOString().slice(0, 10)
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`BACKUP_DATE must look like 2026-01-31, got ${day}`)

mkdirSync(dir, { recursive: true })
const made: string[] = []

if (/^postgres(ql)?:\/\//.test(url)) {
  // A consistent snapshot while the app keeps running (pg_dump reads in one transaction).
  const out = join(dir, `db-${day}.dump`)
  rmSync(out, { force: true })
  const dump = Bun.spawnSync(['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--file', out, url])
  if (dump.exitCode !== 0) throw new Error(`pg_dump failed: ${dump.stderr.toString()}`)
  made.push(out)
} else if (url) console.log(`backup: DATABASE_URL is ${url.split(':')[0]}:…, not a Postgres server; the database was not saved`)

if (existsSync(uploads)) {
  const out = join(dir, `uploads-${day}.tgz`)
  const tar = Bun.spawnSync(['tar', 'czf', out, '-C', uploads, '.'])
  if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`)
  made.push(out)
}

// Keep the newest KEEP of each kind; the date in the name sorts by age.
for (const [prefix, suffix] of [
  ['db-', '.dump'],
  ['uploads-', '.tgz'],
]) {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
    .sort()
  for (const old of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, old))
}

console.log(made.length ? `backup: ${made.join(', ')}` : `backup: nothing to save (no DATABASE_URL, no ${uploads}/)`)
