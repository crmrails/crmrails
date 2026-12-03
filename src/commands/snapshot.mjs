import { existsSync, mkdirSync, readdirSync, rmSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { findRoot, listFiles } from '../lib/project.mjs'

const SNAP_DIR = '.crmrails/snapshots'
const SKIP = new Set(['node_modules', '.crmrails', '.git', 'data.db', 'data.db-wal', 'data.db-shm', '.env'])

/** Copy the app's source (not node_modules, not the database) into .crmrails/snapshots/<time>. */
export function takeSnapshot(root, note = '') {
  const id = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = join(root, SNAP_DIR, id)
  for (const rel of listFiles(root, (rel, name) => SKIP.has(name))) {
    mkdirSync(dirname(join(dest, rel)), { recursive: true })
    copyFileSync(join(root, rel), join(dest, rel))
  }
  writeFileSync(join(dest, '.note'), note)
  return id
}

export async function snapshot() {
  const root = findRoot()
  console.log(`snapshot ${takeSnapshot(root, 'manual')} saved. Restore with "crmrails undo". The database (data.db) is not included.`)
  return 0
}

export async function undo() {
  const root = findRoot()
  const dir = join(root, SNAP_DIR)
  const snaps = existsSync(dir) ? readdirSync(dir).sort() : []
  if (!snaps.length) throw new Error('no snapshots to restore')
  const id = snaps.at(-1)
  const src = join(dir, id)
  const keep = new Set(listFiles(src).filter((f) => f !== '.note'))
  // Remove source files created after the snapshot, then restore the snapshot's files.
  for (const rel of listFiles(root, (r, name) => SKIP.has(name))) {
    if (!keep.has(rel)) rmSync(join(root, rel))
  }
  for (const rel of keep) {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    copyFileSync(join(src, rel), join(root, rel))
  }
  const note = readFileSync(join(src, '.note'), 'utf8')
  rmSync(src, { recursive: true })
  console.log(`restored snapshot ${id}${note ? ` (${note})` : ''}. If package.json changed, run "bun install". The database was not touched.`)
  return 0
}
