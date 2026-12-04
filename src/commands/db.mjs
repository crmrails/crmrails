import { existsSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import { findRoot } from '../lib/project.mjs'
import { hasBun, localBin, run } from '../lib/run.mjs'
import { dialectOf, toPostgres } from '../lib/dialect.mjs'

export const ALLOW_MARKER = '-- crmrails:allow-data-loss'

/**
 * Statements in a migration that destroy data.
 * Drizzle rebuilds SQLite tables as CREATE __new_x / INSERT / DROP x / RENAME __new_x TO x;
 * that DROP keeps the rows, so it is not flagged (dropped columns inside a rebuild are a known gap).
 */
export function dangerousStatements(sql) {
  const found = []
  const rebuilt = new Set([...sql.matchAll(/ALTER TABLE [`"]?__new_(\w+)[`"]? RENAME TO/gi)].map((m) => m[1]))
  for (const m of sql.matchAll(/DROP TABLE (?:IF EXISTS )?[`"]?(\w+)[`"]?/gi)) {
    if (!rebuilt.has(m[1])) found.push(`DROP TABLE ${m[1]}`)
  }
  for (const m of sql.matchAll(/ALTER TABLE [`"]?(\w+)[`"]? DROP COLUMN [`"]?(\w+)[`"]?/gi)) {
    found.push(`DROP COLUMN ${m[1]}.${m[2]}`)
  }
  for (const m of sql.matchAll(/^\s*(DELETE FROM|TRUNCATE)\s+[`"]?(\w+)/gim)) found.push(`${m[1].toUpperCase()} ${m[2]}`)
  return found
}

/**
 * ADD COLUMN ... NOT NULL without DEFAULT: SQLite accepts it on an empty table but refuses it when the
 * table has rows, so the migration passes on a fresh database and stops the server on real data.
 */
export function requiredColumnWithoutDefault(sql) {
  const found = []
  for (const m of sql.matchAll(/ALTER TABLE [`"]?(\w+)[`"]? ADD (?:COLUMN )?[`"]?(\w+)[`"]?([^;]*)/gi)) {
    const rest = m[3].replace(/--> statement-breakpoint[\s\S]*$/, '')
    if (/\bNOT NULL\b/i.test(rest) && !/\bDEFAULT\b/i.test(rest)) found.push(`${m[1]}.${m[2]}`)
  }
  return found
}

/** Migrations that lose data and were not explicitly approved. */
export function unapprovedDataLoss(root) {
  const dir = join(root, 'drizzle')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => {
      const sql = readFileSync(join(dir, f), 'utf8')
      return { file: `drizzle/${f}`, statements: sql.includes(ALLOW_MARKER) ? [] : dangerousStatements(sql) }
    })
    .filter((m) => m.statements.length)
}

/** Remove a just-generated migration completely: SQL file, snapshot and journal entry. */
export function discardMigration(root, file) {
  const dir = join(root, 'drizzle')
  const tag = file.replace(/\.sql$/, '')
  rmSync(join(dir, file), { force: true })
  rmSync(join(dir, 'meta', `${tag.slice(0, 4)}_snapshot.json`), { force: true })
  const journalPath = join(dir, 'meta', '_journal.json')
  if (existsSync(journalPath)) {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'))
    journal.entries = journal.entries.filter((e) => e.tag !== tag)
    writeFileSync(journalPath, JSON.stringify(journal, null, 2))
  }
}

/**
 * The generated migration adds org_id to users and invites with ALTER TABLE, which SQLite refuses on a table that has
 * rows (NOT NULL without a default) and for a REFERENCES column with a default. Rebuild those tables instead; users that
 * already exist go to one organization. Rows that point at users (sessions, one-time links, unused invites) go with the
 * old users table: everyone signs in again, and invites are sent again.
 */
const ORG_FK = "\tFOREIGN KEY (`org_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE no action"
const USER_FK = (col) => `\tFOREIGN KEY (\`${col}\`) REFERENCES \`users\`(\`id\`) ON UPDATE no action ON DELETE cascade`
const TENANT_REBUILDS = {
  users: {
    columns: ['id', 'email', 'name', 'password_hash', 'role', 'email_verified_at', 'totp_secret', 'totp_on', 'totp_last_step', 'recovery_codes', 'created_at'],
    create:
      "CREATE TABLE `__new_users` (\n\t`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,\n\t`email` text NOT NULL,\n\t`name` text NOT NULL,\n\t`password_hash` text NOT NULL,\n\t`role` text DEFAULT 'manager' NOT NULL,\n\t`org_id` integer NOT NULL,\n\t`email_verified_at` integer,\n\t`totp_secret` text,\n\t`totp_on` integer DEFAULT false NOT NULL,\n\t`totp_last_step` integer,\n\t`recovery_codes` text,\n\t`created_at` integer NOT NULL,\n" +
      ORG_FK +
      '\n);',
    indexes: ['CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);'],
  },
  invites: {
    columns: ['id', 'email', 'name', 'role', 'token_hash', 'expires_at', 'used_at', 'invited_by', 'created_at'],
    create:
      "CREATE TABLE `__new_invites` (\n\t`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,\n\t`org_id` integer NOT NULL,\n\t`email` text NOT NULL,\n\t`name` text NOT NULL,\n\t`role` text DEFAULT 'manager' NOT NULL,\n\t`token_hash` text NOT NULL,\n\t`expires_at` integer NOT NULL,\n\t`used_at` integer,\n\t`invited_by` integer NOT NULL,\n\t`created_at` integer NOT NULL,\n" +
      ORG_FK +
      ',\n' +
      USER_FK('invited_by') +
      '\n);',
    indexes: ['CREATE UNIQUE INDEX `invites_token_hash_unique` ON `invites` (`token_hash`);'],
  },
}

export function rebuildUsers(sql) {
  let out = sql
  const marks = []
  for (const [table, t] of Object.entries(TENANT_REBUILDS)) {
    const alter = new RegExp(`ALTER TABLE \`${table}\` ADD \`org_id\` integer NOT NULL REFERENCES organizations\\(id\\);`)
    if (!alter.test(out)) continue
    const steps = [
      t.create,
      `INSERT INTO \`__new_${table}\` (${[...t.columns, 'org_id'].map((c) => `\`${c}\``).join(', ')}) SELECT ${[...t.columns.map((c) => `\`${c}\``), '1'].join(', ')} FROM \`${table}\`;`,
      `DROP TABLE \`${table}\`;`,
      `ALTER TABLE \`__new_${table}\` RENAME TO \`${table}\`;`,
      ...t.indexes,
    ]
    marks.push(t.create)
    out = out.replace(alter, steps.join('--> statement-breakpoint\n'))
  }
  if (!marks.length) return out
  // The organization the rows go to, before the first rebuilt table (drizzle may order invites before users).
  const first = Math.min(...marks.map((m) => out.indexOf(m)))
  const org =
    "-- crmrails add tenants: users who exist already go to one organization, \"My organization\" (code main).\nINSERT INTO `organizations` (`id`, `name`, `slug`, `created_at`) SELECT 1, 'My organization', 'main', CAST(strftime('%s', 'now') AS integer) WHERE EXISTS (SELECT 1 FROM `users`);--> statement-breakpoint\n"
  return out.slice(0, first) + org + out.slice(first)
}

/**
 * The same for Postgres: org_id is added empty, existing users and invites go to one organization ("My organization",
 * made only when there are users), then the column becomes required.
 */
export function addOrgPostgres(sql) {
  let out = sql
  const marks = []
  for (const table of ['users', 'invites']) {
    const alter = new RegExp(`ALTER TABLE "${table}" ADD COLUMN "org_id" integer NOT NULL;`)
    if (!alter.test(out)) continue
    marks.push(table)
    out = out.replace(
      alter,
      [
        `ALTER TABLE "${table}" ADD COLUMN "org_id" integer;`,
        `UPDATE "${table}" SET "org_id" = (SELECT min("id") FROM "organizations");`,
        `ALTER TABLE "${table}" ALTER COLUMN "org_id" SET NOT NULL;`,
      ].join('--> statement-breakpoint\n'),
    )
  }
  if (!marks.length) return out
  const first = Math.min(...marks.map((t) => out.indexOf(`ALTER TABLE "${t}" ADD COLUMN "org_id" integer;`)))
  const org =
    "-- crmrails add tenants: users who exist already go to one organization, \"My organization\" (code main).\nINSERT INTO \"organizations\" (\"name\", \"slug\", \"created_at\") SELECT 'My organization', 'main', now() WHERE EXISTS (SELECT 1 FROM \"users\");--> statement-breakpoint\n"
  return out.slice(0, first) + org + out.slice(first)
}

export function generateMigration(root, { allowDataLoss = false } = {}) {
  // A Postgres app: table definitions a generator just wrote in SQLite's words become Postgres ones first.
  convertSchema(root)
  const sqlFiles = () => (existsSync(join(root, 'drizzle')) ? readdirSync(join(root, 'drizzle')).filter((f) => f.endsWith('.sql')) : [])
  const before = sqlFiles()
  const r = run(localBin(root, 'drizzle-kit'), ['generate'], { cwd: root })
  const output = (r.stdout + r.stderr).trim()
  if (r.status !== 0 || /\bError\b|ENOENT|errno/.test(output)) {
    return { ok: false, message: 'drizzle-kit generate failed: ' + output.split('\n').slice(-5).join(' ') }
  }
  const created = sqlFiles().filter((f) => !before.includes(f))
  if (!created.length) return { ok: true, message: 'no schema changes' }
  for (const f of created) {
    const path = join(root, 'drizzle', f)
    const sql = readFileSync(path, 'utf8')
    const fixed = dialectOf(root) === 'postgres' ? addOrgPostgres(sql) : rebuildUsers(sql)
    if (fixed !== sql) writeFileSync(path, fixed)
  }

  const required = created.flatMap((f) => requiredColumnWithoutDefault(readFileSync(join(root, 'drizzle', f), 'utf8')))
  if (required.length) {
    for (const f of created) discardMigration(root, f)
    return {
      ok: false,
      message:
        `NOT created: column ${required.join(', ')} is required but has no default, so existing rows would break the app on start. ` +
        "Add .default(...) (or $defaultFn won't help: SQLite needs a SQL default) or make it optional, then run bunx crmrails db again.",
    }
  }

  const lossy = created
    .map((f) => ({ f, statements: dangerousStatements(readFileSync(join(root, 'drizzle', f), 'utf8')) }))
    .filter((x) => x.statements.length)
  if (lossy.length && !allowDataLoss) {
    for (const f of created) discardMigration(root, f)
    return {
      ok: false,
      message:
        `NOT created: this schema change deletes data (${lossy.flatMap((x) => x.statements).join(', ')}). ` +
        'Ask the user in plain words, e.g. "this removes the field X and everything stored in it — ok?". ' +
        'If they agree: bunx crmrails db --allow-data-loss. If not: change app/db back.',
    }
  }
  for (const x of lossy) {
    const path = join(root, 'drizzle', x.f)
    writeFileSync(path, `${ALLOW_MARKER} (approved by the user)\n${readFileSync(path, 'utf8')}`)
  }
  return { ok: true, created, message: `created ${created.join(', ')}${lossy.length ? ' (deletes data — approved)' : ''}; applied automatically on next start` }
}

/** In a Postgres app, every app/db file through toPostgres (no change to files written for Postgres already). */
export function convertSchema(root) {
  if (dialectOf(root) !== 'postgres') return
  const dir = join(root, 'app', 'db')
  for (const f of existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.ts')) : []) {
    const text = readFileSync(join(dir, f), 'utf8')
    const pg = toPostgres(text)
    if (pg !== text) writeFileSync(join(dir, f), pg)
  }
}

/** Hashes of the migrations recorded in the app's database (data.db), or null when there is no database. */
function appliedHashes(root) {
  if (dialectOf(root) === 'postgres') return appliedHashesPostgres(root)
  const path = process.env.DATABASE_PATH && process.env.DATABASE_PATH !== ':memory:' ? process.env.DATABASE_PATH : 'data.db'
  const full = isAbsolute(path) ? path : join(root, path)
  if (!existsSync(full)) return null
  if (!hasBun()) throw new Error(`cannot read ${path} without bun; install bun or remove the migration by hand`)
  const script =
    "import { Database } from 'bun:sqlite'; const d = new Database(process.argv[1], { readonly: true });" +
    "let rows = []; try { rows = d.query('SELECT hash FROM __drizzle_migrations').all().map((r) => r.hash) } catch {}; console.log(JSON.stringify(rows))"
  const r = run('bun', ['-e', script, full], { cwd: root })
  if (r.status !== 0) throw new Error(`cannot read ${path}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
  return JSON.parse(r.stdout.trim().split('\n').pop() || '[]')
}

/** The DATABASE_URL the app uses here: the environment, else .env, else its default (a PGlite folder). */
export function databaseUrl(root) {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL
  const env = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : ''
  return env.match(/^DATABASE_URL=(.+)$/m)?.[1].trim() ?? 'pglite:./data.pglite'
}

/** appliedHashes of a Postgres app, read through its own app/db/client.ts (Bun reads .env). */
function appliedHashesPostgres(root) {
  const url = databaseUrl(root)
  if (url.startsWith('pglite:') && (url === 'pglite:memory' || !existsSync(join(root, url.slice('pglite:'.length))))) return null
  if (!hasBun()) throw new Error('cannot read the database without bun; install bun or remove the migration by hand')
  const script =
    "const { db, closeDb } = await import(process.cwd() + '/app/db/client.ts'); const { sql } = await import('drizzle-orm');" +
    'let rows = []; try { rows = (await db.execute(sql`SELECT hash FROM drizzle.__drizzle_migrations`)).rows.map((r) => r.hash) } catch {}; await closeDb(); console.log(JSON.stringify(rows))'
  const r = run('bun', ['-e', script], { cwd: root })
  if (r.status !== 0) throw new Error(`cannot read the database: ${(r.stderr || r.stdout).trim().split('\n').pop()}`)
  return JSON.parse(r.stdout.trim().split('\n').pop() || '[]')
}

/**
 * Throw away the newest migration and generate it again from app/db, but only while it is not applied
 * to data.db yet. An applied migration stays; the fix is a follow-up migration.
 */
export function redoMigration(root, { allowDataLoss = false } = {}) {
  const journalPath = join(root, 'drizzle', 'meta', '_journal.json')
  const entries = existsSync(journalPath) ? JSON.parse(readFileSync(journalPath, 'utf8')).entries ?? [] : []
  const last = entries[entries.length - 1]
  if (!last) return { ok: false, message: 'there is no migration to redo' }
  const file = `${last.tag}.sql`
  const path = join(root, 'drizzle', file)
  if (existsSync(path)) {
    const hash = createHash('sha256').update(readFileSync(path, 'utf8')).digest('hex')
    const applied = appliedHashes(root)
    if (applied?.includes(hash)) {
      return { ok: false, message: `drizzle/${file} is already applied to data.db; change app/db and run bunx crmrails db to write a follow-up migration` }
    }
  }
  discardMigration(root, file)
  const r = generateMigration(root, { allowDataLoss })
  return { ok: r.ok, created: r.created, message: `removed drizzle/${file}; ${r.message}` }
}

const SQL_LINES = 40

/** The SQL of new migrations, so the agent (and the user) see what will run against the data. */
export function migrationSql(root, files = []) {
  const out = []
  for (const f of files) {
    const lines = readFileSync(join(root, 'drizzle', f), 'utf8').replace(/\n?--> statement-breakpoint/g, '').trim().split('\n')
    out.push(`-- drizzle/${f}`, ...lines.slice(0, SQL_LINES))
    if (lines.length > SQL_LINES) out.push(`-- … ${lines.length - SQL_LINES} more lines, see drizzle/${f}`)
  }
  return out.join('\n')
}

export async function db({ allowDataLoss = false, redo = false } = {}) {
  const root = findRoot()
  const r = redo ? redoMigration(root, { allowDataLoss }) : generateMigration(root, { allowDataLoss })
  console.log(r.message)
  if (r.created?.length) console.log(migrationSql(root, r.created))
  return r.ok ? 0 : 1
}
