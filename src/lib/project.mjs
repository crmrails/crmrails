import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, copyFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

export const CONFIG_FILE = 'crmrails.json'

export function readJSON(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function writeJSON(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

/** Walk up from cwd to the folder holding crmrails.json. */
export function findRoot(start = process.cwd()) {
  let dir = start
  while (true) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir
    const up = dirname(dir)
    if (up === dir) throw new Error(`no ${CONFIG_FILE} found — run this inside a crmrails app (or "crmrails create <dir>")`)
    dir = up
  }
}

export function loadConfig(root) {
  return readJSON(join(root, CONFIG_FILE))
}

export function saveConfig(root, config) {
  writeJSON(join(root, CONFIG_FILE), config)
}

/** Every file under dir, as paths relative to dir. */
export function listFiles(dir, skip = () => false) {
  const out = []
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      const rel = relative(dir, full)
      if (skip(rel, name)) continue
      if (statSync(full).isDirectory()) walk(full)
      else out.push(rel)
    }
  }
  if (existsSync(dir)) walk(dir)
  return out
}

/** Copy dir into dest. Files named "gitignore" become ".gitignore" (npm strips dotfiles from packages). */
export function copyDir(src, dest, { overwrite = false } = {}) {
  const written = []
  const skipped = []
  for (const rel of listFiles(src)) {
    const target = join(dest, rel.replace(/(^|[\\/])(gitignore|dockerignore)$/, '$1.$2'))
    if (existsSync(target) && !overwrite) {
      skipped.push(relative(dest, target))
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(src, rel), target)
    written.push(relative(dest, target))
  }
  return { written, skipped }
}
