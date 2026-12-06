// crmrails import <entity> <file | imports/<service>.json> — reads, validates and resumes; src/import/engine.ts (bun) writes.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { findRoot } from '../lib/project.mjs'
import { hasBun } from '../lib/run.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { importConfigProblems, isImportConfig, lineOfKey } from '../import/config.mjs'
import { markImported, snapshotHasDatabase, takeSnapshot } from './snapshot.mjs'

const EXAMPLES_DIR = join(FRAMEWORK_ROOT, 'imports', 'examples')
const EXAMPLES = existsSync(EXAMPLES_DIR) ? readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort().join(', ') : ''
const USAGE = `usage: crmrails import <entity> <source> [--dry-run] [--restart] [--owner <email>] [--org <slug>] [--save-tokens]
       crmrails import --init <service>   copy an example config to imports/<service>.json (${EXAMPLES})
  <source>: imports/<service>.json (a REST API or a file described by a config), or a .csv/.tsv/.xlsx/.json file
  file without a config: columns named like the fields are imported; --id <column> (default "id"),
            --name <source name> (default: the file name), --sheet <name> (xlsx), --items <path> (json)
  --dry-run  report what would be created, updated and rejected; write nothing
  --restart  ignore the position saved by an interrupted run and start from the beginning
  --owner    who owns the new rows (default: the first admin); with an owner mapping, the rows whose owner is not mapped
  --save-tokens  OAuth2: let import write the new access and refresh tokens to .env (ask the user first)
  --org      in an app with organizations: the organization the rows go to (owner: its first admin)`

const MAX_PRINTED_REJECTS = 10
const SNAP_DIR = '.crmrails/snapshots'
const IMPORT_DIR = '.crmrails/imports'

function parseArgs(argv) {
  const out = { entity: null, source: null, dryRun: false, restart: false, saveTokens: false, owner: null, org: null, id: null, name: null, sheet: null, items: null, init: null }
  const valued = { '--owner': 'owner', '--org': 'org', '--id': 'id', '--name': 'name', '--sheet': 'sheet', '--items': 'items', '--init': 'init' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const [flag, inline] = a.split(/=(.*)/s)
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--restart') out.restart = true
    else if (a === '--save-tokens') out.saveTokens = true
    else if (valued[flag]) {
      const v = inline ?? argv[++i]
      if (!v) throw new Error(`${flag} needs a value\n${USAGE}`)
      out[valued[flag]] = v
    } else if (a.startsWith('--')) throw new Error(`unknown option ${a}\n${USAGE}`)
    else if (!out.entity) out.entity = a
    else if (!out.source) out.source = a
    else throw new Error(`unexpected argument ${a}\n${USAGE}`)
  }
  if (out.init) {
    if (out.entity) throw new Error(`--init takes only the service name\n${USAGE}`)
  } else if (!out.entity || !out.source) throw new Error(USAGE)
  return out
}

export async function importData(argv) {
  const root = findRoot()
  const a = parseArgs(argv)
  if (a.init) return initConfig(root, a.init)
  if (!hasBun()) throw new Error('bun is needed to import; install bun (https://bun.sh)')
  const path = resolve(process.cwd(), a.source)
  if (!existsSync(path)) throw new Error(`${a.source} not found`)
  const ext = extname(path).toLowerCase()
  const text = ext === '.json' ? readFileSync(path, 'utf8') : null
  let parsed = null
  if (text !== null) {
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      throw new Error(`${a.source} is not valid JSON: ${e.message}`)
    }
  }

  let config
  if (isImportConfig(parsed)) {
    if (parsed.hook !== undefined) throw new Error(`${a.source} is the mapping of a webhook (crmrails add hook): deliveries come to /api/hooks/${basename(path, '.json')}/<secret>; there is nothing to import from it`)
    const problems = importConfigProblems(parsed, text)
    if (problems.length) {
      throw new Error(`${a.source} cannot be used:\n${problems.map((p) => `  line ${p.at !== undefined ? text.slice(0, p.at).split('\n').length : lineOfKey(text, p.key)}: ${p.message}\n    fix: ${p.fix}`).join('\n')}`)
    }
    if (!parsed.entities[a.entity]) throw new Error(`${a.source} has no entities.${a.entity} (it has: ${Object.keys(parsed.entities).join(', ') || 'none'})`)
    config = { source: basename(path, '.json'), ...parsed }
  } else {
    // A plain file: columns are matched to fields by name; the engine picks them.
    const name = (a.name ?? basename(path, extname(path))).replace(/[^\w.-]+/g, '-').slice(0, 60)
    const rel = relative(root, path)
    config = { source: name, file: rel.startsWith('..') ? path : rel, sheet: a.sheet ?? undefined, items: a.items ?? undefined, entities: { [a.entity]: { id: a.id ?? undefined } } }
  }
  const mode = config.baseUrl ? 'api' : 'file'
  const dataFile = mode === 'file' ? resolve(root, config.file) : null
  if (dataFile && !existsSync(dataFile)) throw new Error(`file not found: ${config.file} (a "file" in a config is relative to the app folder)`)

  // An interrupted run saved its position; continue from it when nothing it depends on changed.
  const statePath = join(root, IMPORT_DIR, `state-${config.source}-${a.entity}.json`)
  const fingerprint = createHash('sha1')
    .update(JSON.stringify(config))
    .update(dataFile ? `${statSync(dataFile).size}:${statSync(dataFile).mtimeMs}` : '')
    .digest('hex')
  let state = null
  const notes = []
  if (!a.dryRun && existsSync(statePath)) {
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    if (a.restart) rmSync(statePath)
    else if (saved.fingerprint === fingerprint && (!saved.snapshot || existsSync(join(root, SNAP_DIR, saved.snapshot)))) state = saved
    else {
      rmSync(statePath)
      notes.push('the position saved by the interrupted run was dropped (the config, the file or the snapshot changed); started from the beginning')
    }
  }
  const snapshot = a.dryRun ? null : state ? state.snapshot : takeSnapshot(root, `before import ${a.entity} from ${config.source}`)

  const opts = {
    entity: a.entity,
    mode,
    config,
    configDir: root,
    dryRun: a.dryRun,
    saveTokens: a.saveTokens,
    owner: a.owner,
    org: a.org,
    statePath,
    state,
    stateBase: { source: config.source, entity: a.entity, fingerprint, snapshot },
  }
  const r = spawnSync('bun', [join(FRAMEWORK_ROOT, 'src', 'import', 'engine.ts'), root, JSON.stringify(opts)], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 256 * 1024 * 1024,
  })
  const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('@@crmrails-import@@'))
  const result = line ? JSON.parse(line.slice('@@crmrails-import@@'.length)) : { ok: false, error: `the import engine stopped: ${(r.stdout ?? '').trim().split('\n').slice(-3).join(' ') || 'see the messages above'}`, written: false, rejects: [] }

  // Nothing written by a fresh run: the snapshot would only add an empty step to undo.
  let kept = snapshot
  if (snapshot && !state && !result.written && !existsSync(statePath)) {
    rmSync(join(root, SNAP_DIR, snapshot), { recursive: true, force: true })
    kept = null
  }
  // The data as this import left it: undo then refuses when rows were entered or changed after it (not the imported ones).
  if (kept && !a.dryRun) markImported(root, kept)

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const reportRel = `${IMPORT_DIR}/${stamp}-${config.source}-${a.entity}${a.dryRun ? '-dry-run' : ''}.json`
  mkdirSync(join(root, IMPORT_DIR), { recursive: true })
  const { rejects = [], ...summary } = result
  writeFileSync(join(root, reportRel), JSON.stringify({ ...summary, snapshot: kept, rejects }, null, 2) + '\n')

  let next
  if (result.envUpdated?.length) notes.push(`.env updated: ${result.envUpdated.join(', ')} (the service issued new tokens)`)
  if (result.ok && a.dryRun) next = `nothing was written. ${result.rejected ? 'Rejected rows are skipped by the real run; fix the mapping first if they matter. ' : ''}Import with the same command without --dry-run.`
  else if (result.ok) next = !kept ? 'nothing changed in the database' : snapshotHasDatabase(root, kept) ? `"crmrails undo" puts the database back as it was before this import` : 'the snapshot before this import holds the code only (the database was not copied: crmrails help database), so crmrails undo cannot take these rows out'
  else if (existsSync(statePath)) {
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    next = `pages before ${result.stoppedAt ?? 'the error'} are saved. Fix the cause and run the same command again: it continues from ${saved.label}. "crmrails undo" reverts everything this import wrote.`
  } else next = 'nothing was saved; fix the cause and run the same command again'

  const out = { ...summary, snapshot: kept, report: reportRel, rejects: rejects.slice(0, MAX_PRINTED_REJECTS) }
  if (rejects.length > MAX_PRINTED_REJECTS) out.moreRejects = rejects.length - MAX_PRINTED_REJECTS
  if (notes.length) out.notes = notes
  out.next = next
  console.log(JSON.stringify(out, null, 2))
  return result.ok ? 0 : 1
}

/** crmrails import --init <service>: an example config copied to imports/, with what is left to do. */
function initConfig(root, service) {
  const name = String(service).toLowerCase().replace(/\.json$/, '')
  const from = join(EXAMPLES_DIR, `${name}.json`)
  if (!/^[\w.-]+$/.test(name) || !existsSync(from)) throw new Error(`no example config "${service}"; examples: ${EXAMPLES}. For another service write imports/<service>.json from its API docs (crmrails help import)`)
  const to = join(root, 'imports', `${name}.json`)
  if (existsSync(to)) throw new Error(`imports/${name}.json already exists; edit it, or remove it to copy the example again`)
  const text = readFileSync(from, 'utf8')
  const config = JSON.parse(text)
  mkdirSync(join(root, 'imports'), { recursive: true })
  writeFileSync(to, text)
  const auth = config.auth ?? {}
  const envNames = new Set([...`${config.baseUrl ?? ''}${Object.values(config.entities).map((e) => e.endpoint ?? '').join('')}`.matchAll(/\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]))
  for (const k of ['env', 'userEnv', 'passwordEnv', 'accessTokenEnv']) if (auth[k]) envNames.add(auth[k])
  for (const v of Object.values(auth.bodyEnv ?? {})) envNames.add(v)
  const out = {
    created: `imports/${name}.json`,
    about: config.about,
    env: [...envNames].map((n) => `${n}=  (ask the user; it goes in .env, never in the config)`),
    entities: Object.keys(config.entities),
    next: [
      'check every "fields" path and "map" value against the user\'s account (a --dry-run shows what is read)',
      'make the tables the config fills, with --external (or bunx crmrails add external <table>), and rename "entities" keys to them',
      `import parents first, in this order: ${Object.keys(config.entities).join(', ')}`,
    ],
  }
  console.log(JSON.stringify(out, null, 2))
  return 0
}
