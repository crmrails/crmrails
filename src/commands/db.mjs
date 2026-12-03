import { existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot } from '../lib/project.mjs'
import { localBin, run } from '../lib/run.mjs'

export const ALLOW_MARKER = '-- crmrails:allow-data-loss'

/**
 * Statements in a migration that destroy data.
 * Drizzle rebuilds SQLite tables as CREATE __new_x / INSERT / DROP x / RENAME __new_x TO x;
 * that DROP keeps the rows, so it is not flagged (dropped columns inside a rebuild are a known gap).
 */
export function dangerousStatements(sql) {
  const found = []
  const rebuilt = new Set([...sql.matchAll(/ALTER TABLE [`"]?__new_(\w+)[`"]? RENAME TO/gi)].map((m) => m[1]))
  for (const m of sql.matchAll(/DROP TABLE (?:IF EXISTS )?[`"]?(\w+)[`"]?/gi)) {
    if (!rebuilt.has(m[1])) found.push(`DROP TABLE ${m[1]}`)
  }
  for (const m of sql.matchAll(/ALTER TABLE [`"]?(\w+)[`"]? DROP COLUMN [`"]?(\w+)[`"]?/gi)) {
    found.push(`DROP COLUMN ${m[1]}.${m[2]}`)
  }
  for (const m of sql.matchAll(/^\s*(DELETE FROM|TRUNCATE)\s+[`"]?(\w+)/gim)) found.push(`${m[1].toUpperCase()} ${m[2]}`)
  return found
}

/** Migrations that lose data and were not explicitly approved. */
export function unapprovedDataLoss(root) {
  const dir = join(root, 'drizzle')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => {
      const sql = readFileSync(join(dir, f), 'utf8')
      return { file: `drizzle/${f}`, statements: sql.includes(ALLOW_MARKER) ? [] : dangerousStatements(sql) }
    })
    .filter((m) => m.statements.length)
}

/** Remove a just-generated migration completely: SQL file, snapshot and journal entry. */
function discardMigration(root, file) {
  const dir = join(root, 'drizzle')
  const tag = file.replace(/\.sql$/, '')
  rmSync(join(dir, file), { force: true })
  rmSync(join(dir, 'meta', `${tag.slice(0, 4)}_snapshot.json`), { force: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  if (existsSync(journalPath)) {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
    journal.entries = journal.entries.filter((e) => e.tag !== tag)
    writeFileSync(journalPath, JSON.stringify(journal, null, 2))
  }
}

export function generateMigration(root, { allowDataLoss = false } = {}) {
  const sqlFiles = () => (existsSync(join(root, 'drizzle')) ? readdirSync(join(root, 'drizzle')).filter((f) => f.endsWith('.sql')) : [])
  const before = sqlFiles()
  const r = run(localBin(root, 'drizzle-kit'), ['generate'], { cwd: root })
  const output = (r.stdout + r.stderr).trim()
  if (r.status !== 0 || /\bError\b|ENOENT|errno/.test(output)) {
    return { ok: false, message: 'drizzle-kit generate failed: ' + output.split('\n').slice(-5).join(' ') }
  }
  const created = sqlFiles().filter((f) => !before.includes(f))
  if (!created.length) return { ok: true, message: 'no schema changes' }

  const lossy = created
    .map((f) => ({ f, statements: dangerousStatements(readFileSync(join(root, 'drizzle', f), 'utf8')) }))
    .filter((x) => x.statements.length)
  if (lossy.length && !allowDataLoss) {
    for (const f of created) discardMigration(root, f)
    return {
      ok: false,
      message:
        `NOT created: this schema change deletes data (${lossy.flatMap((x) => x.statements).join(', ')}). ` +
        'Ask the user in plain words, e.g. "this removes the field X and everything stored in it — ok?". ' +
        'If they agree: bunx crmrails db --allow-data-loss. If not: change app/db back.',
    }
  }
  for (const x of lossy) {
    const path = join(root, 'drizzle', x.f)
    writeFileSync(path, `${ALLOW_MARKER} (approved by the user)\n${readFileSync(path, 'utf8')}`)
  }
  return { ok: true, message: `created ${created.join(', ')}${lossy.length ? ' (deletes data — approved)' : ''}; applied automatically on next start` }
}

export async function db({ allowDataLoss = false } = {}) {
  const root = findRoot()
  const r = generateMigration(root, { allowDataLoss })
  console.log(r.message)
  return r.ok ? 0 : 1
}
