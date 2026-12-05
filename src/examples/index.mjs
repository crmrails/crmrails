// crmrails create <dir> --example <name>: an app assembled by running the generators, nothing copied.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { addEntity } from '../commands/entity.mjs'
import { addForm } from '../commands/form.mjs'
import { addBulk, addCalendar, addComments, addTasks, addViews } from '../commands/crm.mjs'
import * as crm from './crm.mjs'
import { catalog, lit, localeFile } from '../lib/i18n.mjs'

export const EXAMPLES = { crm }

// Quoted only when a shell would change it; the generator syntax needs no quotes.
const quote = (a) => (/^[\p{L}\p{N}_:,.=/@+-]+$/u.test(a) ? a : `"${a}"`)

/** Run the example's generator commands in the new app at root; returns the lines to print. The example's texts in other
 * languages: `ru` of the example, src/locales/<lang>.json for the rest. */
export async function buildExample(root, name, lang) {
  const { steps, ru } = EXAMPLES[name]
  const commands = []
  for (const [kind, ...argv] of steps) {
    const run = { entity: addEntity, form: addForm, tasks: addTasks, calendar: addCalendar, views: addViews, bulk: addBulk, comments: addComments }[kind]
    await run(argv, { root, snapshot: false, migrate: false, quiet: true })
    commands.push(`bunx crmrails add ${kind} ${argv.map(quote).join(' ')}`)
  }
  // The texts the generators left to translate (or took as written, like --title Contact us), in the app's language.
  if (lang !== 'en') {
    const path = join(root, localeFile(lang))
    const texts = lang === 'ru' ? ru : catalog(lang)
    let text = readFileSync(path, 'utf8')
    for (const en of Object.keys(ru)) text = text.replace(`${lit(en)}: ${lit(en)}, // TODO translate`, `${lit(en)}: ${lit(texts[en])},`).replace(`${lit(en)}: ${lit(en)},\n`, `${lit(en)}: ${lit(texts[en])},\n`)
    writeFileSync(path, text)
  }
  // The app's own notes (outside the generated part of AGENTS.md) say how it was built.
  const agents = join(root, 'AGENTS.md')
  const notes = `Built by \`crmrails create --example ${name}\`, which ran:\n\n${commands.map((c) => `    ${c}`).join('\n')}\n`
  writeFileSync(agents, readFileSync(agents, 'utf8').replace(/(## Project notes\n\n)[^\n]*\n/, `$1${notes}`))
  return [`example ${name}: ${commands.length} generator commands (listed in AGENTS.md, Project notes)`]
}
