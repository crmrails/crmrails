// Put a backup back. `crmrails ship restore <name>` runs it on a server while the app is stopped; in a container
// deploy/start.ts runs it before the app starts when CRMRAILS_RESTORE is set (ship rollback --data, ship restore on Fly).
//   bun deploy/restore.ts --list    the backups on this disk and in the bucket (BACKUP_S3_BUCKET), as JSON
//   bun deploy/restore.ts <name>    fetch <name> from the bucket unless it is in BACKUP_DIR, then put it back:
//     <name>.db       the SQLite database (DATABASE_PATH)
//     <name>.dump     the Postgres database (DATABASE_URL): the app's tables are dropped, then pg_restore loads the dump
//     uploads-*.tgz   the uploads folder (UPLOADS_DIR)
// What it replaces is kept first, as backups/replaced-<time>.db|.dump|.tgz. Never run it while the app is writing.
import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getObject, listObjects, s3FromEnv } from './s3'

const dir = process.env.BACKUP_DIR ?? 'backups'
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')

function run(cmd: string[], input?: string) {
  const r = Bun.spawnSync(cmd, { stdin: input === undefined ? 'ignore' : Buffer.from(input) })
  if (r.exitCode !== 0) throw new Error(`${cmd[0]} failed: ${r.stderr.toString().trim().split('\n').slice(-3).join(' ')}`)
}

/** The backup as a file in BACKUP_DIR, fetched from the bucket when it is not here. */
export async function fetchBackup(name: string) {
  if (!/^[\w.-]+$/.test(name)) throw new Error(`"${name}" is not a backup name (e.g. db-2026-01-31.db)`)
  const path = join(dir, name)
  if (existsSync(path)) return path
  const s3 = s3FromEnv()
  const bytes = s3 ? await getObject(s3, name) : null
  if (!bytes) throw new Error(`no backup ${name} in ${dir}${s3 ? ` or in s3://${s3.bucket}/${s3.prefix}` : ' (and no bucket is set up: BACKUP_S3_BUCKET)'}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path, bytes)
  return path
}

/** Put the backup `name` back; answers what was done, for the log. */
export async function restore(name: string) {
  const file = await fetchBackup(name)
  const saved = join(dir, `replaced-${stamp()}`)
  if (name.endsWith('.tgz')) {
    const uploads = process.env.UPLOADS_DIR ?? 'uploads'
    if (existsSync(uploads)) run(['tar', 'czf', `${saved}.tgz`, '-C', uploads, '.'])
    rmSync(uploads, { recursive: true, force: true })
    mkdirSync(uploads, { recursive: true })
    run(['tar', 'xzf', file, '-C', uploads])
    return `restore: ${uploads}/ from ${name}${existsSync(`${saved}.tgz`) ? ` (the replaced files are in ${saved}.tgz)` : ''}`
  }
  if (name.endsWith('.dump')) {
    const url = process.env.DATABASE_URL ?? ''
    if (!/^postgres(ql)?:\/\//.test(url)) throw new Error('a .dump backup goes into a Postgres server: DATABASE_URL must be postgres://…')
    run(['pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--file', `${saved}.dump`, url])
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
  }
  rmSync(`${dbPath}-wal`, { force: true })
  rmSync(`${dbPath}-shm`, { force: true })
  copyFileSync(file, `${dbPath}.restore`)
  renameSync(`${dbPath}.restore`, dbPath)
  return `restore: the database from ${name}${existsSync(`${saved}.db`) ? ` (the replaced one is in ${saved}.db)` : ''}`
}

if (import.meta.main) {
  const [arg] = process.argv.slice(2)
  if (!arg) throw new Error('usage: bun deploy/restore.ts --list | <backup name>')
  if (arg === '--list') {
    const s3 = s3FromEnv()
    const here = existsSync(dir) ? readdirSync(dir).filter((f) => !f.startsWith('.')).sort() : []
    const bucket = s3 ? (await listObjects(s3)).map((o) => o.name) : null
    console.log(JSON.stringify({ here, bucket }))
  } else console.log(await restore(arg))
}
