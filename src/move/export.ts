// Run by `crmrails db --to postgres` as: bun <crmrails>/src/move/export.ts <app root> <out.json>, with cwd = app root,
// while the app is still a SQLite app. Reads every table exported from app/db/schema.ts through drizzle, so a date is a
// Date, a boolean a boolean and JSON an object, and writes them to <out.json> (dates as { "$date": "…" }).
import { existsSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const [root, out] = process.argv.slice(2)
const file = process.env.DATABASE_PATH ?? 'data.db'
const tables: Record<string, unknown[]> = {}
if (existsSync(isAbsolute(file) ? file : join(root, file))) {
  const client = await import(join(root, 'app', 'db', 'client.ts'))
  // The rows as the current code expects them: migrations not applied yet would be applied by the app's next start too.
  await client.runMigrations()
  const schema = await import(join(root, 'app', 'db', 'schema.ts'))
  const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
  const core = await import(Bun.resolveSync('drizzle-orm/sqlite-core', root + '/'))
  for (const [name, t] of Object.entries(schema)) {
    if (!orm.is(t, core.SQLiteTable)) continue
    tables[name] = await client.db.select().from(t as never)
  }
  await client.closeDb?.()
}
writeFileSync(out, JSON.stringify({ tables }, (_, v) => v, 0).replace(/"(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)"/g, '{"$date":"$1"}'))
console.log(JSON.stringify(Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]))))
