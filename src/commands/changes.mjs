// crmrails status [--json]: the app as crmrails knows it (src/lib/model.mjs).
// crmrails changes [--since <snapshot|last|first|git ref>] [--lang <locale>] [--json]: every change since the first
// snapshot (the app as created), newest first, or what changed since the snapshot or git commit named, in plain words for
// the owner (src/lib/changes.mjs). It also writes .crmrails/changes.json, the list the app's Changes page shows (the same
// changes, newest first; the latest can be undone).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findRoot, loadConfig } from '../lib/project.mjs'
import { LANGS, FORMATS } from '../lib/i18n.mjs'
import { MODEL_VERSION, SNAP_DIR, dictionary, gitModel, modelsOf, snapshotIds, snapshotTime } from '../lib/model.mjs'
import { MARK, WORDS, describeChanges, renderChanges, stepWords } from '../lib/changes.mjs'

export const CHANGES_LOG = '.crmrails/changes.json'
/** The note of the snapshot create takes: the Changes page ends its list with it ("The app was created"). */
export const CREATED_NOTE = 'created'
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

/** The snapshot an argument names: its id, the only one starting with it, or first / last. */
function snapshotNamed(root, spec) {
  const ids = snapshotIds(root)
  if (spec === 'last') return ids.at(-1) ?? null
  if (spec === 'first') return ids[0] ?? null
  if (ids.includes(spec)) return spec
  const hits = ids.filter((id) => id.startsWith(spec))
  return hits.length === 1 ? hits[0] : null
}

/** crmrails changes */
export async function changes({ since = null, lang = null, json = false, trustRef = false } = {}) {
  const root = findRoot()
  const appLang = loadConfig(root).lang ?? 'en'
  const l = lang ?? appLang
  if (!LANGS.includes(l)) throw new Error(`--lang ${l}: one of ${LANGS.join(', ')}`)
  const ids = snapshotIds(root)
  if (!since) return history(root, { lang: l, json })
  const snap = snapshotNamed(root, since)
  if ((since === 'last' || since === 'first') && !snap) {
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
    before = gitModel(root, since, { trust: trustRef })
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
 * crmrails changes with no --since: every recorded change from the first snapshot on (the app as created), newest first,
 * the same list the Changes page shows. JSON: entries (one per change) and items (all of them, newest first).
 */
function history(root, { lang, json }) {
  const ids = snapshotIds(root)
  if (!ids.length) {
    if (json) console.log(JSON.stringify({ since: null, lang, items: [], entries: [] }))
    else console.log('No snapshot yet, so nothing to compare with: every generator takes one before it changes the app, and crmrails snapshot takes one now.')
    return 0
  }
  const { entries, current } = changeHistory(root, { lang })
  try {
    refreshChangesLog(root, { current })
  } catch {}
  const first = ids[0]
  const from = { kind: 'snapshot', id: first, at: snapshotTime(first).toISOString(), note: noteOf(root, first) }
  if (json) {
    const items = entries.flatMap((e) => e.items.map((i) => ({ ...i, snapshot: e.snapshot, at: e.at })))
    console.log(JSON.stringify({ model: MODEL_VERSION, since: from, lang, items, entries }, null, 2))
    return 0
  }
  const W = WORDS[lang] ?? WORDS.en
  const out = [W.history.replace('{when}', when(first, lang)), '']
  if (!entries.length) out.push(W.nothing)
  for (const e of entries) {
    out.push(when(e.snapshot, lang))
    for (const x of e.items) out.push(`  ${MARK[x.risk]} ${x.text}`)
    out.push('')
  }
  if (entries.length) out.push(W.legend)
  console.log(out.join('\n'))
  return 0
}

/**
 * The changes from the first snapshot on, newest first: each the difference between a snapshot and the next one (the
 * newest: and the app now), in lang; one that changed nobody's access, money or tables says what was added (stepWords);
 * the first snapshot of create adds "The app was created". Holds no data and no secrets.
 */
export function changeHistory(root, { lang = loadConfig(root).lang ?? 'en', current = null } = {}) {
  const ids = snapshotIds(root)
  if (!ids.length) return { entries: [], current }
  const r = modelsOf(root, { snapshots: ids, current: !current })
  const now = current ?? r.current
  const dict = dictionary(root, lang)
  const entries = []
  ids.forEach((id, i) => {
    const a = r.snapshots.get(id)
    const b = i + 1 < ids.length ? r.snapshots.get(ids[i + 1]) : now
    const note = noteOf(root, id)
    let items = a && b ? describeChanges(a, b, { lang, dict }).map(({ group, risk, code, text }) => ({ group, risk, code, text })) : []
    if (note === CREATED_NOTE) entries.push({ snapshot: id, at: snapshotTime(id).toISOString(), note, created: true, items: [stepWords(note, b ?? now, { lang, dict })] })
    else {
      // What a generator added that changes nobody's access (a saved list, a print form) is said even when the same step
      // also holds other changes (the newest one: everything changed by hand since).
      const step = stepWords(note, b ?? now, { lang, dict })
      if (step && (!items.length || step.code !== 'step-other')) items = [...items, step]
    }
    if (items.length) entries.push({ snapshot: id, at: snapshotTime(id).toISOString(), note, items })
  })
  return { entries: entries.reverse(), current: now }
}

/**
 * .crmrails/changes.json for the app's Changes page: changeHistory in the app's language, and latest (the snapshot Undo
 * puts back). Written by crmrails changes, after every generator, by snapshot and by undo, and by the page itself when the
 * app's files are newer. Holds no data and no secrets: the same words crmrails changes prints.
 */
export function refreshChangesLog(root, { current = null } = {}) {
  const ids = snapshotIds(root)
  const lang = loadConfig(root).lang ?? 'en'
  const file = join(root, CHANGES_LOG)
  if (!ids.length) {
    if (existsSync(file)) writeFileSync(file, JSON.stringify({ version: 1, lang, cli: CLI, entries: [] }, null, 2) + '\n')
    return
  }
  const { entries } = changeHistory(root, { lang, current })
  mkdirSync(join(root, '.crmrails'), { recursive: true })
  writeFileSync(file, JSON.stringify({ version: 1, lang, cli: CLI, updatedAt: new Date().toISOString(), latest: ids.at(-1), entries }, null, 2) + '\n')
}
