// crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--title <label>]
// Bookings of a resource (a master, a table, a room) made by `crmrails add entity ... --shared`: working hours per resource,
// free slots computed from the hours minus bookings, no double booking (one transaction, 409), times stored as UTC and
// shown in APP_TZ, a staff schedule page and a public booking page. Recorded in crmrails.json ("bookings") for crmrails try.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { ensureActivity, findTable, lit, localeKeys, singularOf, tr } from './entity.mjs'
import { addAllow } from './role.mjs'

const USAGE = `usage: crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--title <label>]
  --resource  what is booked: a --shared entity (masters, tables, rooms); its names are shown to visitors
  --service   what a visitor books: a --shared entity with a length in minutes (minutes:int:required); without it a visit is one slot
  --slot      minutes between start times (default 30); --hours / --days: the week of a resource with no hours of its own
              (--hours 20:00-02:00 runs past midnight; --days mon-fri, mon-sun, mon,wed,fri)
  example: crmrails add booking appointments --resource masters --service services --slot 30 --hours 10:00-20:00 --days mon-sat`

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())
const words = (s) => snake(s).replace(/_/g, ' ')

/** '9', '09:30' → minutes after midnight. */
function minutesOf(text, what) {
  const m = String(text).match(/^(\d{1,2})(?::(\d{2}))?$/)
  if (!m || Number(m[1]) > 24 || Number(m[2] ?? 0) > 59) throw new Error(`${what}: "${text}" is not a time like 09:00`)
  return Number(m[1]) * 60 + Number(m[2] ?? 0)
}

/** '09:00-18:00' → { opens: 540, closes: 1080 }; a closing time not after the opening time is the next day ('20:00-02:00'). */
export function parseHours(text) {
  const [a, b, extra] = String(text ?? '').split('-')
  if (!a || !b || extra !== undefined) throw new Error(`--hours "${text}": write opening-closing, e.g. --hours 09:00-18:00 (or 20:00-02:00 past midnight)`)
  const opens = minutesOf(a, '--hours')
  let closes = minutesOf(b, '--hours')
  if (opens >= 1440) throw new Error(`--hours "${text}": opening time must be before 24:00`)
  if (closes === opens) throw new Error(`--hours "${text}": opening and closing are the same`)
  if (closes < opens) closes += 1440
  return { opens, closes }
}

/** 'mon-fri' → [1..5]; 'mon,wed' → [1, 3]; 'daily' → [1..7]. 1 = Monday. */
export function parseDays(text) {
  if (text === 'daily') return [1, 2, 3, 4, 5, 6, 7]
  const out = new Set()
  for (const part of String(text ?? '').toLowerCase().split(',').filter(Boolean)) {
    const [a, b] = part.split('-')
    const from = DAYS.indexOf(a)
    const to = b === undefined ? from : DAYS.indexOf(b)
    if (from < 0 || to < 0 || to < from) throw new Error(`--days "${text}": write days like mon-fri, mon-sun or mon,wed,fri`)
    for (let d = from; d <= to; d++) out.add(d + 1)
  }
  if (!out.size) throw new Error(`--days "${text}": write days like mon-fri`)
  return [...out].sort()
}

function parseArgs(argv) {
  const out = { plural: null, resource: null, service: null, slot: '30', hours: '09:00-18:00', days: 'mon-fri', path: null, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z]+)/)?.[1]
    if (!opt) {
      if (out.plural) throw new Error(`unexpected "${a}"\n${USAGE}`)
      out.plural = a
      continue
    }
    if (!['resource', 'service', 'slot', 'hours', 'days', 'path', 'title'].includes(opt)) throw new Error(`unknown option ${a}\n${USAGE}`)
    out[opt] = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
    if (out[opt] === undefined) throw new Error(`${a} needs a value\n${USAGE}`)
  }
  if (!out.plural || !out.resource) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*s$/.test(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. appointments, reservations`)
  const slot = Number(out.slot)
  if (!Number.isInteger(slot) || slot < 5 || slot > 720) throw new Error(`--slot ${out.slot}: minutes between 5 and 720`)
  return { ...out, slot, week: parseDays(out.days), span: parseHours(out.hours) }
}

/** Tables visitors may read: `// crmrails:public-read: a, b` in app/db/*.ts (the route probe reads the same marker). */
export function publicReadTables(root) {
  const dir = join(root, 'app', 'db')
  const out = new Set()
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    for (const m of readFileSync(join(dir, f), 'utf8').matchAll(/\/\/\s*crmrails:public-read:\s*([^\n]+)/g)) for (const t of m[1].split(/[,\s]+/)) if (t) out.add(t)
  }
  return out
}

/** A --shared entity that a booking points at: its table file, singular, label column. */
function sharedEntity(root, config, table, flag) {
  const ent = config.entities?.[table]
  if (!ent) throw new Error(`${flag} ${table}: not an entity made by crmrails add entity (have: ${Object.keys(config.entities ?? {}).join(', ') || 'none'}); e.g. crmrails add entity ${table} name:text:required --shared`)
  if (!ent.shared) throw new Error(`${flag} ${table}: its rows belong to one manager each; what visitors book must be --shared (everyone on the team works with it). Make a --shared entity`)
  if (!ent.label) throw new Error(`${flag} ${table}: it has no text field to show visitors; add one (name:text:required)`)
  const found = findTable(root, table)
  if (!found) throw new Error(`${flag} ${table}: no table "export const ${table} = sqliteTable(" in app/db`)
  return { table, singular: ent.singular, label: ent.label, file: found.file, key: `${ent.singular}Id`, title: pascal(words(ent.singular)), fields: ent.fields }
}

export async function addBooking(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  // Bookings, working hours and the public booking page have no organization yet (no orgId, no slug in the public path).
  if (config.tenants) throw new Error('add booking does not support apps with organizations (crmrails create --tenants) yet: its tables have no orgId and the public page names no organization. Write bookings by hand (crmrails help booking, crmrails help tenants)')
  const R = sharedEntity(root, config, opts.resource, '--resource')
  const S = opts.service ? sharedEntity(root, config, opts.service, '--service') : null
  if (S) {
    const len = S.fields.find((f) => f.type === 'int' && /min|duration|length/i.test(f.name))
    if (!len) throw new Error(`--service ${S.table}: it needs its length in minutes, an int field like minutes:int:required (add the column to app/db/${S.file}.ts and app/api/${S.table}.ts, or make the entity again)`)
    if (!len.required) throw new Error(`--service ${S.table}: ${len.name} must be required (:required) so every service has a length`)
    S.minutes = len.key
  }
  if (S && S.key === R.key) throw new Error('--resource and --service are the same table')
  const B = opts.plural
  const b = singularOf(B)
  if (b === B) throw new Error(`cannot make a singular of "${B}"`)
  const path = opts.path ?? 'book'
  if (!/^[a-z][a-z0-9-]*$/.test(path)) throw new Error(`--path "${path}": lowercase letters, digits and -, e.g. book`)
  const title = opts.title ?? 'Book a visit'
  const N = makeNames({ B, b, R, S, path, slot: opts.slot })
  const make = {
    [`app/db/${B}.ts`]: () => dbFile(N),
    [`app/api/_${B}.ts`]: () => helperFile(N, opts),
    [`app/api/${B}.ts`]: () => staffApi(N),
    [`app/api/book-${path}.ts`]: () => publicApi(N),
    [`app/ui/pages/${N.BP}.tsx`]: () => schedulePage(N),
    [`app/ui/pages/${N.Comp}.tsx`]: () => publicPage(N, title),
    [`app/test/${B}.test.ts`]: () => testFile(N),
  }
  const taken = Object.keys(make).filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist; pick another name${taken.some((f) => f.includes(`book-${path}`) || f.includes(N.Comp)) ? ' or --path' : ''}`)
  for (const t of [B, N.H]) if (findTable(root, t)) throw new Error(`a table named ${t} already exists in app/db; pick another name`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (indexText.includes(`'/${B}'`) || indexText.includes(`'/book/${path}'`)) throw new Error(`/api/${B} or /api/book/${path} is already mounted in app/api/index.ts; pick another name or --path`)

  const snap = snapshot ? takeSnapshot(root, `before add booking ${B}`) : null
  N.logFrom = ensureActivity(root).from
  const files = Object.fromEntries(Object.entries(make).map(([rel, fn]) => [rel, fn()]))
  const zone = join(root, 'app', 'api', '_zone.ts')
  if (!existsSync(zone)) writeFileSync(zone, ZONE)
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text)
  // With staff roles (crmrails add role) the staff routes answer 403 to a role that app/db/roles.ts does not give this table.
  if (existsSync(join(root, 'app', 'api', '_roles.ts'))) addAllow(root, { file: `app/api/${B}.ts`, table: B })
  for (const ins of [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${B}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.routes} } from './${B}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.publicRouter} } from './book-${path}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${B}', ${N.routes})` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/book/${path}', ${N.publicRouter})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.BP} } from './pages/${N.BP}'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Comp} } from './pages/${N.Comp}'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${B}', title: ${tr(pascal(words(B)))}, component: ${N.BP} },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}', title: ${tr(title)}, component: ${N.Comp}, public: true },` },
  ]) {
    insertAtMarker(root, ins)
  }
  // Visitors see the names of resources and services: the tables are declared public-read for the route probe.
  const marked = []
  const open = publicReadTables(root)
  for (const T of [R, S].filter(Boolean)) {
    if (open.has(T.table) || open.has(snake(T.table))) continue
    const file = join(root, 'app', 'db', `${T.file}.ts`)
    writeFileSync(file, `// crmrails:public-read: ${T.table} — visitors of /#/${path} see their ${T.label} (crmrails add booking)\n` + readFileSync(file, 'utf8'))
    marked.push(`app/db/${T.file}.ts`)
  }
  const envExample = join(root, '.env.example')
  if (existsSync(envExample) && !readFileSync(envExample, 'utf8').includes('APP_TZ')) {
    writeFileSync(envExample, readFileSync(envExample, 'utf8').trimEnd() + `\n\n# Time zone of the business (bookings: opening hours, the dates visitors pick); UTC when unset\n# APP_TZ=Europe/Moscow\n`)
  }
  if (config.lang === 'ru') addRussian(root, N, title)

  const fresh = loadConfig(root)
  fresh.bookings = { ...fresh.bookings, [B]: { resource: R.table, ...(S ? { service: S.table } : {}), path, slot: opts.slot } }
  saveConfig(root, fresh)

  const days = opts.week.map((d) => DAYS[d - 1]).join(',')
  const hhmm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  const out = [`added booking ${B}: ${R.table}${S ? ` × ${S.table}` : ''}, a start every ${opts.slot} min, default week ${days} ${hhmm(opts.span.opens)}-${hhmm(opts.span.closes)}${opts.span.closes > 1440 ? ' (next day)' : ''}`]
  out.push(`  staff  GET /api/${B}?date= (day grid of every ${R.singular}) · GET /api/${B}/slots · POST /api/${B} · GET PATCH DELETE /api/${B}/:id · GET PUT(admin) /api/${B}/hours/:${R.key}`)
  out.push(`  public GET /api/book/${path}/options · GET /api/book/${path}/slots?date=&${R.key}=${S ? `&${S.key}=` : ''} (free times only) · POST /api/book/${path} (5 per 10 min per IP, honeypot "website")`)
  out.push(`  json   ${R.key}*${S ? `, ${S.key}*` : ''}, startsAt* ISO, ${'name* phone* note'} (public) / clientName* clientPhone* note status (staff); taken time → 409`)
  out.push(`  pages  /#/${B} (schedule, hours for admins), /#/${path} (public, no sign-in)`)
  out.push(`  files  ${Object.keys(files).join(' ')} app/api/_zone.ts`)
  out.push(`  rules  app/api/_${B}.ts: SLOT_MINUTES, DEFAULT_HOURS, DAYS_AHEAD, freeSlots, save${pascal(b)}; APP_TZ in .env (UTC when unset)`)
  if (marked.length) out.push(`visitors now see the ${[R, S].filter(Boolean).map((T) => `${T.table}.${T.label}`).join(' and ')}: marked // crmrails:public-read in ${marked.join(', ')}; tell the user`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (migrate) {
    if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
    else out.push('next: bunx crmrails db')
  }
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

function makeNames({ B, b, R, S, path, slot }) {
  return {
    B,
    b,
    BP: pascal(B),
    bP: pascal(b),
    sql: snake(B),
    H: `${b}Hours`,
    hSql: `${snake(b)}_hours`,
    STATUS: `${snake(b).toUpperCase()}_STATUS`,
    routes: `${b}Routes`,
    publicRouter: `${camel(path)}Booking`,
    Comp: pascal(camel(path)),
    path,
    client: `client.api.book[${lit(path)}]`,
    helper: `_${B}`,
    free: 'freeSlots',
    save: `save${pascal(b)}`,
    slot,
    R,
    S,
  }
}

// ---------------------------------------------------------------------------- app/api/_zone.ts (once per app)

export const ZONE = `// The business's time zone: APP_TZ in .env (an IANA name such as Europe/Moscow; UTC when unset).
// Moments are stored as UTC instants; opening hours and the dates people pick are local to APP_TZ.
//   zonedTime('2026-06-01', 9 * 60)  → the instant of 09:00 on 1 June in APP_TZ (minutes past 1440 are the next day)
//   localDate(at) → '2026-06-01', localTime(at) → '09:00', weekday('2026-06-01') → 1 (Monday) … 7 (Sunday)
// APP_TZ is read on every call, so a test can set process.env.APP_TZ. Written by \`crmrails add booking\` (or add reminder / add job).
const formats = new Map<string, Intl.DateTimeFormat>()

/** APP_TZ, checked: an unknown name is an error, never a silent UTC. */
export function appTz(): string {
  const tz = process.env.APP_TZ || 'UTC'
  if (!formats.has(tz)) {
    try {
      formats.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }))
    } catch {
      throw new Error(\`APP_TZ=\${tz} is not a time zone name (use one like Europe/Moscow)\`)
    }
  }
  return tz
}

/** Wall-clock parts of an instant in APP_TZ. */
function wall(at: Date) {
  const parts = Object.fromEntries(formats.get(appTz())!.formatToParts(at).map((p) => [p.type, Number(p.value)]))
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, min: parts.minute, s: parts.second }
}

/** Minutes APP_TZ is ahead of UTC at this instant (180 in Moscow, -240 in New York in summer). */
function offsetAt(ms: number): number {
  const w = wall(new Date(ms))
  return (Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s) - Math.floor(ms / 1000) * 1000) / 60_000
}

const pad = (n: number) => String(n).padStart(2, '0')

/** The instant of \`minutes\` after local midnight of \`date\` ('YYYY-MM-DD') in APP_TZ. */
export function zonedTime(date: string, minutes: number): Date {
  const [y, m, d] = date.split('-').map(Number)
  const local = Date.UTC(y, m - 1, d, 0, minutes)
  const guess = local - offsetAt(local) * 60_000
  // Across a daylight-saving switch the offset at the answer can differ from the one at the guess.
  return new Date(local - offsetAt(guess) * 60_000)
}

export function localDate(at: Date): string {
  const w = wall(at)
  return \`\${w.y}-\${pad(w.m)}-\${pad(w.d)}\`
}

export function localTime(at: Date): string {
  const w = wall(at)
  return \`\${pad(w.h)}:\${pad(w.min)}\`
}

/** 1 = Monday … 7 = Sunday. */
export function weekday(date: string): number {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7
}

export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
`

// ---------------------------------------------------------------------------- app/db/<plural>.ts

function dbFile(N) {
  const { R, S } = N
  const imports = [[R.file, R.table], ...(S ? [[S.file, S.table]] : [])]
  const byFile = new Map()
  for (const [f, t] of imports) byFile.set(f, [...(byFile.get(f) ?? []), t])
  return `// ${pascal(words(N.B))} of ${words(R.table)}: generated by \`crmrails add booking\`. Edit freely, then run bunx crmrails db.
// Shared: everyone signed in sees and changes every booking (a front desk); the activity log records who.
// startsAt / endsAt are UTC instants; opening hours are minutes after local midnight in APP_TZ (app/api/_zone.ts).
// Booking rules (free slots, no double booking): app/api/${N.helper}.ts.
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { users } from './auth'
${[...byFile].map(([f, ts]) => `import { ${ts.join(', ')} } from './${f}'`).join('\n')}

/** A cancelled booking frees its time; every other status keeps it taken. */
export const ${N.STATUS} = ['booked', 'cancelled'] as const

export const ${N.B} = sqliteTable(
  '${N.sql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ${R.key}: integer('${snake(R.key)}')
      .notNull()
      .references(() => ${R.table}.id, { onDelete: 'restrict' }),
${
  S
    ? `    ${S.key}: integer('${snake(S.key)}')
      .notNull()
      .references(() => ${S.table}.id, { onDelete: 'restrict' }),
`
    : ''
}    startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
    endsAt: integer('ends_at', { mode: 'timestamp' }).notNull(),
    clientName: text('client_name').notNull(),
    clientPhone: text('client_phone').notNull(),
    note: text('note'),
    status: text('status', { enum: ${N.STATUS} }).notNull().default('booked'),
    // Who on the team added it; null = a visitor booked it on the public page.
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('${N.sql}_${snake(R.key).replace(/_id$/, '')}_starts').on(t.${R.key}, t.startsAt), index('${N.sql}_starts').on(t.startsAt)],
)

/**
 * Working hours of one ${words(R.singular)}: one row per stretch of work (two rows on a day = a break between them).
 * weekday: 1 = Monday … 7 = Sunday. opens / closes: minutes after local midnight; closes past 1440 runs into the next day.
 * A ${words(R.singular)} without rows works DEFAULT_HOURS (app/api/${N.helper}.ts).
 */
export const ${N.H} = sqliteTable(
  '${N.hSql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ${R.key}: integer('${snake(R.key)}')
      .notNull()
      .references(() => ${R.table}.id, { onDelete: 'cascade' }),
    weekday: integer('weekday').notNull(),
    opens: integer('opens').notNull(),
    closes: integer('closes').notNull(),
  },
  (t) => [index('${N.hSql}_${snake(R.key).replace(/_id$/, '')}').on(t.${R.key})],
)
`
}

// ---------------------------------------------------------------------------- app/api/_<plural>.ts

function helperFile(N, opts) {
  const { R, S, B, H } = N
  const len = S ? `minutesOf(values.${S.key})` : 'SLOT_MINUTES'
  const week = opts.week.join(', ')
  return `// Booking rules of ${words(B)}, generated by \`crmrails add booking\`: working hours, free slots, no double booking.
// Used by app/api/${B}.ts (staff) and app/api/book-${N.path}.ts (the public page); tests in app/test/${B}.test.ts.
// Instants are UTC; hours and dates are local to APP_TZ (app/api/_zone.ts).
import { and, asc, eq, gt, lt, ne } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { ${[B, H, R.table, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { notFound } from './_owned'
import { addDays, localDate, localTime, weekday, zonedTime } from './_zone'

/** Minutes between start times; every stretch of work starts its grid at its opening time. */
export const SLOT_MINUTES = ${opts.slot}
/** The week of a ${words(R.singular)} with no hours of its own (see ${N.H} in app/db/${B}.ts). */
export const DEFAULT_HOURS: Shift[] = [${week}].map((weekday) => ({ weekday, opens: ${opts.span.opens}, closes: ${opts.span.closes} }))
/** Visitors book from today up to this many days ahead. */
export const DAYS_AHEAD = 60

export type Shift = { weekday: number; opens: number; closes: number }
export type Slot = { startsAt: string; time: string }
const MINUTE = 60_000

/** 404 unless ${words(R.singular)} \`id\` exists. */
export function assert${pascal(R.singular)}(id: number) {
  if (!db.select({ id: ${R.table}.id }).from(${R.table}).where(eq(${R.table}.id, id)).get()) notFound('${words(R.singular)}')
}
${
  S
    ? `
/** Minutes service \`id\` takes; 404 when there is none. */
export function minutesOf(id: number): number {
  const row = db.select({ minutes: ${S.table}.${S.minutes} }).from(${S.table}).where(eq(${S.table}.id, id)).get()
  if (!row) notFound('${words(S.singular)}')
  return Math.max(row.minutes, 1)
}
`
    : ''
}
/** The week of ${words(R.singular)} \`id\`: its rows in ${N.H}, or DEFAULT_HOURS when it has none. */
export function hoursOf(id: number): Shift[] {
  const own = db
    .select({ weekday: ${H}.weekday, opens: ${H}.opens, closes: ${H}.closes })
    .from(${H})
    .where(eq(${H}.${R.key}, id))
    .orderBy(asc(${H}.weekday), asc(${H}.opens))
    .all()
  return own.length ? own : DEFAULT_HOURS
}

/** Stretches of work of ${words(R.singular)} \`id\` that touch local day \`date\`, the one that began the evening before included. */
export function shiftsOn(id: number, date: string): { from: Date; to: Date }[] {
  const dayStart = zonedTime(date, 0).getTime()
  const dayEnd = zonedTime(addDays(date, 1), 0).getTime()
  const week = hoursOf(id)
  const out: { from: Date; to: Date }[] = []
  for (const day of [addDays(date, -1), date]) {
    for (const s of week.filter((s) => s.weekday === weekday(day))) {
      const from = zonedTime(day, s.opens)
      const to = zonedTime(day, s.closes)
      if (to.getTime() > dayStart && from.getTime() < dayEnd) out.push({ from, to })
    }
  }
  return out
}

/** Bookings of ${words(R.singular)} \`id\` that are not cancelled and overlap [from, to). */
function taken(id: number, from: Date, to: Date, exceptId?: number) {
  return db
    .select({ startsAt: ${B}.startsAt, endsAt: ${B}.endsAt })
    .from(${B})
    .where(
      and(
        eq(${B}.${R.key}, id),
        ne(${B}.status, 'cancelled'),
        lt(${B}.startsAt, to),
        gt(${B}.endsAt, from),
        exceptId === undefined ? undefined : ne(${B}.id, exceptId),
      ),
    )
    .all()
}

/**
 * Free start times of ${words(R.singular)} \`id\` on local day \`date\` for a visit of \`minutes\`: on the grid, inside working
 * hours, not overlapping a booking, not in the past. Times only — nothing about who booked the others.
 */
export function ${N.free}(id: number, date: string, minutes: number, now = new Date()): Slot[] {
  const dayStart = zonedTime(date, 0).getTime()
  const dayEnd = zonedTime(addDays(date, 1), 0).getTime()
  const found = new Map<number, Slot>()
  for (const shift of shiftsOn(id, date)) {
    const busy = taken(id, shift.from, shift.to)
    for (let t = shift.from.getTime(); t + minutes * MINUTE <= shift.to.getTime(); t += SLOT_MINUTES * MINUTE) {
      if (t < dayStart || t >= dayEnd || t < now.getTime()) continue
      const end = t + minutes * MINUTE
      if (busy.some((b) => b.startsAt.getTime() < end && b.endsAt.getTime() > t)) continue
      found.set(t, { startsAt: new Date(t).toISOString(), time: localTime(new Date(t)) })
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, slot]) => slot)
}

type Values = Omit<typeof ${B}.$inferInsert, 'endsAt'>

/**
 * Adds a booking (or, with \`id\`, moves that one) in one IMMEDIATE transaction: the overlap check and the write cannot be
 * split by another request or process, so two visitors racing for one slot get 200 and 409. onlyFreeSlots (visitors):
 * the time must be one of ${N.free}(); staff may book any time that does not overlap.
 */
export function ${N.save}(values: Values, { onlyFreeSlots = false, id }: { onlyFreeSlots?: boolean; id?: number } = {}) {
  return db.transaction(
    (tx) => {
      assert${pascal(R.singular)}(values.${R.key})
      const minutes = ${len}
      const endsAt = new Date(values.startsAt.getTime() + minutes * MINUTE)
      if (onlyFreeSlots) {
        const date = localDate(values.startsAt)
        const today = localDate(new Date())
        const open = date >= today && date <= addDays(today, DAYS_AHEAD) && ${N.free}(values.${R.key}, date, minutes).some((s) => s.startsAt === values.startsAt.toISOString())
        if (!open) throw new HTTPException(409, { message: 'this time is not free' })
      }
      if (values.status !== 'cancelled' && taken(values.${R.key}, values.startsAt, endsAt, id).length) throw new HTTPException(409, { message: 'this time is already taken' })
      if (id === undefined) return tx.insert(${B}).values({ ...values, endsAt }).returning().get()
      return tx.update(${B}).set({ ...values, endsAt }).where(eq(${B}.id, id)).returning().get()
    },
    { behavior: 'immediate' },
  )
}

/** One local day for the staff schedule: every ${words(R.singular)}, the day's bookings, and grid rows with, per ${words(R.singular)}, a booking id, 'free' or null (not working). */
export function dayOf(date: string) {
  const from = zonedTime(date, 0)
  const to = zonedTime(addDays(date, 1), 0)
  const people = db.select({ id: ${R.table}.id, name: ${R.table}.${R.label} }).from(${R.table}).orderBy(asc(${R.table}.id)).all()
  const rows = db
    .select()
    .from(${B})
    .where(and(lt(${B}.startsAt, to), gt(${B}.endsAt, from)))
    .orderBy(asc(${B}.startsAt))
    .all()
  const shifts = new Map(people.map((p) => [p.id, shiftsOn(p.id, date)]))
  const times = new Set<number>()
  for (const list of shifts.values()) {
    for (const s of list) for (let t = s.from.getTime(); t < s.to.getTime(); t += SLOT_MINUTES * MINUTE) if (t >= from.getTime() && t < to.getTime()) times.add(t)
  }
  for (const r of rows) if (r.startsAt >= from && r.status !== 'cancelled') times.add(r.startsAt.getTime())
  const grid = [...times]
    .sort((a, b) => a - b)
    .map((t) => ({
      id: new Date(t).toISOString(),
      time: localTime(new Date(t)),
      cells: people.map((p): number | 'free' | null => {
        const booked = rows.find((r) => r.${R.key} === p.id && r.status !== 'cancelled' && r.startsAt.getTime() <= t && r.endsAt.getTime() > t)
        if (booked) return booked.id
        return shifts.get(p.id)!.some((s) => s.from.getTime() <= t && s.to.getTime() > t) ? 'free' : null
      }),
    }))
  return { date, ${R.table}: people, rows: grid, ${B}: rows.map((r) => ({ ...r, time: localTime(r.startsAt), endTime: localTime(r.endsAt) })) }
}
`
}

// ---------------------------------------------------------------------------- app/api/<plural>.ts (staff)

function staffApi(N) {
  const { R, S, B, H } = N
  const rS = words(R.singular)
  return `// ${pascal(words(B))}: the staff side, generated by \`crmrails add booking\`. Rules live in app/api/${N.helper}.ts.
// Everyone signed in reads and changes bookings (a front desk); working hours are changed by admins.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${[B, H, N.STATUS, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { requireRole, requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { notFound } from './_owned'
import { logActivity } from '${N.logFrom}'
import { appTz, localDate, localTime } from './_zone'
import { ${['DAYS_AHEAD', 'DEFAULT_HOURS', 'SLOT_MINUTES', `assert${pascal(R.singular)}`, 'dayOf', N.free, ...(S ? ['minutesOf'] : []), N.save].join(', ')} } from './${N.helper}'

const date = z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/, 'a date like 2026-05-01')
const clock = z.string().regex(/^([01]\\d|2[0-3]):[0-5]\\d$/, 'a time like 09:30')
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))
const hhmm = (m: number) => \`\${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:\${String(m % 60).padStart(2, '0')}\`

const input = z.object({
  ${R.key}: z.number().int(),
${S ? `  ${S.key}: z.number().int(),\n` : ''}  startsAt: z.coerce.date(),
  clientName: z.string().trim().min(1).max(200),
  clientPhone: z.string().trim().min(3).max(50),
  note: z.string().trim().max(2000).nullable().optional(),
})
const summary = (r: { clientName: string; startsAt: Date }) => \`\${r.clientName}, \${localDate(r.startsAt)} \${localTime(r.startsAt)}\`

export const ${N.routes} = new Hono<Env>()
  .use('*', requireUser)
  // ?date=2026-05-01 (local to APP_TZ; today when left out): the grid of every ${rS}, the day's bookings${S ? ', the services' : ''}
  .get('/', query(z.object({ date: date.optional() })), (c) => {
    const day = dayOf(c.req.valid('query').date ?? localDate(new Date()))
    return c.json({ ...day, tz: appTz(), slotMinutes: SLOT_MINUTES, daysAhead: DAYS_AHEAD${S ? `, ${S.table}: db.select({ id: ${S.table}.id, name: ${S.table}.${S.label}, minutes: ${S.table}.${S.minutes} }).from(${S.table}).orderBy(asc(${S.table}.id)).all()` : ''} })
  })
  .get('/slots', query(z.object({ date, ${R.key}: z.coerce.number().int()${S ? `, ${S.key}: z.coerce.number().int()` : ''} })), (c) => {
    const q = c.req.valid('query')
    assert${pascal(R.singular)}(q.${R.key})
    return c.json(${N.free}(q.${R.key}, q.date, ${S ? `minutesOf(q.${S.key})` : 'SLOT_MINUTES'}))
  })
  // The week of one ${rS} as 'HH:MM' (own: false = DEFAULT_HOURS); closes before opens = past midnight
  .get('/hours/:${R.key}', (c) => {
    const id = Number(c.req.param('${R.key}'))
    assert${pascal(R.singular)}(id)
    const own = db.select().from(${H}).where(eq(${H}.${R.key}, id)).orderBy(asc(${H}.weekday), asc(${H}.opens)).all()
    return c.json({ own: own.length > 0, hours: (own.length ? own : DEFAULT_HOURS).map((h) => ({ weekday: h.weekday, opens: hhmm(h.opens), closes: hhmm(h.closes) })) })
  })
  // Replaces the whole week of a ${rS}; [] goes back to DEFAULT_HOURS. Existing bookings stay as they are.
  .put('/hours/:${R.key}', requireRole('admin'), body(z.object({ hours: z.array(z.object({ weekday: z.number().int().min(1).max(7), opens: clock, closes: clock })).max(50) })), (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('${R.key}'))
    assert${pascal(R.singular)}(id)
    const rows = c.req.valid('json').hours.map((h) => {
      const opens = minutes(h.opens)
      const closes = minutes(h.closes) <= opens ? minutes(h.closes) + 1440 : minutes(h.closes)
      return { ${R.key}: id, weekday: h.weekday, opens, closes }
    })
    db.transaction((tx) => {
      tx.delete(${H}).where(eq(${H}.${R.key}, id)).run()
      if (rows.length) tx.insert(${H}).values(rows).run()
    })
    logActivity(user, '${R.singular}', id, 'updated', rows.length ? \`working hours: \${rows.length}\` : 'working hours: default')
    return c.json({ ok: true })
  })
  .get('/:id', (c) => {
    const row = db.select().from(${B}).where(eq(${B}.id, Number(c.req.param('id')))).get()
    if (!row) notFound('${words(N.b)}')
    return c.json(row)
  })
  .post('/', body(input), (c) => {
    const user = c.get('user')
    const row = ${N.save}({ ...c.req.valid('json'), createdBy: user.id })
    logActivity(user, '${N.b}', row.id, 'created', summary(row))
    return c.json(row)
  })
  // Move (${R.key}${S ? `, ${S.key}` : ''}, startsAt), edit the client, or cancel ({ status: 'cancelled' }); a move onto taken time answers 409
  .patch('/:id', body(input.partial().extend({ status: z.enum(${N.STATUS}).optional() })), (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const before = db.select().from(${B}).where(eq(${B}.id, id)).get()
    if (!before) notFound('${words(N.b)}')
    const data = c.req.valid('json')
    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })
    // Only a new time, ${rS}${S ? `, ${words(S.singular)}` : ''} or a return to 'booked' is checked against the other bookings.
    const moved = data.startsAt !== undefined || data.${R.key} !== undefined || ${S ? `data.${S.key} !== undefined || ` : ''}data.status === 'booked'
    const row = moved ? ${N.save}({ ...before, ...data }, { id }) : db.update(${B}).set(data).where(eq(${B}.id, id)).returning().get()
    if (!row) notFound('${words(N.b)}')
    logActivity(user, '${N.b}', id, 'updated', summary(row) + (row.status !== before.status ? \` → \${row.status}\` : ''))
    return c.json(row)
  })
  .delete('/:id', (c) => {
    const user = c.get('user')
    const row = db.delete(${B}).where(eq(${B}.id, Number(c.req.param('id')))).returning().get()
    if (!row) notFound('${words(N.b)}')
    logActivity(user, '${N.b}', row.id, 'deleted', summary(row))
    return c.json({ ok: true })
  })
`
}

// ---------------------------------------------------------------------------- app/api/book-<path>.ts (public)

function publicApi(N) {
  const { R, S, B } = N
  return `// crmrails:public — the booking page /#/${N.path}: a visitor picks ${S ? `a ${words(S.singular)}, ` : ''}a ${words(R.singular)} and a free time. Generated by \`crmrails add booking\`.
// Visitors read ${R.table}.${R.label}${S ? ` and ${S.table}.${S.label}` : ''} (marked crmrails:public-read in app/db) and free start times — never other
// clients' bookings. POST is rate-limited; a filled "website" field is a bot (ok, nothing stored). Rules: app/api/${N.helper}.ts.
import { Hono } from 'hono'
import { z } from 'zod'
import { asc } from 'drizzle-orm'
import { db } from '../db/client'
import { ${[R.table, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { rateLimit } from './_guard'
import { body, query } from './_validate'
import { addDays, localDate, localTime } from './_zone'
import { ${['DAYS_AHEAD', `assert${pascal(R.singular)}`, N.free, ...(S ? ['minutesOf'] : ['SLOT_MINUTES']), N.save].join(', ')} } from './${N.helper}'

const visit = z.object({
  ${R.key}: z.number().int(),
${S ? `  ${S.key}: z.number().int(),\n` : ''}  startsAt: z.coerce.date(),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(3).max(50),
  note: z.string().trim().max(2000).optional(),
  website: z.string().optional(), // honeypot: hidden in the page, only bots fill it
})

/** Today and the last day a visitor may pick, local to APP_TZ. */
function bookable() {
  const today = localDate(new Date())
  return { today, last: addDays(today, DAYS_AHEAD) }
}

export const ${N.publicRouter} = new Hono()
  .get('/options', (c) =>
    c.json({
      ...bookable(),
      ${R.table}: db.select({ id: ${R.table}.id, name: ${R.table}.${R.label} }).from(${R.table}).orderBy(asc(${R.table}.id)).all(),
${S ? `      ${S.table}: db.select({ id: ${S.table}.id, name: ${S.table}.${S.label}, minutes: ${S.table}.${S.minutes} }).from(${S.table}).orderBy(asc(${S.table}.id)).all(),\n` : ''}    }),
  )
  // Free start times only: { date, slots: [{ startsAt, time }] }
  .get('/slots', rateLimit({ max: 300, windowSec: 600 }), query(z.object({ date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/), ${R.key}: z.coerce.number().int()${S ? `, ${S.key}: z.coerce.number().int()` : ''} })), (c) => {
    const q = c.req.valid('query')
    const { today, last } = bookable()
    assert${pascal(R.singular)}(q.${R.key})
    const minutes = ${S ? `minutesOf(q.${S.key})` : 'SLOT_MINUTES'}
    return c.json({ date: q.date, slots: q.date < today || q.date > last ? [] : ${N.free}(q.${R.key}, q.date, minutes) })
  })
  .post('/', rateLimit({ max: 5, windowSec: 600 }), body(visit), (c) => {
    const { website, name, phone, note, ...when } = c.req.valid('json')
    const answer = { ok: true, date: localDate(when.startsAt), time: localTime(when.startsAt) }
    if (website) return c.json(answer) // a bot: pretend success, store nothing
    ${N.save}({ ...when, clientName: name, clientPhone: phone, note: note || null, createdBy: null }, { onlyFreeSlots: true })
    return c.json(answer)
  })
`
}

// ---------------------------------------------------------------------------- pages

function schedulePage(N) {
  const { R, S, B } = N
  const rList = `d?.${R.table} ?? []`
  return `// Schedule of ${words(B)}: one local day (APP_TZ), a column per ${words(R.singular)}. Generated by \`crmrails add booking\`;
// endpoints in app/api/${B}.ts, rules in app/api/${N.helper}.ts. Admins also set the working hours here.
import { useState, type FormEvent } from 'react'
import { useUser } from '../App'
import { client, call } from '../api'
import { ${S ? 'Badge, ' : ''}Button, Card, ErrorText, Field, Input, Select, Table, useAction, useQuery } from '../kit'
import { LOCALE, t } from '../../i18n'

const empty = { ${R.key}: '', startsAt: '', ${S ? `${S.key}: '', ` : ''}clientName: '', clientPhone: '', note: '' }
const WEEK = [1, 2, 3, 4, 5, 6, 7]
/** Monday … Sunday in the app's language (1 January 2024 was a Monday). */
const dayName = (weekday: number) => new Intl.DateTimeFormat(LOCALE, { weekday: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, weekday)))
const plusDays = (date: string, n: number) => {
  const [y, m, d] = date.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}

export function ${N.BP}() {
  const me = useUser()
  const [date, setDate] = useState('')
  const day = useQuery(() => call(client.api.${B}.$get({ query: date ? { date } : {} })), [date])
  const [form, setForm] = useState(empty)
  const add = useAction(async () => {
    const f = form
    await call(client.api.${B}.$post({ json: { ${R.key}: Number(f.${R.key}), ${S ? `${S.key}: Number(f.${S.key}), ` : ''}startsAt: f.startsAt, clientName: f.clientName, clientPhone: f.clientPhone, note: f.note || null } }))
    setForm(empty)
    day.reload()
  })
  const cancel = useAction(async (id: number) => {
    await call(client.api.${B}[':id'].$patch({ param: { id: String(id) }, json: { status: 'cancelled' } }))
    day.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  const d = day.data
  const current = d?.date ?? date
  const byId = new Map((d?.${B} ?? []).map((a) => [a.id, a]))
  type Row = NonNullable<typeof d>['rows'][number]
  const column = (${R.key}: number) => (${rList}).findIndex((p) => p.id === ${R.key})
  const cell = (row: Row, index: number, ${R.key}: number) => {
    const value = row.cells[index]
    if (value === null) return <span className="muted">—</span>
    if (value === 'free') {
      return (
        <Button type="button" variant="ghost" onClick={() => setForm({ ...form, ${R.key}: String(${R.key}), startsAt: row.id })}>
          +
        </Button>
      )
    }
    const a = byId.get(value)
    if (!a || a.startsAt !== row.id) return <span className="muted">│</span>
    return (
      <div>
        <strong>
          {a.time}–{a.endTime}
        </strong>{' '}
        {a.clientName} <span className="muted">{a.clientPhone}</span>
${S ? `        {' '}\n        <Badge>{(d?.${S.table} ?? []).find((s) => s.id === a.${S.key})?.name ?? ''}</Badge>\n` : ''}        {a.note && <div className="muted">{a.note}</div>}
        <Button type="button" variant="ghost" onClick={() => cancel.run(a.id)}>
          {t('Cancel')}
        </Button>
      </div>
    )
  }

  return (
    <div className="stack">
      <Card
        title={t('Schedule')}
        actions={
          <>
            <Button type="button" variant="ghost" onClick={() => setDate(plusDays(current, -1))}>
              ←
            </Button>
            <Input type="date" value={current} onChange={(e) => setDate(e.target.value)} />
            <Button type="button" variant="ghost" onClick={() => setDate(plusDays(current, 1))}>
              →
            </Button>
          </>
        }
      >
        <ErrorText error={day.error ?? cancel.error} />
        {d && <p className="muted">{t('Times in {tz}', { tz: d.tz })}</p>}
        <Table
          rows={d?.rows}
          empty={t('Nobody works this day')}
          columns={[{ key: 'time', title: t('Time'), render: (r: Row) => r.time }, ...(${rList}).map((p, i) => ({ key: String(p.id), title: String(p.name ?? '#' + p.id), render: (r: Row) => cell(r, i, p.id) }))]}
        />
      </Card>
      <Card title={t('New booking')}>
        <form onSubmit={submit} className="grid">
          <Field label={${tr(R.title)}}>
            <Select value={form.${R.key}} onChange={set('${R.key}')} required options={[{ value: '', label: '—' }, ...(${rList}).map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) }))]} />
          </Field>
          <Field label={t('Time')}>
            <Select
              value={form.startsAt}
              onChange={set('startsAt')}
              required
              options={[{ value: '', label: '—' }, ...(d?.rows ?? []).filter((r) => form.${R.key} && r.cells[column(Number(form.${R.key}))] === 'free').map((r) => ({ value: r.id, label: r.time }))]}
            />
          </Field>
${
  S
    ? `          <Field label={${tr(S.title)}}>
            <Select value={form.${S.key}} onChange={set('${S.key}')} required options={[{ value: '', label: '—' }, ...(d?.${S.table} ?? []).map((s) => ({ value: s.id, label: \`\${s.name} · \${t('{n} min', { n: s.minutes })}\` }))]} />
          </Field>
`
    : ''
}          <Field label={t('Client')}>
            <Input value={form.clientName} onChange={set('clientName')} required />
          </Field>
          <Field label={t('Phone')}>
            <Input value={form.clientPhone} onChange={set('clientPhone')} required />
          </Field>
          <Field label={t('Note')}>
            <Input value={form.note} onChange={set('note')} />
          </Field>
          <ErrorText error={add.error} />
          <Button disabled={add.busy}>{t('Book')}</Button>
        </form>
      </Card>
      {me.role === 'admin' && <Hours ${R.table}={${rList}} />}
    </div>
  )
}

/** Working hours of one ${words(R.singular)}: stretches of work per weekday; a closing time before the opening one runs past midnight. */
function Hours({ ${R.table} }: { ${R.table}: { id: number; name: string | null }[] }) {
  const [id, setId] = useState('')
  const [rows, setRows] = useState<{ weekday: number; opens: string; closes: string }[]>([])
  const hours = useQuery(async () => {
    if (!id) return null
    const r = await call(client.api.${B}.hours[':${R.key}'].$get({ param: { ${R.key}: id } }))
    setRows(r.hours)
    return r
  }, [id])
  const save = useAction(async () => {
    await call(client.api.${B}.hours[':${R.key}'].$put({ param: { ${R.key}: id }, json: { hours: rows } }))
    hours.reload()
  })
  const change = (i: number, k: 'weekday' | 'opens' | 'closes', value: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: k === 'weekday' ? Number(value) : value } : r)))
  return (
    <Card title={t('Working hours')}>
      <div className="stack">
        <Select value={id} onChange={(e) => setId(e.target.value)} options={[{ value: '', label: '—' }, ...${R.table}.map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) }))]} />
        {hours.data && !hours.data.own && <p className="muted">{t('The default week. Saving makes it its own.')}</p>}
        {id &&
          rows.map((r, i) => (
            <div className="row" key={i}>
              <Select value={r.weekday} onChange={(e) => change(i, 'weekday', e.target.value)} options={WEEK.map((w) => ({ value: w, label: dayName(w) }))} />
              <Input type="time" value={r.opens} onChange={(e) => change(i, 'opens', e.target.value)} required />
              <Input type="time" value={r.closes} onChange={(e) => change(i, 'closes', e.target.value)} required />
              <Button type="button" variant="ghost" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                ×
              </Button>
            </div>
          ))}
        <ErrorText error={hours.error ?? save.error} />
        {id && (
          <div className="row">
            <Button type="button" variant="ghost" onClick={() => setRows([...rows, { weekday: 1, opens: '09:00', closes: '18:00' }])}>
              {t('Add hours')}
            </Button>
            <Button type="button" disabled={save.busy} onClick={() => save.run()}>
              {t('Save')}
            </Button>
          </div>
        )}
      </div>
    </Card>
  )
}
`
}

function publicPage(N, title) {
  const { R, S } = N
  const pick = `{ ${S ? `${S.key}: '', ` : ''}${R.key}: '', date: '' }`
  return `// Public page /#/${N.path}: a visitor picks ${S ? `a ${words(S.singular)}, ` : ''}a ${words(R.singular)}, a day and a free time. No sign-in, no navigation.
// Generated by \`crmrails add booking\`; the endpoints are app/api/book-${N.path}.ts. Times are the business's local time (APP_TZ).
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, Select, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const empty = { name: '', phone: '', note: '', website: '' }

export function ${N.Comp}() {
  const options = useQuery(() => call(${N.client}.options.$get()))
  const [pick, setPick] = useState(${pick})
  const [startsAt, setStartsAt] = useState('')
  const [form, setForm] = useState(empty)
  const [booked, setBooked] = useState<{ date: string; time: string } | null>(null)
  const ready = !!(${[...(S ? [`pick.${S.key}`] : []), `pick.${R.key}`, 'pick.date'].join(' && ')})
  const slots = useQuery(async () => (ready ? call(${N.client}.slots.$get({ query: pick })) : null), [${[...(S ? [`pick.${S.key}`] : []), `pick.${R.key}`, 'pick.date'].join(', ')}])
  const send = useAction(async () => {
    const r = await call(${N.client}.$post({ json: { ${R.key}: Number(pick.${R.key}), ${S ? `${S.key}: Number(pick.${S.key}), ` : ''}startsAt, ...form } }))
    setBooked({ date: r.date, time: r.time })
  })
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!(await send.run())) slots.reload()
  }
  const choose = (k: keyof typeof pick) => (e: { target: { value: string } }) => {
    setPick({ ...pick, [k]: e.target.value })
    setStartsAt('')
  }
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  if (booked) {
    return (
      <Card title={t('You are booked')}>
        <p>{t('{date} at {time}. See you!', booked)}</p>
        <Button
          variant="ghost"
          onClick={() => {
            setBooked(null)
            setStartsAt('')
            setForm(empty)
            slots.reload()
          }}
        >
          {t('Book another time')}
        </Button>
      </Card>
    )
  }
  const o = options.data
  return (
    <Card title={${tr(title)}}>
      <form onSubmit={submit} className="stack">
        <ErrorText error={options.error} />
${
  S
    ? `        <Field label={${tr(S.title)}}>
          <Select value={pick.${S.key}} onChange={choose('${S.key}')} required options={[{ value: '', label: '—' }, ...(o?.${S.table} ?? []).map((s) => ({ value: s.id, label: \`\${s.name} · \${t('{n} min', { n: s.minutes })}\` }))]} />
        </Field>
`
    : ''
}        <Field label={${tr(R.title)}}>
          <Select value={pick.${R.key}} onChange={choose('${R.key}')} required options={[{ value: '', label: '—' }, ...(o?.${R.table} ?? []).map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) }))]} />
        </Field>
        <Field label={t('Day')}>
          <Input type="date" min={o?.today} max={o?.last} value={pick.date} onChange={choose('date')} required />
        </Field>
        {ready && (
          <Field label={t('Time')}>
            <div className="row">
              {slots.data?.slots.length ? (
                slots.data.slots.map((s) => (
                  <Button key={s.startsAt} type="button" variant={s.startsAt === startsAt ? 'primary' : 'ghost'} onClick={() => setStartsAt(s.startsAt)}>
                    {s.time}
                  </Button>
                ))
              ) : (
                <span className="muted">{slots.loading ? t('Loading…') : t('No free time this day')}</span>
              )}
            </div>
          </Field>
        )}
        <Field label={t('Your name')}>
          <Input value={form.name} onChange={set('name')} required />
        </Field>
        <Field label={t('Phone')}>
          <Input type="tel" value={form.phone} onChange={set('phone')} required />
        </Field>
        <Field label={t('Comment')}>
          <Input value={form.note} onChange={set('note')} />
        </Field>
        {/* Honeypot: invisible to people; bots fill it and are ignored. */}
        <input name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" style={{ position: 'absolute', left: '-9999px' }} aria-hidden="true" />
        <ErrorText error={send.error} />
        <Button disabled={send.busy || !startsAt}>{t('Book')}</Button>
      </form>
    </Card>
  )
}
`
}

// ---------------------------------------------------------------------------- app/test/<plural>.test.ts

function testFile(N) {
  const { R, S, B } = N
  const ids = `${R.key}: s.${R.key}${S ? `, ${S.key}: s.${S.key}` : ''}`
  const q = `${R.key}=\${s.${R.key}}${S ? `&${S.key}=\${s.${S.key}}` : ''}`
  return `// ${pascal(words(B))}: tests written by \`crmrails add booking\`. crmrails check runs them.
// The rules: no double booking (two visitors racing for one slot), the public slots route shows free times only,
// working hours past midnight in APP_TZ. Add the business's own rules here.
import { expect, test } from 'bun:test'
import { ${[R.table, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { SLOT_MINUTES } from '../api/${N.helper}'
import { addDays, localDate } from '../api/_zone'
import { anon, as, seed } from './harness'

const url = '/book/${N.path}'
/** Length of a visit in these tests: ${S ? 'a service of two slots' : 'one slot'}. */
const LEN = ${S ? '2 * SLOT_MINUTES' : 'SLOT_MINUTES'}
const later = (days: number) => addDays(localDate(new Date()), days)
const hhmm = (m: number) => \`\${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:\${String(m % 60).padStart(2, '0')}\`

/** A ${words(R.singular)} who works every day ${'${opens}-${closes}'}${S ? ', and a service of LEN minutes' : ''}. */
async function setup(opens = '10:00', closes = '20:00') {
  const admin = as('admin')
  const hours = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens, closes }))
  const ${R.key} = seed(${R.table}).id
${S ? `  const ${S.key} = seed(${S.table}, { ${S.minutes}: LEN }).id\n` : ''}  expect((await admin.request('PUT', \`/${B}/hours/\${${R.key}}\`, { hours })).status).toBe(200)
  return { admin, ${R.key}${S ? `, ${S.key}` : ''} }
}
type Setup = Awaited<ReturnType<typeof setup>>
const slotsOf = async (s: Setup, date: string) => (await anon().request('GET', \`\${url}/slots?date=\${date}&${q}\`)).body
const visitor = (s: Setup, startsAt: string, name = 'Visitor') => ({ ${ids}, startsAt, name, phone: '+1 555 0100' })

test('two visitors race for one slot: one gets it, the other 409; overlapping times are refused too', async () => {
  const s = await setup()
  const date = later(3)
  const first = (await slotsOf(s, date)).slots[0]
  const answers = await Promise.all([anon().request('POST', url, visitor(s, first.startsAt, 'Ann')), anon().request('POST', url, visitor(s, first.startsAt, 'Bob'))])
  expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
  const inside = new Date(new Date(first.startsAt).getTime() + (LEN - 1) * 60_000).toISOString()
  const staff = await s.admin.request('POST', '/${B}', { ${ids}, startsAt: inside, clientName: 'Walk-in', clientPhone: '100' })
  expect(staff.status).toBe(409)
})

test('the public slots route returns free times only: no names, phones or booking ids', async () => {
  const s = await setup()
  const date = later(4)
  const before = (await slotsOf(s, date)).slots
  expect((await anon().request('POST', url, { ...visitor(s, before[0].startsAt, 'Secret Client'), phone: '+7 900 123-45-67' })).status).toBe(200)
  const after = await slotsOf(s, date)
  const text = JSON.stringify(after)
  expect(text).not.toContain('Secret')
  expect(text).not.toContain('123-45-67')
  expect(Object.keys(after).sort()).toEqual(['date', 'slots'])
  expect(after.slots.every((x: object) => Object.keys(x).sort().join() === 'startsAt,time')).toBe(true)
  expect(after.slots.length).toBe(before.length - LEN / SLOT_MINUTES)
  expect((await anon().request('GET', '/${B}')).status).toBe(401)
})

test('hours past midnight in APP_TZ: a day lists the night that began the evening before', async () => {
  const was = process.env.APP_TZ
  process.env.APP_TZ = 'Asia/Tokyo' // UTC+9, no daylight saving
  try {
    const s = await setup('20:00', '02:00')
    const date = later(5)
    // From the shift that began the day before (24:00-26:00), then the evening one (20:00-26:00).
    const expected: string[] = []
    for (let m = 1440; m + LEN <= 1560; m += SLOT_MINUTES) expected.push(hhmm(m))
    for (let m = 1200; m < 1440 && m + LEN <= 1560; m += SLOT_MINUTES) expected.push(hhmm(m))
    const day = (await slotsOf(s, date)).slots
    expect(day.map((x: { time: string }) => x.time)).toEqual(expected)
    expect(day[0].startsAt).toBe(\`\${addDays(date, -1)}T15:00:00.000Z\`) // 00:00 in Tokyo is 15:00 UTC the day before
    // A visit from 23:59 the evening before runs past midnight: the 00:00 slot is gone.
    const late = await s.admin.request('POST', '/${B}', { ${ids}, startsAt: \`\${addDays(date, -1)}T14:59:00.000Z\`, clientName: 'Late', clientPhone: '100' })
    expect(late.status).toBe(200)
    expect((await slotsOf(s, date)).slots[0]?.time).not.toBe('00:00')
    // 02:00 is closing time: nobody books it.
    expect((await anon().request('POST', url, visitor(s, \`\${date}T17:00:00.000Z\`))).status).toBe(409)
  } finally {
    if (was === undefined) delete process.env.APP_TZ
    else process.env.APP_TZ = was
  }
})

test('staff see every ${words(R.singular)} and the booking; managers cannot change hours; cancelling frees the time', async () => {
  const s = await setup()
  const date = later(6)
  const free = (await slotsOf(s, date)).slots[0]
  expect((await anon().request('POST', url, visitor(s, free.startsAt, 'Kate'))).status).toBe(200)
  const manager = as('manager')
  const day = (await manager.request('GET', \`/${B}?date=\${date}\`)).body
  const booking = day.${B}.find((a: { clientName: string }) => a.clientName === 'Kate')
  expect(day.${R.table}.some((p: { id: number }) => p.id === s.${R.key})).toBe(true)
  expect(booking.createdBy).toBeNull()
  expect((await manager.request('PUT', \`/${B}/hours/\${s.${R.key}}\`, { hours: [] })).status).toBe(403)
  expect((await manager.request('PATCH', \`/${B}/\${booking.id}\`, { status: 'cancelled' })).status).toBe(200)
  expect((await slotsOf(s, date)).slots[0].startsAt).toBe(free.startsAt)
})

test('a bot that fills the hidden field gets ok and books nothing; one address is rate-limited', async () => {
  const s = await setup()
  const date = later(7)
  const free = (await slotsOf(s, date)).slots[0]
  expect((await anon().request('POST', url, { ...visitor(s, free.startsAt), website: 'spam.example' })).body.ok).toBe(true)
  expect((await slotsOf(s, date)).slots[0].startsAt).toBe(free.startsAt)
  let last = 0
  for (let i = 0; i < 6; i++) last = (await anon({ ip: '203.0.113.7' }).request('POST', url, { ...visitor(s, free.startsAt), website: 'x' })).status
  expect(last).toBe(429)
})
`
}

// ---------------------------------------------------------------------------- Russian texts

const RU = {
  Schedule: 'Расписание',
  'Times in {tz}': 'Время: {tz}',
  'Nobody works this day': 'В этот день никто не работает',
  Time: 'Время',
  'New booking': 'Новая запись',
  Client: 'Клиент',
  Note: 'Заметка',
  Book: 'Записаться',
  'Working hours': 'Часы работы',
  'The default week. Saving makes it its own.': 'Неделя по умолчанию; после сохранения она станет своей.',
  'Add hours': 'Добавить часы',
  '{n} min': '{n} мин',
  'You are booked': 'Вы записаны',
  '{date} at {time}. See you!': '{date} в {time}. Ждём вас!',
  'Book another time': 'Записаться ещё раз',
  Day: 'День',
  'No free time this day': 'В этот день нет свободного времени',
  'Your name': 'Ваше имя',
  Comment: 'Комментарий',
  'Book a visit': 'Записаться',
  'this time is not free': 'Это время не свободно',
  'this time is already taken': 'Это время уже занято',
  cancelled: 'отменена',
  booked: 'записан',
}

function addRussian(root, N, title) {
  const have = localeKeys(root)
  // Texts of this booking without a ready translation get a TODO, like add entity does.
  const add = { ...Object.fromEntries([pascal(words(N.B)), title, words(N.b), N.R.title, ...(N.S ? [N.S.title] : [])].map((en) => [en, null])), ...RU }
  for (const [en, ru] of Object.entries(add)) {
    if (have.has(en) || /[^\x00-\x7f]/.test(en)) continue
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: ru ? `${lit(en)}: ${lit(ru)},` : `${lit(en)}: ${lit(en)}, // TODO translate` })
  }
}
