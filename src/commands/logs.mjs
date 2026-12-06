// crmrails logs — the app's error log (app/db/errors.ts) for the agent: what broke, where in the code, for whom, since when.
//   crmrails logs [--json] [--since 1h|30m|2d|<ISO time>] [--all] [--target <ship target>]
// Without --target it reads this folder's database (deploy/errors.ts with bun, .env as the app reads it); with it, the
// deployed app's, through ship's own channel (ssh or the local: folder of a server target, fly ssh console on Fly).
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { hasBun } from '../lib/run.mjs'
import { errorsReport } from '../deploy/common.mjs'
import { remoteErrors } from './ship.mjs'

const USAGE = 'usage: crmrails logs [--json] [--since 1h|30m|2d|<ISO time>] [--all] [--target <name>]'

/** 90s, 30m, 1h, 2d → seconds; an ISO time stays as it is. */
export function sinceArg(value) {
  const m = /^(\d+)\s*(s|m|h|d|w)$/.exec(value)
  if (m) return String(Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2]])
  if (!Number.isNaN(new Date(value).getTime()) && /^\d{4}-\d\d-\d\d/.test(value)) return new Date(value).toISOString()
  throw new Error(`--since ${value}: 30m, 1h, 2d or an ISO time (2026-12-05T09:00:00Z)\n${USAGE}`)
}

function parse(argv) {
  const o = { json: false, all: false, since: null, target: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`)
      return v
    }
    if (a === '--json') o.json = true
    else if (a === '--all') o.all = true
    else if (a === '--since') o.since = sinceArg(value())
    else if (a.startsWith('--since=')) o.since = sinceArg(a.slice(8))
    else if (a === '--target' || a === '--name') o.target = value()
    else if (a.startsWith('--target=')) o.target = a.slice(9)
    else throw new Error(`unknown ${a}\n${USAGE}`)
  }
  return o
}

function readLocal(root, args) {
  if (!existsSync(join(root, 'deploy', 'errors.ts'))) return { ok: false, error: 'this app has no deploy/errors.ts: it was made before crmrails 0.10, so it keeps no error log' }
  if (!hasBun()) return { ok: false, error: 'Bun is needed to read the database: npm install -g bun' }
  const r = spawnSync('bun', ['deploy/errors.ts', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return errorsReport(r.stdout, (r.stderr || 'deploy/errors.ts gave no answer').trim().split('\n').slice(-2).join(' '))
}

const NEXT = 'reproduce it (crmrails try runs every route as each role; or a test in app/test with the same role and input), fix it, crmrails check, then crmrails ship; mark it fixed on the Problems page'

export function logs(argv) {
  const o = parse(argv)
  const root = findRoot()
  if (o.target && !loadConfig(root).deploy?.[o.target]) throw new Error(`no deploy target "${o.target}" in crmrails.json (ship status lists what is deployed; crmrails help deploy)`)
  const args = [...(o.since ? ['--since', o.since] : []), ...(o.all ? ['--all'] : [])]
  const report = o.target ? remoteErrors(root, o.target, args) : readLocal(root, args)
  const where = o.target ? `target ${o.target}` : 'this folder (data of bun run dev)'
  if (o.json) {
    console.log(JSON.stringify({ ...report, where, ...(report.ok && report.problems.length ? { next: NEXT } : {}) }))
    return report.ok ? 0 : 1
  }
  if (!report.ok) {
    console.error(`crmrails logs: ${report.error}`)
    return 1
  }
  const list = report.problems
  const lines = [`${list.length} problem${list.length === 1 ? '' : 's'}${o.all ? '' : ' not marked fixed'}${report.since ? ` seen since ${report.since}` : ''} — ${where}, release ${report.release}`]
  for (const p of list) {
    lines.push(`${p.level === 'warning' ? '!' : '✗'} ${p.kind} ${p.place}${p.status ? ` → ${p.status}` : ''}  ×${p.count}  ${p.firstSeen} … ${p.lastSeen}${p.roles.length ? `  (${p.roles.join(', ')})` : ''}${p.fixed ? '  fixed' : ''}`)
    lines.push(`    ${p.errorClass ?? 'Error'}: ${p.message}`)
    for (const s of (p.stack ?? '').split('\n').filter(Boolean)) lines.push(`      ${s}`)
  }
  if (list.length) lines.push(`next: ${NEXT}`)
  else if (report.note) lines.push(report.note)
  console.log(lines.join('\n'))
  return 0
}
