// crmrails status [--json]: the app as crmrails knows it (src/lib/model.mjs).
// crmrails changes [--since <snapshot|git ref>] [--lang <locale>] [--json]: what changed since the last snapshot (or the
// one named, or a git commit), in plain words for the owner (src/lib/changes.mjs). It also writes .crmrails/changes.json,
// the list the app's Changes page shows (the last changes, one per snapshot, newest first; the latest can be undone).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { LANGS, FORMATS } from '../lib/i18n.mjs'
import { MODEL_VERSION, SNAP_DIR, dictionary, gitModel, modelsOf, snapshotIds, snapshotTime } from '../lib/model.mjs'
import { describeChanges, renderChanges } from '../lib/changes.mjs'

export const CHANGES_LOG = '.crmrails/changes.json'
/** How many changes the Changes page lists. */
const LOG_SIZE = 10
const CLI = resolve(fileURLToPath(import.meta.url), '..', '..', '..', 'bin', 'crmrails.mjs')

const noteOf = (root, id) => {
  const f = join(root, SNAP_DIR, id, '.note')
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : ''
}
const when = (id, lang) => new Intl.DateTimeFormat(FORMATS[lang]?.locale ?? 'en-US', { dateStyle: 'medium', timeStyle: 'short' }).format(snapshotTime(id))

/** crmrails status */
export async function status({ json = false } = {}) {
  const root = findRoot()
  const { current: m } = modelsOf(root)
  if (json) {
    console.log(JSON.stringify(m, null, 2))
    return 0
  }
  const own = Object.entries(m.tables).filter(([, t]) => !t.system && t.entity)
  const other = Object.entries(m.tables).filter(([e, t]) => !t.system && !t.entity && e !== 'users')
  const rows = (r) => (r.rows === 'all' ? 'all' : r.rows === 'own' ? 'own' : r.rows === 'id' ? 'their record' : `by ${r.rows}`)
  const out = [`${m.app.db === 'postgres' ? 'Postgres' : 'SQLite'} app, language ${m.app.lang}${m.app.tenants ? ', organizations' : ''}: ${own.length} table${own.length === 1 ? '' : 's'} of its own${other.length ? ` and ${other.length} from recipes` : ''}, roles ${m.roles.join(', ')}${Object.keys(m.accounts).length ? `, outside accounts ${Object.keys(m.accounts).join(', ')}` : ''}.`]
  for (const [exp, t] of [...own, ...other]) {
    const who = Object.entries(t.access)
      .filter(([a]) => a !== 'admin')
      .map(([a, r]) => `${a.replace(/^account:/, '')} ${r.can.filter((c) => c !== 'export').join('/')} ${rows(r)}${r.hide ? ` without ${r.hide.join(', ')}` : ''}`)
    out.push(`  ${exp} (${Object.keys(t.fields).length} fields)${t.public ? ', public' : ''}: ${who.length ? who.join('; ') : 'admins only'}`)
  }
  const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`
  out.push(`Public: ${n(m.public.pages.length, 'page')}; routers that take data from anyone: ${m.public.writes.length}. Messages: ${m.messages.channels.join(', ')}; reminders and jobs: ${m.jobs.length}.`)
  const pay = Object.entries(m.payments).map(([t, p]) => `${t} (${p.kind})`)
  if (pay.length || m.invoices) out.push(`Money: ${[...pay, ...(m.invoices ? [`invoices for ${m.invoices.customer}`] : [])].join(', ')}.`)
  const keys = Object.keys(m.integrations ?? {})
  out.push(`Settings with keys: ${keys.length ? keys.join(', ') : 'none'}. Deploy: ${m.deploy.length ? m.deploy.map((d) => `${d.name} → ${d.kind}${d.domain ? ` ${d.domain}` : ''}`).join(', ') : 'not set up'}.`)
  const ids = snapshotIds(root)
  out.push(ids.length ? `Last snapshot ${ids.at(-1)} (${noteOf(root, ids.at(-1))}); crmrails changes says what changed since.` : 'No snapshot yet.')
  console.log(out.join('\n'))
  return 0
}

/** The snapshot an argument names: its id or the only one starting with it. */
function snapshotNamed(root, spec) {
  const ids = snapshotIds(root)
  if (ids.includes(spec)) return spec
  const hits = ids.filter((id) => id.startsWith(spec))
  return hits.length === 1 ? hits[0] : null
}

/** crmrails changes */
export async function changes({ since = null, lang = null, json = false } = {}) {
  const root = findRoot()
  const appLang = loadConfig(root).lang ?? 'en'
  const l = lang ?? appLang
  if (!LANGS.includes(l)) throw new Error(`--lang ${l}: one of ${LANGS.join(', ')}`)
  const ids = snapshotIds(root)
  const snap = since ? snapshotNamed(root, since) : ids.at(-1)
  if (!since && !snap) {
    if (json) console.log(JSON.stringify({ since: null, lang: l, items: [] }))
    else console.log('No snapshot yet, so nothing to compare with: every generator takes one before it changes the app, and crmrails snapshot takes one now.')
    return 0
  }
  let before
  let after
  let from
  if (snap) {
    const r = modelsOf(root, { snapshots: [snap] })
    before = r.snapshots.get(snap)
    after = r.current
    if (!before) throw new Error(`the code in snapshot ${snap} does not load, so it cannot be compared; name an older one with --since`)
    from = { kind: 'snapshot', id: snap, at: snapshotTime(snap).toISOString(), note: noteOf(root, snap) }
  } else {
    before = gitModel(root, since)
    after = modelsOf(root).current
    from = { kind: 'git', ref: since }
  }
  const items = describeChanges(before, after, { lang: l, dict: dictionary(root, l) })
  try {
    refreshChangesLog(root, { current: after })
  } catch {}
  if (json) {
    console.log(JSON.stringify({ model: MODEL_VERSION, since: from, lang: l, items }, null, 2))
    return 0
  }
  const label = from.kind === 'snapshot' ? `${when(from.id, l)}${from.note ? ` (${from.note})` : ''}` : from.ref
  console.log(renderChanges(items, { lang: l, since: label }))
  return 0
}

/**
 * .crmrails/changes.json for the app's Changes page: the last changes, each the difference between a snapshot and the
 * next one (the newest: and the app now), in the app's language. Written by crmrails changes, after every generator, by
 * snapshot and by undo. Holds no data and no secrets: the same words crmrails changes prints.
 */
export function refreshChangesLog(root, { current = null } = {}) {
  const ids = snapshotIds(root).slice(-LOG_SIZE)
  const lang = loadConfig(root).lang ?? 'en'
  const file = join(root, CHANGES_LOG)
  if (!ids.length) {
    if (existsSync(file)) writeFileSync(file, JSON.stringify({ version: 1, lang, cli: CLI, entries: [] }, null, 2) + '\n')
    return
  }
  const r = modelsOf(root, { snapshots: ids, current: !current })
  const now = current ?? r.current
  const dict = dictionary(root, lang)
  const entries = ids.map((id, i) => ({
    snapshot: id,
    at: snapshotTime(id).toISOString(),
    note: noteOf(root, id),
    items: (() => {
      const a = r.snapshots.get(id)
      const b = i + 1 < ids.length ? r.snapshots.get(ids[i + 1]) : now
      return a && b ? describeChanges(a, b, { lang, dict }).map(({ group, risk, text }) => ({ group, risk, text })) : []
    })(),
  }))
  mkdirSync(join(root, '.crmrails'), { recursive: true })
  writeFileSync(file, JSON.stringify({ version: 1, lang, cli: CLI, updatedAt: new Date().toISOString(), entries: entries.reverse() }, null, 2) + '\n')
}
