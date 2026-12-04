// Pieces of template/base that generators need, added to apps created before the pieces existed.
// Each function adds only what is missing and returns the paths it changed (for the generator's summary).
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertAtMarker } from './packs.mjs'
import { loadConfig } from './project.mjs'
import { TEMPLATE_DIR } from './paths.mjs'

/** Copy template/base files (e.g. app/api/_export.ts) the app does not have. */
export function ensureTemplateFiles(root, rels) {
  const added = []
  for (const rel of rels) {
    if (existsSync(join(root, rel))) continue
    copyFileSync(join(TEMPLATE_DIR, rel), join(root, rel))
    added.push(rel)
  }
  return added
}

/** The end of a template file from the line that starts `head` on. */
function tail(rel, head) {
  const text = readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
  const at = text.indexOf(head)
  if (at < 0) throw new Error(`crmrails template: ${rel} has no "${head.trim().slice(0, 40)}"`)
  return text.slice(at)
}

/** exportLink, periodPresets, periodLabel and Chart in app/ui/kit.tsx, and the chart and print styles in styles.css. */
export function ensureKitParts(root) {
  const changed = []
  const kit = join(root, 'app', 'ui', 'kit.tsx')
  const kitText = readFileSync(kit, 'utf8')
  if (!/export function exportLink\b/.test(kitText)) {
    writeFileSync(kit, kitText.trimEnd() + '\n' + tail('app/ui/kit.tsx', "\n/**\n * A download link for a list's export"))
    changed.push('app/ui/kit.tsx (exportLink, periodPresets, Chart)')
  }
  const css = join(root, 'app', 'ui', 'styles.css')
  const cssText = readFileSync(css, 'utf8')
  if (!cssText.includes('.chart-mark')) {
    writeFileSync(css, cssText.trimEnd() + '\n' + tail('app/ui/styles.css', '\n/* Charts (Chart in kit.tsx)'))
    changed.push('app/ui/styles.css (charts, printing)')
  }
  return changed
}

/** In a Russian app: entries of template/base app/locales/ru.ts for `keys` the app's dictionary lacks. */
export function ensureRussian(root, keys) {
  if (loadConfig(root).lang !== 'ru') return []
  const path = join(root, 'app', 'locales', 'ru.ts')
  if (!existsSync(path)) return []
  const template = readFileSync(join(TEMPLATE_DIR, 'app', 'locales', 'ru.ts'), 'utf8')
  const added = []
  for (const key of keys) {
    const have = readFileSync(path, 'utf8')
    const quoted = `'${key.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}':`
    if (have.includes(quoted)) continue
    const line = template.split('\n').find((l) => l.trim().startsWith(quoted))
    if (!line) continue
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: line.trim() })
    added.push(key)
  }
  return added
}
