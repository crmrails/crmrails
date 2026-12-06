// A fingerprint of an app's data, for crmrails undo: per table, each row's id and a short hash of its values, so the
// data of a snapshot and the data now can be compared without keeping either in memory twice. Run as:
//   bun <crmrails>/src/status/rows.ts '<json>'   with cwd = the app root
// where json is { sqlite: <file> } | { pglite: <folder> } | { url: <postgres://…> } | { dump: <pg_dump custom file> },
// optionally with cols: { <table>: [<column>…] } (hash only these columns, in this order: the snapshot's own, so a column
// the change added does not make every row look edited) and skip: a regular expression of tables to leave out.
// Prints { tables: { <table>: { cols, rows: { <id>: <hash> }, partial? } } }. Values never leave this process.
import { createHash } from 'node:crypto'

type Table = { cols: string[]; rows: Record<string, string>; partial?: true }
const spec = JSON.parse(process.argv[2] ?? '{}') as { sqlite?: string; pglite?: string; url?: string; dump?: string; cols?: Record<string, string[]>; skip?: string; psql?: string; pgRestore?: string }
const skip = spec.skip ? new RegExp(spec.skip) : null
const root = process.cwd()

const hash = (values: unknown[]) =>
  createHash('sha1')
    .update(JSON.stringify(values, (_, v) => (typeof v === 'bigint' ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v)))
    .digest('hex')
    .slice(0, 16)

/** Rows (as objects or arrays with their column names) into a fingerprint, over `want` columns when given. */
function fingerprint(table: string, cols: string[], rows: unknown[][]): Table {
  const want = spec.cols?.[table]
  const use = want ? want.filter((c) => cols.includes(c)) : cols
  const at = use.map((c) => cols.indexOf(c))
  const idAt = cols.indexOf('id')
  const out: Table = { cols: use, rows: {} }
  if (want && use.length < want.length) out.partial = true
  for (const r of rows) {
    const values = at.map((i) => r[i])
    const key = idAt >= 0 ? String(r[idAt]) : hash(r)
    out.rows[key] = hash(values)
  }
  return out
}

async function fromSqlite(file: string) {
  const { Database } = await import('bun:sqlite')
  const db = new Database(file, { readwrite: true, create: false })
  const tables: Record<string, Table> = {}
  for (const { name } of db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]) {
    if (skip?.test(name)) continue
    const cols = (db.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map((c) => c.name)
    tables[name] = fingerprint(name, cols, db.query(`SELECT * FROM "${name}"`).values() as unknown[][])
  }
  db.close()
  return tables
}

async function fromPglite(folder: string) {
  const { PGlite } = await import(Bun.resolveSync('@electric-sql/pglite', root + '/'))
  const db = new PGlite(folder)
  const tables: Record<string, Table> = {}
  const names = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).rows as { tablename: string }[]
  for (const { tablename: name } of names) {
    if (skip?.test(name)) continue
    const res = await db.query(`SELECT * FROM "${name}"`, [], { rowMode: 'array' })
    tables[name] = fingerprint(name, res.fields.map((f: { name: string }) => f.name), res.rows as unknown[][])
  }
  await db.close()
  return tables
}

const run = (cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`${cmd[0].split('/').pop()}: ${r.stderr.toString().trim().split('\n').pop()}`)
  return r.stdout.toString()
}
/** Lines of COPY text (tab-separated, \N for null): the same text for a live database and a pg_dump, so hashes agree. */
const copyRows = (text: string) => text.split('\n').filter((l) => l !== '' && l !== '\\.').map((l) => l.split('\t'))

function fromUrl(url: string) {
  const psql = spec.psql ?? 'psql'
  const tables: Record<string, Table> = {}
  const names = run([psql, url, '-At', '-c', "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1"]).split('\n').filter(Boolean)
  for (const name of names) {
    if (skip?.test(name)) continue
    const cols = run([psql, url, '-At', '-c', `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${name.replace(/'/g, "''")}' ORDER BY ordinal_position`]).split('\n').filter(Boolean)
    tables[name] = fingerprint(name, cols, copyRows(run([psql, url, '-q', '-c', `COPY "${name}" TO STDOUT`])))
  }
  return tables
}

function fromDump(file: string) {
  const text = run([spec.pgRestore ?? 'pg_restore', '--data-only', '--file', '-', file])
  const tables: Record<string, Table> = {}
  const re = /^COPY (?:public\.)?"?([^"\s(]+)"? \(([^)]*)\) FROM stdin;\n([\s\S]*?)^\\\.$/gm
  for (const m of text.matchAll(re)) {
    const name = m[1]
    if (skip?.test(name)) continue
    const cols = m[2].split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
    tables[name] = fingerprint(name, cols, copyRows(m[3]))
  }
  return tables
}

const tables = spec.sqlite ? await fromSqlite(spec.sqlite) : spec.pglite ? await fromPglite(spec.pglite) : spec.url ? fromUrl(spec.url) : spec.dump ? fromDump(spec.dump) : {}
console.log(JSON.stringify({ tables }))
