// Run by `crmrails db --to postgres` as: bun <crmrails>/src/move/import.ts <app root> <rows.json>, with cwd = app root and
// DATABASE_URL set, after the app became a Postgres app. Applies the migrations, then writes the rows of every table
// (parents before children) in one transaction, and moves each id sequence past the highest id. Refuses a database that
// has rows already, so a second run never doubles them.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [root, file] = process.argv.slice(2)
const { tables } = JSON.parse(readFileSync(file, 'utf8'), (_, v) => (v && typeof v === 'object' && typeof v.$date === 'string' ? new Date(v.$date) : v)) as { tables: Record<string, Record<string, unknown>[]> }
const client = await import(join(root, 'app', 'db', 'client.ts'))
const schema = await import(join(root, 'app', 'db', 'schema.ts'))
const orm = await import(Bun.resolveSync('drizzle-orm', root + '/'))
const core = await import(Bun.resolveSync('drizzle-orm/pg-core', root + '/'))
const { db } = client
const written: Record<string, number> = {}
try {
  await client.runMigrations()
  const all = Object.entries(schema).filter(([, t]) => orm.is(t, core.PgTable)) as [string, any][]
  // Parents first: a table goes after every table its foreign keys point at (a link to itself does not count).
  const order: [string, any][] = []
  const placed = new Set<any>()
  const parents = new Map(all.map(([, t]) => [t, core.getTableConfig(t).foreignKeys.map((fk: any) => fk.reference().foreignTable).filter((p: any) => p !== t)]))
  while (order.length < all.length) {
    const next = all.find(([, t]) => !placed.has(t) && parents.get(t)!.every((p: any) => placed.has(p) || !all.some(([, x]) => x === p)))
    const pick = next ?? all.find(([, t]) => !placed.has(t))!
    order.push(pick)
    placed.add(pick[1])
  }
  for (const [name, t] of order) {
    const [{ n }] = await db.select({ n: orm.count() }).from(t)
    if (n > 0 && tables[name]?.length) throw new Error(`the database has rows in ${orm.getTableName(t)} already; move into an empty database`)
  }
  await db.transaction(async (tx: any) => {
    for (const [name, t] of order) {
      const rows = tables[name] ?? []
      const cols = orm.getTableColumns(t) as Record<string, unknown>
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k in cols)))
        if (chunk.length) await tx.insert(t).values(chunk)
      }
      written[name] = rows.length
      const id = (cols as Record<string, any>).id
      if (id && id.columnType === 'PgSerial') {
        const table = orm.getTableName(t)
        await tx.execute(orm.sql.raw(`SELECT setval(pg_get_serial_sequence('"${table}"', 'id'), coalesce((SELECT max(id) FROM "${table}"), 1), (SELECT max(id) FROM "${table}") IS NOT NULL)`))
      }
    }
  })
} finally {
  await client.closeDb?.()
}
console.log(JSON.stringify(written))
