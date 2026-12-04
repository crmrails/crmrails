// Backups of the database and the uploaded files. On a server set up by `crmrails ship init` a daily
// timer runs it; `crmrails ship backup` runs it now. Plain Bun, no dependencies:
//   bun deploy/backup.ts
// Settings (environment): DATABASE_PATH (default data.db), UPLOADS_DIR (default uploads),
// BACKUP_DIR (default backups), KEEP (newest copies of each kind to keep, default 14),
// BACKUP_DATE (YYYY-MM-DD, only for tests; default today).
// Backups on the same disk do not survive losing that disk: `crmrails ship backup --pull` copies the newest ones off it.
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const dbPath = process.env.DATABASE_PATH ?? 'data.db'
const uploads = process.env.UPLOADS_DIR ?? 'uploads'
const dir = process.env.BACKUP_DIR ?? 'backups'
const keep = Math.max(1, Number(process.env.KEEP ?? 14))
const day = process.env.BACKUP_DATE ?? new Date().toISOString().slice(0, 10)
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`BACKUP_DATE must look like 2026-01-31, got ${day}`)

mkdirSync(dir, { recursive: true })
const made: string[] = []

if (existsSync(dbPath)) {
  // VACUUM INTO writes a consistent copy while the app keeps running (WAL); the source is opened read-only.
  const out = join(dir, `db-${day}.db`)
  rmSync(out, { force: true })
  const db = new Database(dbPath, { readonly: true })
  db.run('VACUUM INTO ?', [out])
  db.close()
  made.push(out)
}

if (existsSync(uploads)) {
  const out = join(dir, `uploads-${day}.tgz`)
  const tar = Bun.spawnSync(['tar', 'czf', out, '-C', uploads, '.'])
  if (tar.exitCode !== 0) throw new Error(`tar failed: ${tar.stderr.toString()}`)
  made.push(out)
}

// Keep the newest KEEP of each kind; the date in the name sorts by age.
for (const [prefix, suffix] of [
  ['db-', '.db'],
  ['uploads-', '.tgz'],
]) {
  const files = readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && f.endsWith(suffix))
    .sort()
  for (const old of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, old))
}

console.log(made.length ? `backup: ${made.join(', ')}` : `backup: nothing to save (no ${dbPath}, no ${uploads}/)`)
