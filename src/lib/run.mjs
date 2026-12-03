import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function hasBun() {
  return spawnSync('bun', ['--version'], { stdio: 'ignore' }).status === 0
}

/** Run a command; returns { status, stdout, stderr }. */
export function run(cmd, args, { cwd, quiet = true } = {}) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', stdio: quiet ? 'pipe' : 'inherit', env: process.env })
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error }
}

/** Path to a binary installed in the app's node_modules/.bin. */
export function localBin(root, name) {
  const p = join(root, 'node_modules', '.bin', name)
  if (!existsSync(p)) throw new Error(`${name} is not installed in this app — run "bun install" first`)
  return p
}
