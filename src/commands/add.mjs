import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { applyPack, availablePacks } from '../lib/packs.mjs'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'

export function listPacks() {
  let installed = []
  try {
    installed = loadConfig(findRoot()).packs
  } catch {}
  console.log('Frozen packs (kept, not developed; install with: crmrails add <pack> --frozen):')
  for (const p of availablePacks()) {
    console.log(`${installed.includes(p.name) ? '*' : ' '} ${p.name.padEnd(10)} ${p.description}`)
  }
  return 0
}

export async function add(name, { frozen = false } = {}) {
  if (!name) throw new Error('usage: crmrails add entity|form|total|view|catalog|booking|classes|role|accounts|payments|notifications|reminder|job|report|print|tasks|calendar|views|bulk|comments|embed|hook|external|tenants ...   (see crmrails help)')
  if (!frozen) throw new Error(`"${name}" is not a generator. Generators: add entity, add form, add total, add view, add catalog, add booking, add classes, add role, add accounts, add payments, add notifications, add reminder, add job, add report, add print, add tasks, add calendar, add views, add bulk, add comments, add embed, add hook, add external, add tenants. Frozen packs (old hand-written code) install only with --frozen`)
  const root = findRoot()
  if (loadConfig(root).tenants) throw new Error('frozen packs have no organizations (orgId); they cannot be added to an app made with --tenants')
  if (loadConfig(root).db === 'postgres') throw new Error('frozen packs are written for SQLite only; in a Postgres app build the same thing with generators (crmrails help)')
  if (!['en', 'ru', undefined].includes(loadConfig(root).lang)) throw new Error('frozen packs have texts in English and Russian only; in this app build the same thing with generators (crmrails help)')
  // Frozen packs bring their own activity log; it clashes with the one the generators wrote (two exports named activities).
  if (existsSync(join(root, 'app', 'db', 'activity.ts')) && !loadConfig(root).packs.length)
    throw new Error('frozen packs go only into an app with no generated tables (they bring their own activity log, which clashes with the generated one). Build the same thing with generators instead: crmrails help')
  if (loadConfig(root).packs.includes(name)) {
    console.log(`${name} is already installed`)
    return 0
  }
  const snap = takeSnapshot(root, `before add ${name}`)
  const report = applyPack(root, name)
  const out = [`added: ${report.added.join(', ')}`, `snapshot: ${snap} (undo with "crmrails undo")`]
  if (report.files.length) out.push(`files: ${report.files.join(', ')}`)
  if (report.skipped.length) out.push(`kept your existing files (not overwritten): ${report.skipped.join(', ')}`)
  if (report.inserts.length) out.push(`wired: ${report.inserts.join(' | ')}`)

  if (hasBun()) {
    const inst = run('bun', ['install'], { cwd: root })
    if (inst.status !== 0) out.push('bun install failed: ' + (inst.stderr || inst.stdout).trim())
    const mig = generateMigration(root)
    out.push(`migration: ${mig.message}`)
  } else {
    out.push('next: bun install && bunx crmrails db')
  }
  out.push('next: bunx crmrails check')
  console.log(out.join('\n'))
  return 0
}
