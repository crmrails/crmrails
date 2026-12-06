// What `crmrails status` and `crmrails changes` need from an app's code that only running it can tell: app/rights.ts
// (RIGHTS, ACCOUNT_RIGHTS, ADMIN_ONLY, OWNER_STAYS, GLOBAL_UNIQUE) and the tables of app/db/schema.ts (columns, types,
// links). Run as: bun <crmrails>/src/status/read.ts <dir>... with cwd = the app root (or, for a git commit the person
// trusted with --trust-ref, an empty temporary folder that links to the app's node_modules); each dir is the app itself, a
// snapshot in .crmrails/snapshots/<id> or a git commit unpacked under .crmrails/tmp (one in the history of HEAD) or in that
// temporary folder. Importing runs the two files with this user's file access: crmrails itself opens nothing else (no
// database, no app/api code, no .env), but the files can, so src/lib/model.mjs only runs code that is the app's own.
// Prints one JSON array, one entry per dir: { rights, tables } or { error }.
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = process.cwd()
const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))

async function read(dir: string) {
  let pg = false
  try {
    pg = JSON.parse(readFileSync(join(dir, 'crmrails.json'), 'utf8')).db === 'postgres'
  } catch {}
  const core = await import(Bun.resolveSync(pg ? 'drizzle-orm/pg-core' : 'drizzle-orm/sqlite-core', root + '/'))
  const out: Record<string, unknown> = {}
  const rightsFile = join(dir, 'app', 'rights.ts')
  if (existsSync(rightsFile)) {
    const m = await import(rightsFile)
    out.rights = { RIGHTS: m.RIGHTS ?? {}, ACCOUNT_RIGHTS: m.ACCOUNT_RIGHTS ?? {}, ADMIN_ONLY: m.ADMIN_ONLY ?? [], OWNER_STAYS: m.OWNER_STAYS ?? [], GLOBAL_UNIQUE: m.GLOBAL_UNIQUE ?? [] }
  }
  const schema = await import(join(dir, 'app', 'db', 'schema.ts'))
  const tables: Record<string, unknown> = {}
  const exportOf = new Map<unknown, string>()
  for (const [exp, t] of Object.entries(schema)) if (orm.is(t, orm.Table)) exportOf.set(t, exp)
  for (const [t, exp] of exportOf) {
    const cfg = core.getTableConfig(t)
    const links = new Map<string, string>()
    for (const fk of cfg.foreignKeys) {
      const ref = fk.reference()
      if (ref.columns.length === 1) links.set(ref.columns[0].name, exportOf.get(ref.foreignTable) ?? orm.getTableName(ref.foreignTable))
    }
    const columns: Record<string, unknown> = {}
    for (const [key, c] of Object.entries(orm.getTableColumns(t) as Record<string, any>)) {
      columns[key] = {
        sql: c.name,
        data: c.dataType,
        kind: c.columnType,
        ...(c.notNull ? { notNull: true } : {}),
        ...(c.hasDefault ? { hasDefault: true } : {}),
        ...(c.primary ? { primary: true } : {}),
        ...(Array.isArray(c.enumValues) && c.enumValues.length ? { values: c.enumValues } : {}),
        ...(links.has(c.name) ? { link: links.get(c.name) } : {}),
      }
    }
    tables[exp] = { sql: orm.getTableName(t), columns }
  }
  out.tables = tables
  return out
}

const result = []
for (const dir of process.argv.slice(2).map((d) => resolve(root, d))) {
  try {
    result.push(await read(dir))
  } catch (e) {
    result.push({ error: String((e as Error)?.message ?? e).split('\n')[0] })
  }
}
console.log(JSON.stringify(result))
