import { create } from './commands/create.mjs'
import { add, listPacks } from './commands/add.mjs'
import { addEntity } from './commands/entity.mjs'
import { check } from './commands/check.mjs'
import { db } from './commands/db.mjs'
import { snapshot, undo } from './commands/snapshot.mjs'
import { VERSION } from './lib/paths.mjs'

const HELP = `crmrails ${VERSION} — AI-first framework for CRMs and admin apps

Usage:
  crmrails create <dir> [--bare] [--no-install]   new app (login + roles + CRM; --bare = without CRM)
  crmrails add <pack>                              add a pack (see: crmrails packs)
  crmrails add entity <plural> [field:type[!]...] [--parent <table>] [--shared]
                                                   new table + API + list page + record page
                                                   types: text int money date bool enum(a|b|c); ! = required
  crmrails packs                                   list packs
  crmrails db [--allow-data-loss]                  generate a migration after editing app/db/*.ts
  crmrails db --redo                               replace the newest migration (only if data.db has not applied it)
  crmrails check [--pretty]                        verify types, security rules, migrations (JSON by default)
  crmrails snapshot                                save the current code before a risky change
  crmrails undo                                    restore the last snapshot

Agents: read AGENTS.md in the app. Run "crmrails check" after every change.`

const [cmd, ...rest] = process.argv.slice(2)
const flags = new Set(rest.filter((a) => a.startsWith('--')))
const args = rest.filter((a) => !a.startsWith('--'))

const commands = {
  create: () => create(args[0], { bare: flags.has('--bare'), install: !flags.has('--no-install') }),
  add: () => (args[0] === 'entity' ? addEntity(rest.slice(rest.indexOf('entity') + 1)) : add(args[0])),
  packs: () => listPacks(),
  check: () => check({ pretty: flags.has('--pretty') }),
  db: () => db({ allowDataLoss: flags.has('--allow-data-loss'), redo: flags.has('--redo') }),
  snapshot: () => snapshot(),
  undo: () => undo(),
  version: () => console.log(VERSION),
  '--version': () => console.log(VERSION),
}

const run = commands[cmd]
if (!run) {
  console.log(HELP)
  process.exit(cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0)
}

try {
  const code = await run()
  process.exit(typeof code === 'number' ? code : 0)
} catch (e) {
  console.error(`crmrails: ${e.message}`)
  process.exit(1)
}
