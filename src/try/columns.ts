// Run by `crmrails try` as: bun <crmrails>/src/try/columns.ts <app root>, with cwd = app root.
// Prints the columns of every table exported from app/db/schema.ts, so try can build request bodies
// that match the tables as they are now (fields added by hand included). Nothing here is copied into the app.
import { join } from 'node:path'

const root = process.argv[2] ?? process.cwd()
const schema = await import(join(root, 'app', 'db', 'schema.ts'))
const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
const core = await import(Bun.resolveSync('drizzle-orm/sqlite-core', root + '/'))
const pgCore = await import(Bun.resolveSync('drizzle-orm/pg-core', root + '/'))

const nameOf = new Map<unknown, string>()
for (const [name, value] of Object.entries(schema)) if (orm.is(value, core.SQLiteTable) || orm.is(value, pgCore.PgTable)) nameOf.set(value, name)

const tables: Record<string, { key: string; type: string; notNull: boolean; hasDefault: boolean; primary: boolean; values: string[]; ref: string | null }[]> = {}
for (const [table, name] of nameOf) {
  const cols = orm.getTableColumns(table) as Record<string, any>
  const keyOf = new Map(Object.entries(cols).map(([k, c]) => [c, k]))
  const refOf = new Map<string, string>()
  for (const fk of (orm.is(table, pgCore.PgTable) ? pgCore : core).getTableConfig(table).foreignKeys) {
    const ref = fk.reference()
    if (ref.columns.length === 1) refOf.set(keyOf.get(ref.columns[0])!, nameOf.get(ref.foreignTable) ?? orm.getTableName(ref.foreignTable))
  }
  tables[name] = Object.entries(cols).map(([key, c]) => ({
    key,
    type: c.dataType,
    notNull: !!c.notNull,
    hasDefault: !!(c.hasDefault || c.defaultFn),
    primary: !!c.primary,
    values: c.enumValues ?? [],
    ref: refOf.get(key) ?? null,
  }))
}
console.log('\n@@crmrails-columns@@' + JSON.stringify(tables))
