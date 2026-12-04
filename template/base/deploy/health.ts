// What `crmrails ship` reads inside a container after a release (Fly: over fly ssh console): the app's /api/health,
// GET /, the number of migrations in this build, the newest backups and the last restore, as one JSON line.
// Waits up to 30 s for the app to answer. --quiet: only the exit code, for the Dockerfile's HEALTHCHECK.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const base = `http://127.0.0.1:${process.env.PORT ?? 3000}`
const quiet = process.argv.includes('--quiet')
const get = (path: string) => fetch(base + path, { signal: AbortSignal.timeout(5000) }).catch(() => null)

let res = await get('/api/health')
for (let i = 0; !quiet && !res?.ok && i < 30; i++) {
  await Bun.sleep(1000)
  res = await get('/api/health')
}
if (quiet) process.exit(res?.ok ? 0 : 1)

const health = res?.ok ? await res.json() : null
const root = await get('/')
const journalPath = join(import.meta.dir, '..', 'drizzle', 'meta', '_journal.json')
const journal = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')).entries.length : 0
const dir = process.env.BACKUP_DIR ?? 'backups'
const backups = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => !f.startsWith('.'))
      .sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs)
      .slice(0, 5)
  : []
const marker = join(dir, '.restored')
const restored = existsSync(marker) ? readFileSync(marker, 'utf8').split('\n') : null
console.log(JSON.stringify({ health, root: root ? `${root.status} ${root.headers.get('content-type') ?? ''}` : '', journal, backups, restored }))
