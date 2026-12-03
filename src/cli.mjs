import { create } from './commands/create.mjs'
import { add, listPacks } from './commands/add.mjs'
import { addEntity } from './commands/entity.mjs'
import { check } from './commands/check.mjs'
import { db } from './commands/db.mjs'
import { snapshot, undo } from './commands/snapshot.mjs'
import { ship } from './commands/ship.mjs'
import { importData } from './commands/import.mjs'
import { addExternal } from './commands/external.mjs'
import { VERSION } from './lib/paths.mjs'

const HELP = `crmrails ${VERSION} — AI-first framework for CRMs and admin apps

Usage:
  crmrails create <dir> [--bare] [--no-install] [--lang ru]
                                                   new app (login + roles + CRM; --bare = without CRM; --lang ru = Russian UI)
  crmrails add <pack>                              add a pack (see: crmrails packs)
  crmrails add entity <plural> [field:type[!][,unique][=Label]...] [--parent <table>] [--shared] [--ledger] [--external]
                                                   new table + API + list page + record page + test
                                                   types: text int money date datetime bool enum(a|b|c); ! = required
  crmrails add external <table>...                 externalSource/externalId columns for crmrails import
  crmrails import <entity> <file|imports/x.json> [--dry-run] [--restart] [--owner <email>] [--id <column>]
                                                   upsert rows from CSV/XLSX/JSON or a REST API (config); snapshot first
  crmrails packs                                   list packs
  crmrails db [--allow-data-loss]                  generate a migration after editing app/db/*.ts
  crmrails db --redo                               replace the newest migration (only if data.db has not applied it)
  crmrails check [--pretty]                        verify types, security rules, migrations (JSON by default)
  crmrails snapshot                                save the code and the local database before a risky change
  crmrails undo [--code]                           restore the last snapshot (--code: keep the current data)
  crmrails ship init <user@host|local:/abs/path> [--domain d] [--port n] [--name prod]
                                                   set up a server once (bun, service, daily backups, Caddy + HTTPS)
  crmrails ship [--dry-run] [--name prod]          check, deploy, check the live app; rolls code and data back on failure
  crmrails ship rollback [--data]                  back to the previous release (--data: also the data; loses newer entries)
  crmrails ship backup [--pull] | ship status      back up the server now (--pull: copy here) | what runs there

Agents: read AGENTS.md in the app. Run "crmrails check" after every change.`

const [cmd, ...rest] = process.argv.slice(2)
const flags = new Set(rest.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]))
// "--lang ru" / "--lang=ru": the value is not a positional argument.
const langAt = rest.findIndex((a) => a === '--lang' || a.startsWith('--lang='))
const lang = langAt < 0 ? 'en' : rest[langAt].includes('=') ? rest[langAt].split('=')[1] : rest[langAt + 1]
const args = rest.filter((a, i) => !a.startsWith('--') && !(langAt >= 0 && i === langAt + 1 && !rest[langAt].includes('=')))

const commands = {
  create: () => create(args[0], { bare: flags.has('--bare'), install: !flags.has('--no-install'), lang }),
  add: () => (args[0] === 'entity' ? addEntity(rest.slice(rest.indexOf('entity') + 1)) : args[0] === 'external' ? addExternal(args.slice(1)) : add(args[0])),
  import: () => importData(rest),
  packs: () => listPacks(),
  check: () => check({ pretty: flags.has('--pretty') }),
  db: () => db({ allowDataLoss: flags.has('--allow-data-loss'), redo: flags.has('--redo') }),
  snapshot: () => snapshot(),
  undo: () => undo({ code: flags.has('--code') }),
  ship: () => ship(rest),
  version: () => console.log(VERSION),
  '--version': () => console.log(VERSION),
}

// exitCode instead of process.exit(): a long output to a pipe is written in full before node exits.
const run = commands[cmd]
if (!run) {
  console.log(HELP)
  process.exitCode = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0
} else {
  try {
    const code = await run()
    process.exitCode = typeof code === 'number' ? code : 0
  } catch (e) {
    console.error(`crmrails: ${e.message}`)
    process.exitCode = 1
  }
}
