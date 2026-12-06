// The home page of an app (app/ui/pages/Home.tsx): a card per feature at the markers, each shown only to a role that may
// read its table (reads() there follows app/rights.ts). The numbers come from the feature's own routes, which crmrails
// check calls as every role (rows of others, columns app/rights.ts hides).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { insertAtMarker } from './packs.mjs'

export const HOME_FILE = 'app/ui/pages/Home.tsx'

/**
 * Puts <component /> (exported by `from`, relative to app/ui/pages) on the home page for roles that read `table` (and do
 * not have `column` hidden). Returns null, or what to do by hand when Home.tsx has no markers (changed by the app).
 */
export function addHomeCard(root, { component, from, table, column = null }) {
  const path = join(root, HOME_FILE)
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (!text.includes('// crmrails:home-cards') || !text.includes('// crmrails:home-imports') || !/export function reads\(/.test(text)) {
    return `${HOME_FILE}: show <${component} /> (import { ${component} } from '${from}') on the home page for roles that may read ${table}`
  }
  insertAtMarker(root, { file: HOME_FILE, marker: 'home-imports', line: `import { ${component} } from '${from}'` })
  insertAtMarker(root, { file: HOME_FILE, marker: 'home-cards', line: `reads(user.role, '${table}'${column ? `, '${column}'` : ''}) && <${component} key="${component}" />,` })
  return null
}
