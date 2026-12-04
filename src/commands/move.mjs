// crmrails db --to postgres [--url postgres://…] — move a SQLite app to Postgres, code and data:
//   1. every row of data.db is read through the app's own tables (so dates, booleans and JSON keep their types) into
//      .crmrails/move/rows.json; data.db itself is not changed;
//   2. the code becomes a Postgres app: the files of template/postgres, pg and PGlite in package.json, every file of app/
//      through toPostgres, crmrails.json "db": "postgres"; the SQLite migrations move to drizzle-sqlite/ and one new
//      migration is generated from app/db;
//   3. the rows go into the database of DATABASE_URL (--url, the environment, .env; without one, PGlite in ./data.pglite),
//      parents before children, in one transaction, and each id sequence continues after the highest id.
// A snapshot is taken first (crmrails undo puts the SQLite code back).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, readJSON, saveConfig, writeJSON } from '../lib/project.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { convertChanged, dialectOf } from '../lib/dialect.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration, databaseUrl } from './db.mjs'
import { PG_DEPS, usePostgres } from './create.mjs'
import { renderAgents } from '../lib/packs.mjs'

const MOVE_DIR = '.crmrails/move'

export async function moveToPostgres({ to = 'postgres', url = null } = {}) {
  if (to !== 'postgres') throw new Error(`--to ${to}: an app moves to postgres (crmrails db --to postgres)`)
  const root = findRoot()
  const config = loadConfig(root)
  if (dialectOf(root) === 'postgres') throw new Error('this app keeps its data in Postgres already (crmrails.json "db": "postgres")')
  if (config.packs?.length) throw new Error(`frozen packs (${config.packs.join(', ')}) are written for SQLite only; this app cannot move to Postgres`)
  if (!hasBun()) throw new Error('bun is needed to read data.db and write the rows; install it (https://bun.sh)')
  if (!existsSync(join(root, 'node_modules'))) throw new Error('run bun install first')
  if (url !== null && !/^(postgres(ql)?:\/\/|pglite:)/.test(url)) throw new Error('--url: postgres://user:password@host:5432/name (or pglite:./folder)')
  const out = []
  const snap = takeSnapshot(root, 'before db --to postgres')
  out.push(`snapshot: ${snap} (crmrails undo --code puts the SQLite code back; data.db is not changed)`)

  // 1. The rows, read through the SQLite schema.
  const dir = join(root, MOVE_DIR)
  mkdirSync(dir, { recursive: true })
  const rowsFile = join(dir, 'rows.json')
  const exported = run('bun', [join(FRAMEWORK_ROOT, 'src', 'move', 'export.ts'), root, rowsFile], { cwd: root })
  if (exported.status !== 0) throw new Error(`could not read data.db: ${(exported.stderr || exported.stdout).trim().split('\n').slice(-3).join(' ')}`)
  const counts = JSON.parse(exported.stdout.trim().split('\n').pop())
  out.push(`read ${Object.values(counts).reduce((a, b) => a + b, 0)} rows of ${Object.keys(counts).length} tables from data.db into ${MOVE_DIR}/rows.json`)

  // 2. The code.
  const pkgPath = join(root, 'package.json')
  const pkg = readJSON(pkgPath)
  usePostgres(root, pkg)
  writeJSON(pkgPath, pkg)
  saveConfig(root, { ...loadConfig(root), db: 'postgres' })
  renderAgents(root)
  const converted = convertChanged(root)
  if (existsSync(join(root, 'drizzle'))) {
    rmSync(join(root, 'drizzle-sqlite'), { recursive: true, force: true })
    renameSync(join(root, 'drizzle'), join(root, 'drizzle-sqlite'))
  }
  const inst = run('bun', ['install'], { cwd: root })
  if (inst.status !== 0) throw new Error(`bun install failed: ${(inst.stderr || inst.stdout).trim().split('\n').slice(-3).join(' ')}`)
  const mig = generateMigration(root)
  if (!mig.ok) throw new Error(`the Postgres migration was not made: ${mig.message}`)
  out.push(`code: ${converted.length} files now for Postgres (template/postgres, pg ${PG_DEPS.pg}, PGlite ${PG_DEPS.pglite}); the SQLite migrations moved to drizzle-sqlite/; ${mig.message}`)

  // 3. The rows into Postgres.
  if (url) {
    const envPath = join(root, '.env')
    const env = existsSync(envPath) ? readFileSync(envPath, 'utf8') : ''
    if (!/^DATABASE_URL=/m.test(env)) writeFileSync(envPath, `${env.trimEnd()}${env ? '\n' : ''}DATABASE_URL=${url}\n`)
  }
  const target = url ?? databaseUrl(root)
  const imported = spawnBun(root, [join(FRAMEWORK_ROOT, 'src', 'move', 'import.ts'), root, rowsFile], { DATABASE_URL: target })
  if (imported.status !== 0) throw new Error(`the rows were not written to ${describe(target)} (nothing was written; the code is converted already, run crmrails db --to postgres again after fixing it, or crmrails undo --code): ${(imported.stderr || imported.stdout).trim().split('\n').slice(-3).join(' ')}`)
  const written = JSON.parse(imported.stdout.trim().split('\n').pop())
  out.push(`wrote ${Object.values(written).reduce((a, b) => a + b, 0)} rows into ${describe(target)}${url ? ' (DATABASE_URL in .env)' : ''}; ids continue after the highest one`)
  out.push('next: bunx crmrails check, then bunx crmrails try; on the server put DATABASE_URL in .env.production (crmrails help database)')
  console.log(out.join('\n'))
  return 0
}

const describe = (url) => (url.startsWith('pglite:') ? `PGlite (${url.slice('pglite:'.length)})` : url.replace(/\/\/[^@/]*@/, '//…@'))

function spawnBun(root, args, env) {
  const prev = { ...process.env }
  Object.assign(process.env, env)
  try {
    return run('bun', args, { cwd: root })
  } finally {
    for (const k of Object.keys(env)) {
      if (prev[k] === undefined) delete process.env[k]
      else process.env[k] = prev[k]
    }
  }
}
