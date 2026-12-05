// crmrails selection: what the person pointed at with the Point button of `bun run dev` (app/dev/inspector.ts), as one
// line of JSON for the agent: file, line, component, table, route, text, selector.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot } from '../lib/project.mjs'

export function selection({ root = findRoot() } = {}) {
  const file = join(root, '.crmrails', 'selection.json')
  if (!existsSync(file)) {
    console.log(JSON.stringify({ selection: null, fix: 'nothing pointed at yet: the person runs bun run dev, presses Point at the bottom right (or Alt+clicks) on the element, then you run this again' }))
    return 1
  }
  const picked = JSON.parse(readFileSync(file, 'utf8'))
  console.log(JSON.stringify({ selection: picked }))
  return 0
}
