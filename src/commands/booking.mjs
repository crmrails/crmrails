// crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--title <label>]
//   [--capacity <n>|<field>] [--multi-day]
// Bookings of a resource (a master, a table, a room, a tour, a car) made by `crmrails add entity ... --shared`: working hours and
// days off per resource, free slots computed from the hours minus bookings, no double booking (one transaction, 409), seats per
// time (--capacity), whole days from date to date (--multi-day), which services each resource does, "anyone free", a private
// link for the client to cancel or move, times stored as UTC and shown in APP_TZ, a staff schedule page and a public booking page.
// A resource whose row links to a user account (user:ref:users) is that person: they see and change only their own schedule.
// Recorded in crmrails.json ("bookings") for crmrails try. The multi-day templates are in booking-days.mjs.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addHomeCard } from '../lib/home.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { an, ensureActivity, findTable, lit, localeKeys, singularOf, tr, validPlural } from './entity.mjs'
import { addAllow, addTableRight } from '../lib/rights.mjs'
import { addTexts } from '../lib/i18n.mjs'
import { daysHelperFile, daysPublicApi, daysPublicPage, daysSchedulePage, daysStaffApi, daysTestFile, daysVisitPage, DAYS_RU } from './booking-days.mjs'

const USAGE = `usage: crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book] [--title <label>]
                     [--capacity <n>|<field>] [--multi-day]
  --resource   what is booked: a --shared entity (masters, tables, tours, cars); its names are shown to visitors. A row that links to
               a user account (a user:ref:users field) is that person: they see only their own schedule and set their own hours
  --service    what a visitor books: a --shared entity with a length in minutes (minutes:int:required); without it a visit is one slot.
               Admins set which services each resource does; a resource with none set does all of them
  --slot       minutes between start times (default 30); --hours / --days: the week of a resource with no hours of its own
               (--hours 20:00-02:00 runs past midnight; --days mon-fri, mon-sun, mon,wed,fri)
  --capacity   seats at one time: a number (--capacity 20), or a required int field of the resource or service (--capacity seats)
  --multi-day  a booking is whole days from one date to another (a rental); no hours, no slots
  --path       the public page /#/<path> and its API /api/<path> (default book)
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
  const out = { plural: null, resource: null, service: null, slot: null, hours: null, days: null, path: null, title: null, capacity: null, multiDay: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      if (out.plural) throw new Error(`unexpected "${a}"\n${USAGE}`)
      out.plural = a
      continue
    }
    if (opt === 'multi-day') {
      out.multiDay = true
      continue
    }
    if (!['resource', 'service', 'slot', 'hours', 'days', 'path', 'title', 'capacity'].includes(opt)) throw new Error(`unknown option ${a}\n${USAGE}`)
    out[opt] = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
    if (out[opt] === undefined) throw new Error(`${a} needs a value\n${USAGE}`)
  }
  if (!out.plural || !out.resource) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*s$/.test(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. appointments, reservations`)
  if (out.multiDay) {
    const extra = ['slot', 'hours', 'days', 'service', 'capacity'].filter((k) => out[k] !== null)
    if (extra.length) throw new Error(`--multi-day books a whole ${out.resource.replace(/s$/, '')} for days from one date to another: leave out ${extra.map((k) => `--${k}`).join(', ')}`)
    return { ...out, slot: null, week: null, span: null }
  }
  const slot = Number(out.slot ?? 30)
  if (!Number.isInteger(slot) || slot < 5 || slot > 720) throw new Error(`--slot ${out.slot}: minutes between 5 and 720`)
  return { ...out, slot, week: parseDays(out.days ?? 'mon-fri'), span: parseHours(out.hours ?? '09:00-18:00') }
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

const USERS_RECIPE = (path) =>
  `--resource users: accounts are private (e-mails, roles), so visitors book a table whose rows link to them. Make one and book it:
  crmrails add entity masters name:text:required user:ref:users --shared
  crmrails add booking appointments --resource masters${path ? ` --path ${path}` : ''}
A master whose row links to their account signs in and sees only their own schedule, and sets their own hours and days off (crmrails help booking)`

/** A --shared entity that a booking points at: its table file, singular, label column. */
export function sharedEntity(root, config, table, flag) {
  const ent = config.entities?.[table]
  const name = validPlural(table) ? table : `${table.replace(/[^a-zA-Z0-9]/g, '')}s`
  if (!ent) throw new Error(`${flag} ${table}: not an entity made by crmrails add entity (have: ${Object.keys(config.entities ?? {}).join(', ') || 'none'}); e.g. crmrails add entity ${name} name:text:required --shared`)
  if (!ent.shared) throw new Error(`${flag} ${table}: its rows belong to one manager each; what visitors book must be --shared (everyone on the team works with it). Make a --shared entity`)
  if (!ent.label) throw new Error(`${flag} ${table}: it has no text field to show visitors; add one (name:text:required)`)
  const found = findTable(root, table)
  if (!found) throw new Error(`${flag} ${table}: no table "export const ${table} = sqliteTable(" in app/db`)
  return { table, singular: ent.singular, label: ent.label, file: found.file, key: `${ent.singular}Id`, title: pascal(words(ent.singular)), fields: ent.fields }
}

/** --capacity 20 → { n: 20 }; --capacity seats / tours.seats → { on: 'R' | 'S', key } (a required int field). */
function capacityOf(text, R, S) {
  if (text === null) return null
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    if (n < 1 || n > 100000) throw new Error(`--capacity ${text}: a number of seats from 1, or an int field of ${R.table}${S ? ` or ${S.table}` : ''}`)
    return { n }
  }
  const m = String(text).match(/^(?:([a-z][a-zA-Z0-9]*)\.)?([a-z][a-zA-Z0-9]*)$/)
  if (!m) throw new Error(`--capacity ${text}: write a number (--capacity 20) or a field (--capacity seats, --capacity ${R.table}.seats)`)
  const where = [['R', R], ...(S ? [['S', S]] : [])].filter(([, T]) => !m[1] || m[1] === T.table)
  const hits = where.map(([on, T]) => ({ on, T, f: T.fields.find((f) => f.name === m[2] || f.key === m[2]) })).filter((h) => h.f)
  if (!hits.length) throw new Error(`--capacity ${text}: no field "${m[2]}" in ${where.map(([, T]) => T.table).join(' or ')}; add one (seats:int:required) or write a number`)
  if (hits.length > 1) throw new Error(`--capacity ${text}: both ${R.table} and ${S.table} have ${m[2]}; write --capacity ${R.table}.${m[2]} or ${S.table}.${m[2]}`)
  const [{ on, T, f }] = hits
  if (f.type !== 'int' || !f.required) throw new Error(`--capacity ${text}: ${T.table}.${f.name} must be an int field with :required (seats:int:required)`)
  return { on, key: f.key, table: T.table }
}

export async function addBooking(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  // Bookings, working hours and the public booking page have no organization yet (no orgId, no slug in the public path).
  if (config.tenants) throw new Error('add booking does not support apps with organizations (crmrails create --tenants) yet: its tables have no orgId and the public page names no organization. Write bookings by hand (crmrails help booking, crmrails help tenants)')
  if (opts.resource === 'users') throw new Error(USERS_RECIPE(opts.path))
  const R = sharedEntity(root, config, opts.resource, '--resource')
  const S = opts.service ? sharedEntity(root, config, opts.service, '--service') : null
  if (S) {
    const len = S.fields.find((f) => f.type === 'int' && /min|duration|length/i.test(f.name))
    if (!len) throw new Error(`--service ${S.table}: it needs its length in minutes, an int field like minutes:int:required (add the column to app/db/${S.file}.ts and app/api/${S.table}.ts, or make the entity again)`)
    if (!len.required) throw new Error(`--service ${S.table}: ${len.name} must be required (:required) so every service has a length`)
    S.minutes = len.key
  }
  if (S && S.key === R.key) throw new Error('--resource and --service are the same table')
  const cap = capacityOf(opts.capacity, R, S)
  const B = opts.plural
  const b = singularOf(B)
  if (b === B) throw new Error(`cannot make a singular of "${B}"`)
  const path = opts.path ?? 'book'
  if (!/^[a-z][a-z0-9-]*$/.test(path)) throw new Error(`--path "${path}": lowercase letters, digits and -, e.g. book`)
  if (path === B) throw new Error(`--path ${path}: /api/${B} is the staff side of these bookings; pick another --path, e.g. book`)
  if (!existsSync(join(root, 'app', 'api', '_signin.ts')) || !existsSync(join(root, 'app', 'api', '_mail.ts'))) throw new Error('app/api/_signin.ts or app/api/_mail.ts is missing (the client link and e-mail use them); this app predates them. Copy them from a new app (crmrails create)')
  const title = opts.title ?? (opts.multiDay ? 'Book dates' : 'Book a visit')
  const userKey = R.fields.find((f) => f.type === 'ref' && f.ref === 'users')?.key ?? null
  const N = makeNames({ B, b, R, S, path, slot: opts.slot, cap, userKey, days: opts.multiDay })
  const make = opts.multiDay
    ? {
        [`app/db/${B}.ts`]: () => dbFile(N),
        [`app/api/_${B}.ts`]: () => daysHelperFile(N),
        [`app/api/${B}.ts`]: () => daysStaffApi(N),
        [`app/api/${path}.ts`]: () => daysPublicApi(N),
        [`app/ui/pages/${N.BP}.tsx`]: () => daysSchedulePage(N),
        [`app/ui/pages/${N.Comp}.tsx`]: () => daysPublicPage(N, title),
        [`app/ui/pages/${N.Visit}.tsx`]: () => daysVisitPage(N),
        [`app/test/${B}.test.ts`]: () => daysTestFile(N),
      }
    : {
        [`app/db/${B}.ts`]: () => dbFile(N),
        [`app/api/_${B}.ts`]: () => helperFile(N, opts),
        [`app/api/${B}.ts`]: () => staffApi(N),
        [`app/api/${path}.ts`]: () => publicApi(N),
        [`app/ui/pages/${N.BP}.tsx`]: () => schedulePage(N),
        [`app/ui/pages/${N.Comp}.tsx`]: () => publicPage(N, title),
        [`app/ui/pages/${N.Visit}.tsx`]: () => visitPage(N),
        [`app/test/${B}.test.ts`]: () => testFile(N),
      }
  const taken = Object.keys(make).filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist; pick another name${taken.some((f) => f === `app/api/${path}.ts` || f.includes(N.Comp)) ? ' or --path' : ''}`)
  for (const t of [B, N.H, N.OFF]) if (findTable(root, t)) throw new Error(`a table named ${t} already exists in app/db; pick another name`)
  // Another booking of the same resource and service made the table of which services each resource does: share it.
  N.linkExists = !!(N.LINK && findTable(root, N.LINK))
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  if (indexText.includes(`'/${B}'`) || indexText.includes(`'/${path}'`)) throw new Error(`/api/${B} or /api/${path} is already mounted in app/api/index.ts; pick another name or --path`)

  const snap = snapshot ? takeSnapshot(root, `before add booking ${B}`) : null
  N.logFrom = ensureActivity(root).from
  const files = Object.fromEntries(Object.entries(make).map(([rel, fn]) => [rel, fn()]))
  const zone = join(root, 'app', 'api', '_zone.ts')
  if (!existsSync(zone)) writeFileSync(zone, ZONE)
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text)
  // The staff routes answer 403 to a role that app/rights.ts does not give this table; managers see every booking.
  addAllow(root, { file: `app/api/${B}.ts`, table: B })
  addTableRight(root, B, { shared: true })
  for (const ins of [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${B}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.routes} } from './${B}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.publicRouter} } from './${path}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${B}', ${N.routes})` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${path}', ${N.publicRouter})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.BP} } from './pages/${N.BP}'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Comp} } from './pages/${N.Comp}'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Visit} } from './pages/${N.Visit}'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${B}', title: ${tr(pascal(words(B)))}, component: ${N.BP} },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}', title: ${tr(title)}, component: ${N.Comp}, public: true },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}/visit/:token', title: ${tr('Your booking')}, component: ${N.Visit}, public: true },` },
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
  addBookingTexts(root, N, title, opts.title != null)
  // The home page: bookings today and this week, for roles that read them (single-day bookings).
  const home = opts.multiDay ? null : addHomeCard(root, { component: `${N.BP}Home`, from: `./${N.BP}`, table: B })

  const fresh = loadConfig(root)
  const record = { resource: R.table, ...(S ? { service: S.table } : {}), path, api: `/${path}`, ...(opts.multiDay ? { multiDay: true } : { slot: opts.slot }), ...(cap ? { capacity: cap.n ?? `${cap.table}.${cap.key}` } : {}), ...(userKey ? { userField: userKey } : {}) }
  fresh.bookings = { ...fresh.bookings, [B]: record }
  saveConfig(root, fresh)

  const rk = R.key
  const sk = S?.key
  const out = []
  if (home) out.push(`  by hand: ${home}`)
  if (opts.multiDay) {
    out.push(`added booking ${B}: ${R.table} by whole days, from one date to another (both included)`)
    out.push(`  staff  GET /api/${B}?from=&to= (bookings and every ${words(R.singular)}) · GET /api/${B}/free?from=&to= · POST /api/${B} · GET PATCH DELETE /api/${B}/:id · GET PUT /api/${B}/days-off/:${rk}`)
    out.push(`  public GET /api/${path}/options · GET /api/${path}/free?from=&to= (ids of free ${words(R.table)}) · POST /api/${path} (5 per 10 min per IP, honeypot "website") · GET /api/${path}/visit/:token · POST /api/${path}/visit/:token/cancel|move`)
    out.push(`  json   ${rk} (left out = anyone free), from* to* YYYY-MM-DD, name* phone* email note (public) / ${rk}* from* to* clientName* clientPhone* clientEmail note status (staff); taken days → 409`)
  } else {
    const days = opts.week.map((d) => DAYS[d - 1]).join(',')
    const hhmm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
    out.push(`added booking ${B}: ${R.table}${S ? ` × ${S.table}` : ''}, a start every ${opts.slot} min, default week ${days} ${hhmm(opts.span.opens)}-${hhmm(opts.span.closes)}${opts.span.closes > 1440 ? ' (next day)' : ''}${cap ? `, ${cap.n ? `${cap.n} seats` : `seats from ${cap.table}.${cap.key}`} at one time` : ''}`)
    out.push(`  staff  GET /api/${B}?date= (day grid) · GET /api/${B}/slots · POST /api/${B} · GET PATCH DELETE /api/${B}/:id · GET PUT /api/${B}/hours/:${rk} · GET PUT /api/${B}/days-off/:${rk}${S ? ` · GET PUT(admin) /api/${B}/${S.table}/:${rk}` : ''}`)
    out.push(`  public GET /api/${path}/options · GET /api/${path}/slots?date=&${rk}=${S ? `&${sk}=` : ''}${cap ? '&seats=' : ''} (free times only; no ${rk} = anyone free) · POST /api/${path} (5 per 10 min per IP, honeypot "website") · GET /api/${path}/visit/:token · POST /api/${path}/visit/:token/cancel|move`)
    out.push(`  json   ${rk} (left out = anyone free)${S ? `, ${sk}*` : ''}, startsAt* ISO${cap ? ', seats' : ''}, name* phone* email note (public) / clientName* clientPhone* clientEmail note status (staff); taken time → 409`)
  }
  out.push(`  pages  /#/${B} (schedule${opts.multiDay ? '' : ', hours'} and days off), /#/${path} (public, no sign-in), /#/${path}/visit/<token> (the client's own booking)`)
  out.push(`  files  ${Object.keys(files).join(' ')} app/api/_zone.ts`)
  out.push(`  rules  app/api/_${B}.ts${opts.multiDay ? ': DAYS_AHEAD, MAX_DAYS, isFree' : `: SLOT_MINUTES, DEFAULT_HOURS, DAYS_AHEAD${cap?.n ? ', CAPACITY' : ''}, freeSlots`}, ownRows, save${pascal(b)}; APP_TZ in .env (UTC when unset)`)
  out.push(`front desk: everyone signed in reads and changes every booking — marked // crmrails:team-edit: ${N.sql} in app/db/${B}.ts; tell the user`)
  out.push(
    userKey
      ? `${words(R.table)} linked to an account (${R.table}.${userKey}): that person sees and changes only their own bookings, and sets their own ${opts.multiDay ? '' : 'hours and '}days off`
      : `to give each ${words(R.singular)} a sign-in and their own schedule, link ${R.table} to accounts (a user:ref:users field) before add booking`,
  )
  out.push(`clients get a private link to cancel or move (in the answer, and by e-mail through mail_outbox when they give one); a reminder: crmrails add reminder ${B}.startsAt --before 1d --to clientEmail --when status=booked`)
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

/**
 * A booking table seen as an entity, for crmrails add reminder: startsAt, clientEmail and status, shared (createdBy).
 * The reminder goes to the client, so it carries no link into the staff app.
 */
export function bookingAsEntity(config, table) {
  const bk = config.bookings?.[table]
  if (!bk) return null
  return {
    singular: singularOf(table),
    label: 'clientName',
    shared: true,
    booking: true,
    fields: [
      { name: 'startsAt', key: 'startsAt', type: 'datetime', required: true, label: 'Time' },
      { name: 'clientEmail', key: 'clientEmail', type: 'email', required: false },
      { name: 'status', key: 'status', type: 'enum', values: ['booked', 'cancelled'], required: true },
    ],
  }
}

function makeNames({ B, b, R, S, path, slot, cap, userKey, days }) {
  return {
    B,
    b,
    BP: pascal(B),
    bP: pascal(b),
    sql: snake(B),
    H: `${b}Hours`,
    hSql: `${snake(b)}_hours`,
    OFF: `${b}DaysOff`,
    offSql: `${snake(b)}_days_off`,
    LINK: S ? `${R.singular}${pascal(S.table)}` : null,
    linkSql: S ? `${snake(R.singular)}_${snake(S.table)}` : null,
    STATUS: `${snake(b).toUpperCase()}_STATUS`,
    routes: `${b}Routes`,
    publicRouter: `${camel(path)}Public`,
    Comp: pascal(camel(path)),
    Visit: `${pascal(camel(path))}Visit`,
    path,
    client: `client.api[${lit(path)}]`,
    helper: `_${B}`,
    free: 'freeSlots',
    save: `save${pascal(b)}`,
    slot,
    cap,
    userKey,
    days,
    R,
    S,
    // Words for generated text: 'a master', 'an employee'.
    aR: an(words(R.singular)),
    aS: S ? an(words(S.singular)) : null,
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

export function dbFile(N) {
  const { R, S, cap } = N
  const imports = [[R.file, R.table], ...(S ? [[S.file, S.table]] : [])]
  const byFile = new Map()
  for (const [f, t] of imports) byFile.set(f, [...(byFile.get(f) ?? []), t])
  const rIdx = snake(R.key).replace(/_id$/, '')
  return `// crmrails:team-edit: ${N.sql}
// ${pascal(words(N.B))} of ${words(R.table)}: generated by \`crmrails add booking\`. Edit freely, then run bunx crmrails db.
// A front desk (the team-edit line above): everyone signed in sees and changes every booking; the activity log records who.
// A ${words(R.singular)} whose row links to an account sees only their own (ownRows in app/api/${N.helper}.ts).
// startsAt / endsAt are UTC instants${N.days ? ' (whole local days: midnight to midnight in APP_TZ)' : '; opening hours are minutes after local midnight in APP_TZ'} (app/api/_zone.ts).
// Booking rules (free ${N.days ? 'days' : 'slots'}, no double booking): app/api/${N.helper}.ts.
import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'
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
${cap ? `    // Seats this booking takes; bookings that overlap add up to the capacity at most (app/api/${N.helper}.ts).\n    seats: integer('seats').notNull().default(1),\n` : ''}    clientName: text('client_name').notNull(),
    clientPhone: text('client_phone').notNull(),
    clientEmail: text('client_email'),
    note: text('note'),
    status: text('status', { enum: ${N.STATUS} }).notNull().default('booked'),
    // SHA-256 of the client's private link (cancel or move it on /#/${N.path}/visit/<token>); the link itself is not kept.
    tokenHash: text('token_hash').unique(),
    // Who on the team added it; null = a visitor booked it on the public page.
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('${N.sql}_${rIdx}_starts').on(t.${R.key}, t.startsAt), index('${N.sql}_starts').on(t.startsAt)],
)
${
  N.days
    ? ''
    : `
/**
 * Working hours of one ${words(R.singular)}: one row per stretch of work (two rows on a day = a break between them).
 * weekday: 1 = Monday … 7 = Sunday. opens / closes: minutes after local midnight; closes past 1440 runs into the next day.
 * ${an(words(R.singular)).replace(/^a/, 'A')} without rows works DEFAULT_HOURS (app/api/${N.helper}.ts).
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
  (t) => [index('${N.hSql}_${rIdx}').on(t.${R.key})],
)
`
}
/** Days ${an(words(R.singular))} does not work (a holiday, sick leave, a repair): local dates 'YYYY-MM-DD' in APP_TZ. Nothing is offered on them. */
export const ${N.OFF} = sqliteTable(
  '${N.offSql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ${R.key}: integer('${snake(R.key)}')
      .notNull()
      .references(() => ${R.table}.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
  },
  (t) => [uniqueIndex('${N.offSql}_${rIdx}_date').on(t.${R.key}, t.date)],
)
${
  S && !N.linkExists
    ? `
/** Which ${words(S.table)} each ${words(R.singular)} does. ${an(words(R.singular)).replace(/^a/, 'A')} with no rows here does every one of them. */
export const ${N.LINK} = sqliteTable(
  '${N.linkSql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ${R.key}: integer('${snake(R.key)}')
      .notNull()
      .references(() => ${R.table}.id, { onDelete: 'cascade' }),
    ${S.key}: integer('${snake(S.key)}')
      .notNull()
      .references(() => ${S.table}.id, { onDelete: 'cascade' }),
  },
  (t) => [uniqueIndex('${N.linkSql}_pair').on(t.${R.key}, t.${S.key})],
)
`
    : ''
}`
}

// ---------------------------------------------------------------------------- shared pieces of the helper file (both modes)

/** ownRows, assertWorksOn, assertMaySetWeek, daysOff, the private link and the confirmation e-mail. */
export function helperCommon(N) {
  const { R, B, OFF } = N
  const rk = R.key
  const rS = words(R.singular)
  const desk = `rightOf(user.role, '${B}')?.rows === 'all' ? null : []`
  const own = N.userKey
    ? `export async function ownRows(user: SessionUser): Promise<number[] | null> {
  if (user.role === 'admin') return null
  const mine = await db.select({ id: ${R.table}.id }).from(${R.table}).where(eq(${R.table}.${N.userKey}, user.id))
  if (mine.length) return mine.map((r) => r.id)
  // No ${rS} links to this account: a role with rows: 'all' on ${B} in app/rights.ts (the front desk) works on every one, any other on none.
  return ${desk}
}`
    : `export async function ownRows(user: SessionUser): Promise<number[] | null> {
  // ${pascal(words(R.table))} have no link to accounts: a role with rows: 'all' on ${B} in app/rights.ts (the front desk) works on every
  // one, any other on none. With a user:ref:users field on ${R.table}, each linked person gets their own:
  //   const mine = await db.select({ id: ${R.table}.id }).from(${R.table}).where(eq(${R.table}.userId, user.id))
  //   if (mine.length) return mine.map((r) => r.id)
  return ${desk}
}`
  return `
/**
 * The ${words(R.table)} \`user\` works on: null = every one (admins, and the front desk: rows: 'all' on ${B} in app/rights.ts${N.userKey ? `, whose account no ${rS} links to` : ''}).
 * ${N.userKey ? `${an(rS).replace(/^a/, 'A')} whose row links to an account (${R.table}.${N.userKey}) is that person: they see and change only their own bookings.` : `Link ${words(R.table)} to accounts (a user:ref:users field) to give each one a schedule of their own.`}
 */
${own}

/** 404 unless ${rS} \`id\` exists and \`user\` works on it (ownRows). */
export async function assertWorksOn(user: SessionUser, id: number) {
  await assert${pascal(R.singular)}(id)
  const own = await ownRows(user)
  if (own && !own.includes(id)) notFound('${rS}')
}

/** 403 unless \`user\` may change the ${N.days ? '' : 'hours and '}days off of ${rS} \`id\`: an admin, or the ${rS} themself. */
export async function assertMaySetWeek(user: SessionUser, id: number) {
  await assert${pascal(R.singular)}(id)
  if (user.role !== 'admin' && !(await ownRows(user))?.includes(id)) throw new HTTPException(403, { message: 'only an admin or the person themself changes this schedule' })
}

/** Days off of ${rS} \`id\` from \`from\` to \`to\` (local dates, both included). */
export async function daysOff(id: number, from: string, to: string): Promise<Set<string>> {
  const rows = await db
    .select({ date: ${OFF}.date })
    .from(${OFF})
    .where(and(eq(${OFF}.${rk}, id), gte(${OFF}.date, from), lte(${OFF}.date, to)))
  return new Set(rows.map((r) => r.date))
}

/** A new private link to booking \`id\` for its client (/#/${N.path}/visit/<token>); only the token's hash is stored. */
export async function issueLink(id: number): Promise<string> {
  const { token, tokenHash } = newToken()
  await db.update(${B}).set({ tokenHash }).where(eq(${B}.id, id))
  return appLink(\`/${N.path}/visit/\${token}\`)
}

/** The booking a private link points at; 404 for a token nobody has. */
export async function byLink(token: string) {
  const [row] = await db.select().from(${B}).where(eq(${B}.tokenHash, hashToken(token)))
  if (!row) notFound('booking')
  return row
}

/** The confirmation with the private link, by notify() (e-mail, or the channel the client chose); nothing without an address. */
export async function sendConfirmation(row: { clientEmail: string | null; startsAt: Date; endsAt: Date }, link: string) {
  if (!row.clientEmail) return
  const when = ${N.days ? `\`\${shownDay(localDate(row.startsAt))} – \${shownDay(addDays(localDate(row.endsAt), -1))}\`` : `\`\${shownDay(localDate(row.startsAt))} \${localTime(row.startsAt)}\``}
  const subject = t('Your booking: {when}', { when })
  await notify(row.clientEmail, { kind: 'booking', subject, text: [subject, t('To cancel or move it, open this link: {link}', { link })].join('\\n\\n') })
}

/** A booking without its link hash, as staff and clients see it. */
export function shown<T extends { tokenHash: string | null }>(row: T): Omit<T, 'tokenHash'> {
  const { tokenHash: _hash, ...rest } = row
  return rest
}
`
}

// ---------------------------------------------------------------------------- app/api/_<plural>.ts

function helperFile(N, opts) {
  const { R, S, B, H, OFF, LINK, cap } = N
  const rk = R.key
  const sk = S?.key
  const rS = words(R.singular)
  const week = opts.week.join(', ')
  const capArgs = `(rid${S ? `, ${'values.' + sk}` : ''})`
  const capOf = cap
    ? cap.n
      ? `
/** Seats ${N.aR} has at one time${S ? ` for a ${'service'}` : ''}: CAPACITY. */
export async function capacityOf(id: number${S ? ', serviceId: number' : ''}): Promise<number> {
  return CAPACITY
}
`
      : cap.on === 'R'
        ? `
/** Seats ${rS} \`id\` has at one time: its ${cap.key}. */
export async function capacityOf(id: number${S ? ', serviceId: number' : ''}): Promise<number> {
  return (await db.select({ n: ${R.table}.${cap.key} }).from(${R.table}).where(eq(${R.table}.id, id)))[0]?.n ?? 0
}
`
        : `
/** Seats at one time for ${words(S.singular)} \`serviceId\`: its ${cap.key}. */
export async function capacityOf(id: number, serviceId: number): Promise<number> {
  return (await db.select({ n: ${S.table}.${cap.key} }).from(${S.table}).where(eq(${S.table}.id, serviceId)))[0]?.n ?? 0
}
`
    : ''
  return `// Booking rules of ${words(B)}, generated by \`crmrails add booking\`: working hours, days off, free slots, no double booking${cap ? ', seats' : ''}${S ? `,
// which ${words(S.table)} each ${rS} does` : ''}, whose schedule each person sees, the client's private link. Used by app/api/${B}.ts (staff)
// and app/api/${N.path}.ts (the public page); tests in app/test/${B}.test.ts. Instants are UTC; hours and dates are local to APP_TZ (app/api/_zone.ts).
import { and, asc, eq, gt, gte, lt, lte, ne } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db } from '../db/client'
import { ${[B, H, OFF, R.table, ...(S ? [S.table, LINK] : [])].join(', ')} } from '../db/schema'
import { shownDay, t } from '../i18n'
import type { SessionUser } from './_guard'
import { notify } from './_notify'
import { notFound } from './_owned'
import { rightOf } from './_rights'
import { appLink, hashToken, newToken } from './_signin'
import { addDays, localDate, localTime, weekday, zonedTime } from './_zone'

/** Minutes between start times; every stretch of work starts its grid at its opening time. */
export const SLOT_MINUTES = ${opts.slot}
/** The week of ${N.aR} with no hours of its own (see ${H} in app/db/${B}.ts). */
export const DEFAULT_HOURS: Shift[] = [${week}].map((weekday) => ({ weekday, opens: ${opts.span.opens}, closes: ${opts.span.closes} }))
/** Visitors book from today up to this many days ahead. */
export const DAYS_AHEAD = 60
${cap?.n ? `/** Seats at one time: bookings of ${N.aR} that overlap add up to this many seats at most (a tour for ${cap.n}). */\nexport const CAPACITY = ${cap.n}\n` : ''}
export type Shift = { weekday: number; opens: number; closes: number }
export type Slot = { startsAt: string; time: string${cap ? '; left: number' : ''} }
const MINUTE = 60_000

/** 404 unless ${rS} \`id\` exists. */
export async function assert${pascal(R.singular)}(id: number) {
  if (!(await db.select({ id: ${R.table}.id }).from(${R.table}).where(eq(${R.table}.id, id))).length) notFound('${rS}')
}
${
  S
    ? `
/** Minutes service \`id\` takes; 404 when there is none. */
export async function minutesOf(id: number): Promise<number> {
  const [row] = await db.select({ minutes: ${S.table}.${S.minutes} }).from(${S.table}).where(eq(${S.table}.id, id))
  if (!row) notFound('${words(S.singular)}')
  return Math.max(row.minutes, 1)
}

/** ${pascal(words(S.table))} ${rS} \`id\` does: its rows in ${LINK}; null = every one (none set). */
export async function ${S.table}Of(id: number): Promise<number[] | null> {
  const rows = await db.select({ id: ${LINK}.${sk} }).from(${LINK}).where(eq(${LINK}.${rk}, id))
  return rows.length ? rows.map((r) => r.id) : null
}
`
    : ''
}
/** ${pascal(words(R.table))} in id order${S ? ` that do ${words(S.singular)} \`serviceId\`` : ''}: the line "anyone free" picks from. */
export async function whoDoes(${S ? 'serviceId: number' : ''}): Promise<number[]> {
  const all = (await db.select({ id: ${R.table}.id }).from(${R.table}).orderBy(asc(${R.table}.id))).map((r) => r.id)
  ${S ? `const out: number[] = []
  for (const id of all) if ((await ${S.table}Of(id))?.includes(serviceId) ?? true) out.push(id)
  return out` : 'return all'}
}
${capOf}${helperCommon(N)}
/** The week of ${rS} \`id\`: its rows in ${H}, or DEFAULT_HOURS when it has none. */
export async function hoursOf(id: number): Promise<Shift[]> {
  const own = await db
    .select({ weekday: ${H}.weekday, opens: ${H}.opens, closes: ${H}.closes })
    .from(${H})
    .where(eq(${H}.${rk}, id))
    .orderBy(asc(${H}.weekday), asc(${H}.opens))
  return own.length ? own : DEFAULT_HOURS
}

/** Stretches of work of ${rS} \`id\` that touch local day \`date\`, the one that began the evening before included; none start on a day off. */
export async function shiftsOn(id: number, date: string): Promise<{ from: Date; to: Date }[]> {
  const dayStart = zonedTime(date, 0).getTime()
  const dayEnd = zonedTime(addDays(date, 1), 0).getTime()
  const week = await hoursOf(id)
  const off = await daysOff(id, addDays(date, -1), date)
  const out: { from: Date; to: Date }[] = []
  for (const day of [addDays(date, -1), date]) {
    if (off.has(day)) continue
    for (const s of week.filter((s) => s.weekday === weekday(day))) {
      const from = zonedTime(day, s.opens)
      const to = zonedTime(day, s.closes)
      if (to.getTime() > dayStart && from.getTime() < dayEnd) out.push({ from, to })
    }
  }
  return out
}

/** Bookings of ${rS} \`id\` that are not cancelled and overlap [from, to). */
function taken(id: number, from: Date, to: Date, exceptId?: number) {
  return db
    .select({ startsAt: ${B}.startsAt, endsAt: ${B}.endsAt${cap ? `, seats: ${B}.seats` : ''} })
    .from(${B})
    .where(
      and(
        eq(${B}.${rk}, id),
        ne(${B}.status, 'cancelled'),
        lt(${B}.startsAt, to),
        gt(${B}.endsAt, from),
        exceptId === undefined ? undefined : ne(${B}.id, exceptId),
      ),
    )
}

/**
 * Free start times of ${rS} \`id\` on local day \`date\` for a visit of \`minutes\`: on the grid, inside working hours, not in the
 * past, and ${cap ? `with \`seats\` left of \`capacity\` (every booking that overlaps the visit counts)` : 'not overlapping a booking'}. Times only — nothing about who booked the others.
 */
export async function ${N.free}(
  id: number,
  date: string,
  minutes: number,
  { capacity = 1, seats = 1, exceptId, now = new Date() }: { capacity?: number; seats?: number; exceptId?: number; now?: Date } = {},
): Promise<Slot[]> {
  const dayStart = zonedTime(date, 0).getTime()
  const dayEnd = zonedTime(addDays(date, 1), 0).getTime()
  const found = new Map<number, Slot>()
  for (const shift of await shiftsOn(id, date)) {
    const busy = await taken(id, shift.from, shift.to, exceptId)
    for (let at = shift.from.getTime(); at + minutes * MINUTE <= shift.to.getTime(); at += SLOT_MINUTES * MINUTE) {
      if (at < dayStart || at >= dayEnd || at < now.getTime()) continue
      const end = at + minutes * MINUTE
      const left = capacity - busy.filter((b) => b.startsAt.getTime() < end && b.endsAt.getTime() > at).reduce((n, b) => n + ${cap ? 'b.seats' : '1'}, 0)
      if (left < seats) continue
      found.set(at, { startsAt: new Date(at).toISOString(), time: localTime(new Date(at))${cap ? ', left' : ''} })
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, slot]) => slot)
}

/** Free start times of anyone${S ? ' who does the service' : ''}: each time once${cap ? ', with the most seats left' : ''}. */
export async function anyFreeSlots(date: string, ${S ? 'serviceId: number, ' : ''}seats = 1): Promise<Slot[]> {
  const found = new Map<string, Slot>()
  for (const id of await whoDoes(${S ? 'serviceId' : ''})) {
    for (const slot of await ${N.free}(id, date, ${S ? 'await minutesOf(serviceId)' : 'SLOT_MINUTES'}, { ${cap ? `capacity: await capacityOf(id${S ? ', serviceId' : ''}), ` : ''}seats })) {
      const had = found.get(slot.startsAt)
      if (!had${cap ? ' || had.left < slot.left' : ''}) found.set(slot.startsAt, slot)
    }
  }
  return [...found.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt))
}

type Values = Omit<typeof ${B}.$inferInsert, 'endsAt' | '${rk}'> & { ${rk}?: number }

/**
 * Adds a booking (or, with \`id\`, changes that one) in one transaction that takes the write lock first (app/db/client.ts): the check
 * of the time${cap ? ' and the seats' : ''} and the write cannot be split by another request, process or server, so two visitors racing for the last ${cap ? 'seat' : 'slot'} get 200 and 409.
 * Without ${rk} it books anyone${S ? ' who does the service' : ''} free at that time (the first in id order).
 * onlyFreeSlots (visitors): the time must be one of ${N.free}(); staff may book any time that does not ${cap ? 'overbook' : 'overlap'}.
 */
export async function ${N.save}(values: Values, { onlyFreeSlots = false, id }: { onlyFreeSlots?: boolean; id?: number } = {}) {
  return db.transaction(async (tx) => {
    const minutes = ${S ? `await minutesOf(values.${sk})` : 'SLOT_MINUTES'}
    const endsAt = new Date(values.startsAt.getTime() + minutes * MINUTE)
${cap ? '    const seats = values.seats ?? 1\n' : ''}    if (values.${rk} !== undefined) {
      await assert${pascal(R.singular)}(values.${rk})
${S ? `      if (!((await ${S.table}Of(values.${rk}))?.includes(values.${sk}) ?? true)) throw new HTTPException(409, { message: 'this one does not do the chosen service' })\n` : ''}    }
    const date = localDate(values.startsAt)
    const today = localDate(new Date())
    /** Why ${rS} \`rid\` cannot take this booking; null when it can. */
    const refusal = async (rid: number): Promise<string | null> => {
      if (values.status === 'cancelled') return null
${cap ? `      const capacity = await capacityOf${capArgs}\n` : ''}      if (onlyFreeSlots) {
        const open = date >= today && date <= addDays(today, DAYS_AHEAD) && (await ${N.free}(rid, date, minutes, { ${cap ? 'capacity, seats, ' : ''}exceptId: id })).some((s) => s.startsAt === values.startsAt.toISOString())
        return open ? null : 'this time is not free'
      }
      const busy = await taken(rid, values.startsAt, endsAt, id)
      ${cap ? `return busy.reduce((n, b) => n + b.seats, 0) + seats > capacity ? 'not enough seats left at this time' : null` : `return busy.length ? 'this time is already taken' : null`}
    }
    const line = values.${rk} !== undefined ? [values.${rk}] : await whoDoes(${S ? `values.${sk}` : ''})
    let chosen: number | undefined
    for (const rid of line) {
      if ((await refusal(rid)) !== null) continue
      chosen = rid
      break
    }
    if (chosen === undefined) throw new HTTPException(409, { message: line.length === 1 ? ((await refusal(line[0])) ?? 'this time is not free') : 'nobody is free at this time' })
    const row = { ...values, ${rk}: chosen, endsAt }
    const [saved] = id === undefined ? await tx.insert(${B}).values(row).returning() : await tx.update(${B}).set(row).where(eq(${B}.id, id)).returning()
    return saved
  })
}

/**
 * One local day for the staff schedule: the ${words(R.table)} (only those in \`only\` when it is set), the day's bookings, and grid rows with,
 * per ${rS}, ${cap ? 'the ids of the bookings at that time ([] = free)' : "a booking id, 'free'"} or null (not working).
 */
export async function dayOf(date: string, only: number[] | null = null) {
  const from = zonedTime(date, 0)
  const to = zonedTime(addDays(date, 1), 0)
  const people = (
    await db
      .select({ id: ${R.table}.id, name: ${R.table}.${R.label} })
      .from(${R.table})
      .orderBy(asc(${R.table}.id))
  ).filter((p) => !only || only.includes(p.id))
  const rows = (
    await db
      .select()
      .from(${B})
      .where(and(lt(${B}.startsAt, to), gt(${B}.endsAt, from)))
      .orderBy(asc(${B}.startsAt))
  ).filter((r) => !only || only.includes(r.${rk}))
  const shifts = new Map<number, { from: Date; to: Date }[]>()
  for (const p of people) shifts.set(p.id, await shiftsOn(p.id, date))
  const times = new Set<number>()
  for (const list of shifts.values()) {
    for (const s of list) for (let at = s.from.getTime(); at < s.to.getTime(); at += SLOT_MINUTES * MINUTE) if (at >= from.getTime() && at < to.getTime()) times.add(at)
  }
  for (const r of rows) if (r.startsAt >= from && r.status !== 'cancelled') times.add(r.startsAt.getTime())
  const grid = [...times]
    .sort((a, b) => a - b)
    .map((at) => ({
      id: new Date(at).toISOString(),
      time: localTime(new Date(at)),
      cells: people.map((p): ${cap ? 'number[] | null' : "number | 'free' | null"} => {
        const working = shifts.get(p.id)!.some((s) => s.from.getTime() <= at && s.to.getTime() > at)
${
  cap
    ? `        const here = rows.filter((r) => r.${rk} === p.id && r.status !== 'cancelled' && r.startsAt.getTime() <= at && r.endsAt.getTime() > at).map((r) => r.id)
        return here.length || working ? here : null`
    : `        const booked = rows.find((r) => r.${rk} === p.id && r.status !== 'cancelled' && r.startsAt.getTime() <= at && r.endsAt.getTime() > at)
        if (booked) return booked.id
        return working ? 'free' : null`
}
      }),
    }))
  return { date, ${R.table}: people, rows: grid, ${B}: rows.map((r) => ({ ...shown(r), time: localTime(r.startsAt), endTime: localTime(r.endsAt) })) }
}
`
}

// ---------------------------------------------------------------------------- staff routes shared by both modes

/** GET PUT /days-off/:<resource>Id: the staff routes of days off (an admin, or the person themself). */
export function daysOffRoutes(N) {
  const { R, OFF } = N
  const rk = R.key
  return `  // Days off of one ${words(R.singular)} from today on; PUT replaces them (past days stay as they were)
  .get('/days-off/:${rk}', async (c) => {
    const id = Number(c.req.param('${rk}'))
    await assertWorksOn(c.get('user'), id)
    const rows = await db.select({ date: ${OFF}.date }).from(${OFF}).where(and(eq(${OFF}.${rk}, id), gte(${OFF}.date, localDate(new Date())))).orderBy(asc(${OFF}.date))
    return c.json({ dates: rows.map((r) => r.date) })
  })
  .put('/days-off/:${rk}', body(z.object({ dates: z.array(date).max(366) })), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('${rk}'))
    await assertMaySetWeek(user, id)
    const today = localDate(new Date())
    const dates = [...new Set(c.req.valid('json').dates)].filter((d) => d >= today)
    await db.transaction(async (tx) => {
      await tx.delete(${OFF}).where(and(eq(${OFF}.${rk}, id), gte(${OFF}.date, today)))
      if (dates.length) await tx.insert(${OFF}).values(dates.map((d) => ({ ${rk}: id, date: d })))
    })
    await logActivity(user, '${R.singular}', id, 'updated', \`days off: \${dates.join(', ') || 'none'}\`)
    return c.json({ ok: true, dates })
  })`
}

// ---------------------------------------------------------------------------- app/api/<plural>.ts (staff)

function staffApi(N) {
  const { R, S, B, H, LINK, cap } = N
  const rS = words(R.singular)
  const rk = R.key
  const sk = S?.key
  const minutes = S ? `await minutesOf(q.${sk})` : 'SLOT_MINUTES'
  const helpers = ['DAYS_AHEAD', 'DEFAULT_HOURS', 'SLOT_MINUTES', 'assertMaySetWeek', 'assertWorksOn', ...(cap ? ['capacityOf'] : []), 'dayOf', N.free, 'issueLink', ...(S ? ['minutesOf'] : []), 'ownRows', N.save, 'sendConfirmation', 'shown']
  return `// ${pascal(words(B))}: the staff side, generated by \`crmrails add booking\`. Rules live in app/api/${N.helper}.ts.
// A front desk: everyone signed in reads and changes every booking (app/db/${B}.ts is marked crmrails:team-edit)${N.userKey ? `,
// except ${N.aR} whose row links to their account: they see and change only their own (ownRows)` : ''}. Hours and days off: an admin or the
// ${rS} themself${S ? `; which ${words(S.table)} each ${rS} does: admins` : ''}.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, eq, gte } from 'drizzle-orm'
import { db } from '../db/client'
import { ${[B, H, N.OFF, N.STATUS, ...(S ? [S.table, LINK] : [])].join(', ')} } from '../db/schema'
import { ${S ? 'requireRole, ' : ''}requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { notFound } from './_owned'
import { logActivity } from '${N.logFrom}'
import { appTz, localDate, localTime } from './_zone'
import { ${helpers.join(', ')} } from './${N.helper}'

const date = z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/, 'a date like 2026-05-01')
const clock = z.string().regex(/^([01]\\d|2[0-3]):[0-5]\\d$/, 'a time like 09:30')
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))
const hhmm = (m: number) => \`\${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:\${String(m % 60).padStart(2, '0')}\`

const input = z.object({
  ${rk}: z.number().int(),
${S ? `  ${sk}: z.number().int(),\n` : ''}${cap ? '  seats: z.number().int().min(1).max(100000).optional(),\n' : ''}  startsAt: z.coerce.date(),
  clientName: z.string().trim().min(1).max(200),
  clientPhone: z.string().trim().min(3).max(50),
  clientEmail: z.union([z.literal(''), z.email().max(200)]).nullable().optional(),
  note: z.string().trim().max(2000).nullable().optional(),
})
const summary = (r: { clientName: string; startsAt: Date }) => \`\${r.clientName}, \${localDate(r.startsAt)} \${localTime(r.startsAt)}\`

/** The booking \`id\` if \`user\` works on its ${rS}; 404 otherwise. */
async function bookingFor(user: Env['Variables']['user'], id: number) {
  const [row] = await db.select().from(${B}).where(eq(${B}.id, id))
  if (!row) notFound('booking')
  await assertWorksOn(user, row.${rk})
  return row
}

export const ${N.routes} = new Hono<Env>()
  .use('*', requireUser)
  // ?date=2026-05-01 (local to APP_TZ; today when left out): the grid of every ${rS} the user works on (mine: null = all), the day's bookings${S ? `, the ${words(S.table)}` : ''}
  .get('/', query(z.object({ date: date.optional() })), async (c) => {
    const mine = await ownRows(c.get('user'))
    const day = await dayOf(c.req.valid('query').date ?? localDate(new Date()), mine)
    return c.json({ ...day, mine, tz: appTz(), slotMinutes: SLOT_MINUTES, daysAhead: DAYS_AHEAD${S ? `, ${S.table}: await db.select({ id: ${S.table}.id, name: ${S.table}.${S.label}, minutes: ${S.table}.${S.minutes} }).from(${S.table}).orderBy(asc(${S.table}.id))` : ''} })
  })
  .get('/slots', query(z.object({ date, ${rk}: z.coerce.number().int()${S ? `, ${sk}: z.coerce.number().int()` : ''}${cap ? ', seats: z.coerce.number().int().min(1).optional()' : ''} })), async (c) => {
    const q = c.req.valid('query')
    await assertWorksOn(c.get('user'), q.${rk})
    return c.json(await ${N.free}(q.${rk}, q.date, ${minutes}${cap ? `, { capacity: await capacityOf(q.${rk}${S ? `, q.${sk}` : ''}), seats: q.seats }` : ''}))
  })
  // The week of one ${rS} as 'HH:MM' (own: false = DEFAULT_HOURS); closes before opens = past midnight
  .get('/hours/:${rk}', async (c) => {
    const id = Number(c.req.param('${rk}'))
    await assertWorksOn(c.get('user'), id)
    const own = await db.select().from(${H}).where(eq(${H}.${rk}, id)).orderBy(asc(${H}.weekday), asc(${H}.opens))
    return c.json({ own: own.length > 0, hours: (own.length ? own : DEFAULT_HOURS).map((h) => ({ weekday: h.weekday, opens: hhmm(h.opens), closes: hhmm(h.closes) })) })
  })
  // Replaces the whole week of a ${rS} (an admin, or the ${rS} themself); [] goes back to DEFAULT_HOURS. Existing bookings stay as they are.
  .put('/hours/:${rk}', body(z.object({ hours: z.array(z.object({ weekday: z.number().int().min(1).max(7), opens: clock, closes: clock })).max(50) })), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('${rk}'))
    await assertMaySetWeek(user, id)
    const rows = c.req.valid('json').hours.map((h) => {
      const opens = minutes(h.opens)
      const closes = minutes(h.closes) <= opens ? minutes(h.closes) + 1440 : minutes(h.closes)
      return { ${rk}: id, weekday: h.weekday, opens, closes }
    })
    await db.transaction(async (tx) => {
      await tx.delete(${H}).where(eq(${H}.${rk}, id))
      if (rows.length) await tx.insert(${H}).values(rows)
    })
    await logActivity(user, '${R.singular}', id, 'updated', rows.length ? \`working hours: \${rows.length}\` : 'working hours: default')
    return c.json({ ok: true })
  })
${daysOffRoutes(N)}
${
  S
    ? `  // Which ${words(S.table)} one ${rS} does (null = all of them, nothing set); PUT (admins) replaces the list, [] = all again
  .get('/${S.table}/:${rk}', async (c) => {
    const id = Number(c.req.param('${rk}'))
    await assertWorksOn(c.get('user'), id)
    const rows = await db.select({ id: ${LINK}.${sk} }).from(${LINK}).where(eq(${LINK}.${rk}, id))
    return c.json({ ${sk}s: rows.length ? rows.map((r) => r.id) : null })
  })
  .put('/${S.table}/:${rk}', requireRole('admin'), body(z.object({ ${sk}s: z.array(z.number().int()).max(1000) })), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('${rk}'))
    await assertWorksOn(user, id)
    const known = new Set((await db.select({ id: ${S.table}.id }).from(${S.table})).map((s) => s.id))
    const ids = [...new Set(c.req.valid('json').${sk}s)].filter((s) => known.has(s))
    await db.transaction(async (tx) => {
      await tx.delete(${LINK}).where(eq(${LINK}.${rk}, id))
      if (ids.length) await tx.insert(${LINK}).values(ids.map((s) => ({ ${rk}: id, ${sk}: s })))
    })
    await logActivity(user, '${R.singular}', id, 'updated', \`${words(S.table)}: \${ids.length || 'all'}\`)
    return c.json({ ok: true, ${sk}s: ids.length ? ids : null })
  })
`
    : ''
}  .get('/:id', async (c) => c.json(shown(await bookingFor(c.get('user'), Number(c.req.param('id'))))))
  // Answers the booking and the client's private link (to send them; the e-mail goes by itself when clientEmail is set)
  .post('/', body(input), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
    await assertWorksOn(user, data.${rk})
    const row = await ${N.save}({ ...data, clientEmail: data.clientEmail || null, createdBy: user.id })
    const link = await issueLink(row.id)
    await sendConfirmation(row, link)
    await logActivity(user, '${N.b}', row.id, 'created', summary(row))
    return c.json({ ...shown(row), link })
  })
  // Move (${rk}${S ? `, ${sk}` : ''}, startsAt${cap ? ', seats' : ''}), edit the client, or cancel ({ status: 'cancelled' }); a move onto taken time answers 409
  .patch('/:id', body(input.partial().extend({ status: z.enum(${N.STATUS}).optional() })), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const before = await bookingFor(user, id)
    const data = c.req.valid('json')
    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })
    if (data.${rk} !== undefined) await assertWorksOn(user, data.${rk})
    // Only a new time, ${rS}${S ? `, ${words(S.singular)}` : ''}${cap ? ', seats' : ''} or a return to 'booked' is checked against the other bookings.
    const moved = data.startsAt !== undefined || data.${rk} !== undefined || ${S ? `data.${sk} !== undefined || ` : ''}${cap ? 'data.seats !== undefined || ' : ''}data.status === 'booked'
    const changes = { ...data, ...(data.clientEmail !== undefined ? { clientEmail: data.clientEmail || null } : {}) }
    const row = moved ? await ${N.save}({ ...before, ...changes }, { id }) : (await db.update(${B}).set(changes).where(eq(${B}.id, id)).returning())[0]
    if (!row) notFound('booking')
    await logActivity(user, '${N.b}', id, 'updated', summary(row) + (row.status !== before.status ? \` → \${row.status}\` : ''))
    return c.json(shown(row))
  })
  .delete('/:id', async (c) => {
    const user = c.get('user')
    const row = await bookingFor(user, Number(c.req.param('id')))
    await db.delete(${B}).where(eq(${B}.id, row.id))
    await logActivity(user, '${N.b}', row.id, 'deleted', summary(row))
    return c.json({ ok: true })
  })
`
}

// ---------------------------------------------------------------------------- app/api/<path>.ts (public)

/** The routes of the client's private link: GET it, cancel it (both modes); move is mode-specific. */
export function visitRoutes(N, moveRoute) {
  const { B } = N
  return `  // The client's own booking, by the private link /#/${N.path}/visit/<token>: see it, cancel it, move it
  .get('/visit/:token', rateLimit({ max: 60, windowSec: 600 }), async (c) => c.json(visitOf(await byLink(c.req.param('token')))))
  .post('/visit/:token/cancel', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
    const row = await byLink(c.req.param('token'))
    if (row.startsAt <= new Date()) throw new HTTPException(409, { message: 'this booking has already started' })
    const [done] = await db.update(${B}).set({ status: 'cancelled' }).where(eq(${B}.id, row.id)).returning()
    return c.json(visitOf(done ?? row))
  })
${moveRoute}`
}

function publicApi(N) {
  const { R, S, cap } = N
  const rk = R.key
  const sk = S?.key
  const minutes = S ? `await minutesOf(q.${sk})` : 'SLOT_MINUTES'
  const capacity = (id) => (cap ? `capacity: await capacityOf(${id}${S ? `, q.${sk}` : ''}), ` : '')
  const helpers = ['DAYS_AHEAD', 'anyFreeSlots', `assert${pascal(R.singular)}`, 'byLink', ...(cap ? ['capacityOf'] : []), N.free, 'issueLink', ...(S ? ['minutesOf', `${S.table}Of`] : ['SLOT_MINUTES']), N.save, 'sendConfirmation']
  const move = `  .post('/visit/:token/move', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ startsAt: z.coerce.date() })), async (c) => {
    const row = await byLink(c.req.param('token'))
    if (row.status === 'cancelled' || row.startsAt <= new Date()) throw new HTTPException(409, { message: 'this booking can no longer be moved' })
    const moved = await ${N.save}({ ...row, startsAt: c.req.valid('json').startsAt }, { onlyFreeSlots: true, id: row.id })
    return c.json(visitOf(moved ?? row))
  })
`
  return `// crmrails:public — the booking page /#/${N.path}: a visitor picks ${S ? `${N.aS}, ` : ''}${N.aR} (or anyone free) and a free time, and gets a
// private link to cancel or move it. Generated by \`crmrails add booking\`. Visitors read ${R.table}.${R.label}${S ? ` and ${S.table}.${S.label}` : ''} (marked
// crmrails:public-read in app/db) and free start times — never other clients' bookings. Every write is rate-limited; a filled
// "website" field is a bot (ok, nothing stored). Rules: app/api/${N.helper}.ts.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${[N.B, R.table, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { rateLimit } from './_guard'
import { appLink, newToken } from './_signin'
import { body, query } from './_validate'
import { addDays, localDate, localTime } from './_zone'
import { ${helpers.join(', ')} } from './${N.helper}'

const visit = z.object({
  ${rk}: z.number().int().optional(), // left out: anyone free
${S ? `  ${sk}: z.number().int(),\n` : ''}${cap ? '  seats: z.number().int().min(1).max(100000).optional(),\n' : ''}  startsAt: z.coerce.date(),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().min(3).max(50),
  email: z.union([z.literal(''), z.email().max(200)]).optional(),
  note: z.string().trim().max(2000).optional(),
  website: z.string().optional(), // honeypot: hidden in the page, only bots fill it
})

/** Today and the last day a visitor may pick, local to APP_TZ. */
function bookable() {
  const today = localDate(new Date())
  return { today, last: addDays(today, DAYS_AHEAD) }
}

/** What the client sees of their own booking: the time and what they booked, not who else is booked. */
function visitOf(row: typeof ${N.B}.$inferSelect) {
  return { status: row.status, startsAt: row.startsAt.toISOString(), date: localDate(row.startsAt), time: localTime(row.startsAt), endTime: localTime(row.endsAt), ${rk}: row.${rk}${S ? `, ${sk}: row.${sk}` : ''}${cap ? ', seats: row.seats' : ''}, name: row.clientName }
}

export const ${N.publicRouter} = new Hono()
  .get('/options', async (c) => {
    const people = await db
      .select({ id: ${R.table}.id, name: ${R.table}.${R.label} })
      .from(${R.table})
      .orderBy(asc(${R.table}.id))
    return c.json({
      ...bookable(),
      ${R.table}: ${S ? `await Promise.all(people.map(async (r) => ({ ...r, ${sk}s: await ${S.table}Of(r.id) }))), // null = does every ${words(S.singular)}` : 'people,'}
${S ? `      ${S.table}: await db.select({ id: ${S.table}.id, name: ${S.table}.${S.label}, minutes: ${S.table}.${S.minutes} }).from(${S.table}).orderBy(asc(${S.table}.id)),\n` : ''}    })
  })
  // Free start times only: { date, slots: [{ startsAt, time${cap ? ', left' : ''} }] }; without ${rk}, the times of anyone free
  .get(
    '/slots',
    rateLimit({ max: 300, windowSec: 600 }),
    query(z.object({ date: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/), ${rk}: z.coerce.number().int().optional()${S ? `, ${sk}: z.coerce.number().int()` : ''}${cap ? ', seats: z.coerce.number().int().min(1).optional()' : ''} })),
    async (c) => {
      const q = c.req.valid('query')
      const { today, last } = bookable()
      const minutes = ${minutes}
      if (q.date < today || q.date > last) return c.json({ date: q.date, slots: [] })
      if (q.${rk} === undefined) return c.json({ date: q.date, slots: await anyFreeSlots(q.date${S ? `, q.${sk}` : ''}${cap ? ', q.seats' : ''}) })
      await assert${pascal(R.singular)}(q.${rk})
${S ? `      if (!((await ${S.table}Of(q.${rk}))?.includes(q.${sk}) ?? true)) return c.json({ date: q.date, slots: [] })\n` : ''}      return c.json({ date: q.date, slots: await ${N.free}(q.${rk}, q.date, minutes${cap ? `, { ${capacity(`q.${rk}`)}seats: q.seats }` : ''}) })
    },
  )
  .post('/', rateLimit({ max: 5, windowSec: 600 }), body(visit), async (c) => {
    const { website, name, phone, email, note, ...when } = c.req.valid('json')
    const answer = { ok: true, date: localDate(when.startsAt), time: localTime(when.startsAt) }
    if (website) return c.json({ ...answer, link: appLink(\`/${N.path}/visit/\${newToken().token}\`) }) // a bot: the same answer, nothing stored
    const row = await ${N.save}({ ...when, clientName: name, clientPhone: phone, clientEmail: email || null, note: note || null, createdBy: null }, { onlyFreeSlots: true })
    const link = await issueLink(row.id)
    await sendConfirmation(row, link)
    return c.json({ ...answer, link })
  })
${visitRoutes(N, move)}`
}

// ---------------------------------------------------------------------------- pages

/** The days-off part of the staff hours card (both modes): the list from today on, add a date, remove one. */
export function daysOffUi() {
  return `        <div>
          <strong>{t('Days off')}</strong>
          <div className="cr-row">
            {off.map((d) => (
              <Button key={d} type="button" variant="secondary" onClick={() => setOff(off.filter((x) => x !== d))}>
                {d} ×
              </Button>
            ))}
            <Input type="date" value={newOff} onChange={(e) => setNewOff(e.target.value)} />
            <Button
              type="button"
              variant="secondary"
              disabled={!newOff}
              onClick={() => {
                setOff([...new Set([...off, newOff])].sort())
                setNewOff('')
              }}
            >
              {t('Add day off')}
            </Button>
          </div>
        </div>`
}

function schedulePage(N) {
  const { R, S, B, cap } = N
  const rk = R.key
  const sk = S?.key
  const rList = `d?.${R.table} ?? []`
  const emptyKeys = [`${rk}: ''`, `startsAt: ''`, ...(S ? [`${sk}: ''`] : []), ...(cap ? [`seats: '1'`] : []), `clientName: ''`, `clientPhone: ''`, `clientEmail: ''`, `note: ''`]
  const badge = S ? `\n          {' '}\n          <Badge>{(d?.${S.table} ?? []).find((s) => s.id === a.${sk})?.name ?? ''}</Badge>` : ''
  const cell = cap
    ? `  const cell = (row: Row, index: number, ${rk}: number) => {
    const value = row.cells[index]
    if (value === null) return <span className="cr-muted">—</span>
    const starting = value.flatMap((id) => {
      const a = byId.get(id)
      return a && a.startsAt === row.id ? [a] : []
    })
    return (
      <div className="cr-col" style={{ gap: 'var(--space-1)', padding: '4px 0' }}>
        {starting.map((a) => (
          <div key={a.id} className="cr-booked">
            <strong>
              {a.time}–{a.endTime}
            </strong>{' '}
            {a.clientName} <span className="cr-muted">{a.clientPhone}</span> <Badge>{t('{n} seats', { n: a.seats })}</Badge>${badge}
            <Button type="button" variant="ghost" size="sm" onClick={() => cancel.run(a.id)}>
              {t('Cancel')}
            </Button>
          </div>
        ))}
        {value.length > starting.length && <span className="cr-muted">│ </span>}
        <Button type="button" variant="ghost" size="sm" icon="plus" aria-label={t('Book this time')} onClick={() => pick(String(${rk}), row.id)} />
      </div>
    )
  }`
    : `  const cell = (row: Row, index: number, ${rk}: number) => {
    const value = row.cells[index]
    if (value === null) return <span className="cr-muted">—</span>
    if (value === 'free') {
      return <Button type="button" variant="ghost" size="sm" icon="plus" aria-label={t('Book this time')} onClick={() => pick(String(${rk}), row.id)} />
    }
    const a = byId.get(value)
    if (!a || a.startsAt !== row.id) return <span className="cr-muted">│</span>
    return (
      <div className="cr-booked">
        <strong>
          {a.time}–{a.endTime}
        </strong>{' '}
        {a.clientName} <span className="cr-muted">{a.clientPhone}</span>${badge}
        {a.note && <div className="cr-muted">{a.note}</div>}
        <Button type="button" variant="ghost" size="sm" onClick={() => cancel.run(a.id)}>
          {t('Cancel')}
        </Button>
      </div>
    )
  }`
  const freeCell = cap ? `Array.isArray(r.cells[column(Number(form.${rk}))])` : `r.cells[column(Number(form.${rk}))] === 'free'`
  return `// Schedule of ${words(B)}: one local day (APP_TZ), a column per ${words(R.singular)}. Generated by \`crmrails add booking\`;
// endpoints in app/api/${B}.ts, rules in app/api/${N.helper}.ts. Admins (and each ${words(R.singular)} for themself) set hours and days off here.
import { useState, type FormEvent } from 'react'
import { useUser } from '../App'
import { client, call } from '../api'
import { ${S || cap ? 'Badge, ' : ''}Button, Card, ErrorText, Field, Icon, Input, PageHeader, Select, SummaryCard, Table, toast, useAction, useQuery } from '../kit'
import { LOCALE, t } from '../../i18n'

const empty = { ${emptyKeys.join(', ')} }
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
  const [link, setLink] = useState('')
  const add = useAction(async () => {
    const f = form
    const r = await call(
      client.api.${B}.$post({
        json: { ${rk}: Number(f.${rk}), ${S ? `${sk}: Number(f.${sk}), ` : ''}${cap ? 'seats: Number(f.seats), ' : ''}startsAt: f.startsAt, clientName: f.clientName, clientPhone: f.clientPhone, clientEmail: f.clientEmail || null, note: f.note || null },
      }),
    )
    setLink(r.link)
    setForm(empty)
    toast(t('Added: {name}', { name: f.clientName }))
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
  /** "+" in the grid: the time goes into the form, which comes into view with the client's name to fill in. */
  const pick = (who: string, at: string) => {
    setForm({ ...form, ${rk}: who, startsAt: at })
    requestAnimationFrame(() => {
      const box = document.getElementById('book')
      box?.scrollIntoView({ block: 'start' })
      box?.querySelector<HTMLElement>('input[name="clientName"]')?.focus({ preventScroll: true })
    })
  }

  const d = day.data
  const current = d?.date ?? date
  const byId = new Map((d?.${B} ?? []).map((a) => [a.id, a]))
  type Row = NonNullable<typeof d>['rows'][number]
  const column = (${rk}: number) => (${rList}).findIndex((p) => p.id === ${rk})
${cell}

  return (
    <div className="cr-stack">
      <PageHeader
        title={t('Schedule')}
        description={d && t('Times in {tz}', { tz: d.tz })}
        actions={
          <>
            <Button type="button" variant="secondary" aria-label={t('Previous day')} onClick={() => setDate(plusDays(current, -1))}>
              <Icon name="chevron-left" />
            </Button>
            <Input type="date" value={current} onChange={(e) => setDate(e.target.value)} aria-label={t('Day')} style={{ width: 'auto' }} />
            <Button type="button" variant="secondary" aria-label={t('Next day')} onClick={() => setDate(plusDays(current, 1))}>
              <Icon name="chevron-right" />
            </Button>
          </>
        }
      />
      <ErrorText error={day.error ?? cancel.error} />
      <div className="cr-sched-table">
        <Table
          rows={d?.rows}
          empty={t('Nobody works this day')}
          columns={[{ key: 'time', title: t('Time'), render: (r: Row) => r.time }, ...(${rList}).map((p, i) => ({ key: String(p.id), title: String(p.name ?? '#' + p.id), render: (r: Row) => cell(r, i, p.id) }))]}
        />
      </div>
      <section id="book" className="cr-anchor">
      <Card title={t('New booking')}>
        <form onSubmit={submit} className="cr-form-grid">
          <Field label={${tr(R.title)}} required>
            <Select value={form.${rk}} onChange={set('${rk}')} required options={[{ value: '', label: '—' }, ...(${rList}).map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) }))]} />
          </Field>
          <Field label={t('Time')} required>
            <Select
              value={form.startsAt}
              onChange={set('startsAt')}
              required
              options={[{ value: '', label: '—' }, ...(d?.rows ?? []).filter((r) => form.${rk} && ${freeCell}).map((r) => ({ value: r.id, label: r.time }))]}
            />
          </Field>
${
  S
    ? `          <Field label={${tr(S.title)}} required>
            <Select value={form.${sk}} onChange={set('${sk}')} required options={[{ value: '', label: '—' }, ...(d?.${S.table} ?? []).map((s) => ({ value: s.id, label: \`\${s.name} · \${t('{n} min', { n: s.minutes })}\` }))]} />
          </Field>
`
    : ''
}${
    cap
      ? `          <Field label={t('Seats')} required>
            <Input type="number" min={1} value={form.seats} onChange={set('seats')} required />
          </Field>
`
      : ''
  }          <Field label={t('Client')} required>
            <Input name="clientName" value={form.clientName} onChange={set('clientName')} required />
          </Field>
          <Field label={t('Phone')} required>
            <Input value={form.clientPhone} onChange={set('clientPhone')} required />
          </Field>
          <Field label={t('E-mail')}>
            <Input type="email" value={form.clientEmail} onChange={set('clientEmail')} />
          </Field>
          <Field label={t('Note')}>
            <Input value={form.note} onChange={set('note')} />
          </Field>
          <ErrorText error={add.error} />
          <Button icon="plus" busy={add.busy}>{t('Book')}</Button>
        </form>
        {link && (
          <p className="cr-muted">
            {t('The client can cancel or move it with this link:')} <a href={link}>{link}</a>
          </p>
        )}
      </Card>
      </section>
      {(me.role === 'admin' || !!d?.mine) && <Hours ${R.table}={${rList}} admin={me.role === 'admin'}${S ? ` ${S.table}={d?.${S.table} ?? []}` : ''} />}
    </div>
  )
}

/** The home page's card (app/ui/pages/Home.tsx): bookings today and in the next 7 days (${N.aR} linked to an account: their own). */
export function ${N.BP}Home() {
  const days = useQuery(async () => {
    const today = await call(client.api.${B}.$get({ query: {} }))
    const next = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => call(client.api.${B}.$get({ query: { date: plusDays(today.date, n) } }))))
    const booked = (d: typeof today) => d.${B}.filter((b) => b.status !== 'cancelled').length
    return { today: booked(today), week: [today, ...next].reduce((sum, d) => sum + booked(d), 0) }
  })
  return (
    <SummaryCard
      title={${tr(pascal(words(B)))}}
      icon="calendar"
      error={days.error}
      items={[
        { label: t('Today'), value: days.data?.today, href: '#/${B}' },
        { label: t('Next 7 days'), value: days.data?.week, href: '#/${B}' },
      ]}
    />
  )
}

/** Working hours and days off of one ${words(R.singular)}${S ? `, and (admins) which ${words(S.table)} they do` : ''}. A closing time before the opening one runs past midnight. */
function Hours({ ${R.table}, admin${S ? `, ${S.table}` : ''} }: { ${R.table}: { id: number; name: string | null }[]; admin: boolean${S ? `; ${S.table}: { id: number; name: string | null }[]` : ''} }) {
  const [id, setId] = useState(${R.table}.length === 1 ? String(${R.table}[0].id) : '')
  const [rows, setRows] = useState<{ weekday: number; opens: string; closes: string }[]>([])
  const [off, setOff] = useState<string[]>([])
  const [newOff, setNewOff] = useState('')
${S ? '  const [does, setDoes] = useState<number[] | null>(null)\n' : ''}  const hours = useQuery(async () => {
    if (!id) return null
    const param = { ${rk}: id }
    const r = await call(client.api.${B}.hours[':${rk}'].$get({ param }))
    setRows(r.hours)
    setOff((await call(client.api.${B}['days-off'][':${rk}'].$get({ param }))).dates)
${S ? `    setDoes((await call(client.api.${B}.${S.table}[':${rk}'].$get({ param }))).${sk}s)\n` : ''}    return r
  }, [id])
  const save = useAction(async () => {
    const param = { ${rk}: id }
    await call(client.api.${B}.hours[':${rk}'].$put({ param, json: { hours: rows } }))
    await call(client.api.${B}['days-off'][':${rk}'].$put({ param, json: { dates: off } }))
${S ? `    if (admin) await call(client.api.${B}.${S.table}[':${rk}'].$put({ param, json: { ${sk}s: does ?? [] } }))\n` : ''}    hours.reload()
  })
  const change = (i: number, k: 'weekday' | 'opens' | 'closes', value: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: k === 'weekday' ? Number(value) : value } : r)))
${
  S
    ? `  // Nothing ticked is the same as everything: a ${words(R.singular)} with no ${words(S.table)} set does all of them.
  const toggle = (sid: number) => {
    const now = does ?? ${S.table}.map((s) => s.id)
    const next = now.includes(sid) ? now.filter((x) => x !== sid) : [...now, sid]
    setDoes(next.length === ${S.table}.length ? null : next)
  }
`
    : ''
}  return (
    <Card title={admin ? t('Working hours') : t('My hours')}>
      <div className="cr-stack">
        <Select value={id} onChange={(e) => setId(e.target.value)} options={[{ value: '', label: '—' }, ...${R.table}.map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) }))]} />
        {hours.data && !hours.data.own && <p className="cr-muted">{t('The default week. Saving makes it its own.')}</p>}
        {id &&
          rows.map((r, i) => (
            <div className="cr-row" key={i}>
              <Select value={r.weekday} onChange={(e) => change(i, 'weekday', e.target.value)} options={WEEK.map((w) => ({ value: w, label: dayName(w) }))} />
              <Input type="time" value={r.opens} onChange={(e) => change(i, 'opens', e.target.value)} required />
              <Input type="time" value={r.closes} onChange={(e) => change(i, 'closes', e.target.value)} required />
              <Button type="button" variant="secondary" onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                ×
              </Button>
            </div>
          ))}
        {id && (
          <Button type="button" variant="secondary" onClick={() => setRows([...rows, { weekday: 1, opens: '09:00', closes: '18:00' }])}>
            {t('Add hours')}
          </Button>
        )}
        {id && (
${daysOffUi()}
        )}
${
  S
    ? `        {id && admin && (
          <div className="cr-row">
            {${S.table}.map((s) => (
              <label key={s.id}>
                <input type="checkbox" checked={does === null || does.includes(s.id)} onChange={() => toggle(s.id)} /> {String(s.name ?? '#' + s.id)}
              </label>
            ))}
          </div>
        )}
`
    : ''
}        <ErrorText error={hours.error ?? save.error} />
        {id && (
          <Button type="button" disabled={save.busy} onClick={() => save.run()}>
            {t('Save')}
          </Button>
        )}
      </div>
    </Card>
  )
}
`
}

function publicPage(N, title) {
  const { R, S, cap } = N
  const rk = R.key
  const sk = S?.key
  const pick = `{ ${S ? `${sk}: '', ` : ''}${rk}: '', date: '' }`
  const deps = [...(S ? [`pick.${sk}`] : []), `pick.${rk}`, 'pick.date', ...(cap ? ['seats'] : [])]
  const query = `{ date: pick.date, ${S ? `${sk}: pick.${sk}, ` : ''}...(pick.${rk} ? { ${rk}: pick.${rk} } : {})${cap ? ', seats' : ''} }`
  return `// Public page /#/${N.path}: a visitor picks ${S ? `${N.aS}, ` : ''}${N.aR} (or anyone free), a day and a free time, and gets a private link
// to cancel or move it. No sign-in, no navigation. Generated by \`crmrails add booking\`; the endpoints are app/api/${N.path}.ts.
// Times are the business's local time (APP_TZ).
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Alert, Button, Card, ErrorText, Field, Input, Select, SlotPicker, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const empty = { name: '', phone: '', email: '', note: '', website: '' }

export function ${N.Comp}() {
  const options = useQuery(() => call(${N.client}.options.$get()))
  const [pick, setPick] = useState(${pick})
${cap ? "  const [seats, setSeats] = useState('1')\n" : ''}  const [startsAt, setStartsAt] = useState('')
  const [form, setForm] = useState(empty)
  const [booked, setBooked] = useState<{ date: string; time: string; link: string } | null>(null)
  const ready = !!(${[...(S ? [`pick.${sk}`] : []), 'pick.date'].join(' && ')})
  const slots = useQuery(async () => (ready ? call(${N.client}.slots.$get({ query: ${query} })) : null), [${deps.join(', ')}])
  const send = useAction(async () => {
    const r = await call(${N.client}.$post({ json: { ...(pick.${rk} ? { ${rk}: Number(pick.${rk}) } : {}), ${S ? `${sk}: Number(pick.${sk}), ` : ''}${cap ? 'seats: Number(seats), ' : ''}startsAt, ...form } }))
    setBooked({ date: r.date, time: r.time, link: r.link })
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
      <div className="cr-narrow">
      <Card title={t('You are booked')}>
        <div className="cr-stack">
        <Alert tone="good" title={t('{date} at {time}. See you!', { date: booked.date, time: booked.time })}>
          {t('Keep this link to cancel or move your booking:')} <a href={booked.link}>{booked.link}</a>
        </Alert>
        <Button
          variant="secondary"
          onClick={() => {
            setBooked(null)
            setStartsAt('')
            setForm(empty)
            slots.reload()
          }}
        >
          {t('Book another time')}
        </Button>
        </div>
      </Card>
      </div>
    )
  }
  const o = options.data
  return (
    <div className="cr-narrow">
    <h1 className="cr-display">{${tr(title)}}</h1>
    <Card>
      <form onSubmit={submit} className="cr-form">
        <ErrorText error={options.error} />
${
  S
    ? `        <Field label={${tr(S.title)}}>
          <Select value={pick.${sk}} onChange={choose('${sk}')} required options={[{ value: '', label: '—' }, ...(o?.${S.table} ?? []).map((s) => ({ value: s.id, label: \`\${s.name} · \${t('{n} min', { n: s.minutes })}\` }))]} />
        </Field>
`
    : ''
}        <Field label={${tr(R.title)}}>
          <Select
            value={pick.${rk}}
            onChange={choose('${rk}')}
            options={[
              { value: '', label: t('Anyone free') },
              ...(o?.${R.table} ?? [])${S ? `.filter((p) => !pick.${sk} || (p.${sk}s?.includes(Number(pick.${sk})) ?? true))` : ''}.map((p) => ({ value: p.id, label: String(p.name ?? '#' + p.id) })),
            ]}
          />
        </Field>
${
  cap
    ? `        <Field label={t('Seats')}>
          <Input type="number" min={1} value={seats} onChange={(e) => setSeats(e.target.value)} required />
        </Field>
`
    : ''
}        <Field label={t('Day')}>
          <Input type="date" min={o?.today} max={o?.last} value={pick.date} onChange={choose('date')} required />
        </Field>
        {ready && (
          <div className="cr-field">
            <span className="cr-label">{t('Time')}</span>
            {slots.data?.slots.length ? (
              <SlotPicker value={startsAt} onPick={setStartsAt} slots={slots.data.slots.map((s) => ({ value: s.startsAt, label: ${cap ? "`${s.time} · ${t('{n} left', { n: s.left })}`" : 's.time'} }))} />
            ) : (
              <span className="cr-muted">{slots.loading ? t('Loading…') : t('No free time this day')}</span>
            )}
          </div>
        )}
        <Field label={t('Your name')}>
          <Input value={form.name} onChange={set('name')} required />
        </Field>
        <Field label={t('Phone')}>
          <Input type="tel" value={form.phone} onChange={set('phone')} required />
        </Field>
        <Field label={t('E-mail (for the confirmation)')}>
          <Input type="email" value={form.email} onChange={set('email')} />
        </Field>
        <Field label={t('Comment')}>
          <Input value={form.note} onChange={set('note')} />
        </Field>
        {/* Honeypot: invisible to people; bots fill it and are ignored. */}
        <input name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" style={{ position: 'absolute', left: '-9999px' }} aria-hidden="true" />
        <ErrorText error={send.error} />
        <Button size="lg" busy={send.busy} disabled={!startsAt}>
          {t('Book')}
        </Button>
      </form>
    </Card>
    </div>
  )
}
`
}

function visitPage(N) {
  const { R, S, cap } = N
  const rk = R.key
  const sk = S?.key
  const items = [
    `{ label: t('Day'), value: v.date }`,
    `{ label: t('Time'), value: \`\${v.time}–\${v.endTime}\` }`,
    `{ label: ${tr(R.title)}, value: o?.${R.table}.find((p) => p.id === v.${rk})?.name ?? '' }`,
    ...(S ? [`{ label: ${tr(S.title)}, value: o?.${S.table}.find((s) => s.id === v.${sk})?.name ?? '' }`] : []),
    ...(cap ? [`{ label: t('Seats'), value: v.seats }`] : []),
    `{ label: t('Status'), value: t(v.status) }`,
  ]
  const query = `{ date, ${rk}: String(v.${rk})${S ? `, ${sk}: String(v.${sk})` : ''}${cap ? ', seats: String(v.seats)' : ''} }`
  return `// /#/${N.path}/visit/<token>: the client's own booking, opened from the private link (the booking answer and the e-mail).
// They see it, cancel it, or move it to another free time. Generated by \`crmrails add booking\`; endpoints in app/api/${N.path}.ts.
import { useState } from 'react'
import { useParams } from '../App'
import { client, call } from '../api'
import { Button, Card, ConfirmButton, DetailList, ErrorText, Field, Input, Skeleton, SlotPicker, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

export function ${N.Visit}() {
  const { token } = useParams<{ token: string }>()
  const visit = useQuery(() => call(${N.client}.visit[':token'].$get({ param: { token } })), [token])
  const options = useQuery(() => call(${N.client}.options.$get()))
  const [date, setDate] = useState('')
  const [startsAt, setStartsAt] = useState('')
  const v = visit.data
  const slots = useQuery(async () => (v && date ? call(${N.client}.slots.$get({ query: ${query} })) : null), [date, v?.startsAt])
  const cancel = useAction(async () => {
    await call(${N.client}.visit[':token'].cancel.$post({ param: { token } }))
    visit.reload()
  })
  const move = useAction(async () => {
    await call(${N.client}.visit[':token'].move.$post({ param: { token }, json: { startsAt } }))
    setDate('')
    setStartsAt('')
    visit.reload()
  })
  const o = options.data
  if (!v) {
    return (
      <Card title={t('Your booking')}>
        <ErrorText error={visit.error} />
        {visit.loading && <Skeleton />}
      </Card>
    )
  }
  const open = v.status !== 'cancelled' && new Date(v.startsAt) > new Date()
  return (
    <div className="cr-narrow">
    <Card title={t('Your booking')}>
      <div className="cr-stack">
        <DetailList
          items={[
            ${items.join(',\n            ')},
          ]}
        />
        {open && (
          <>
            <ConfirmButton title={t('Cancel the booking?')} text={t('The time becomes free for others.')} confirm={t('Cancel the booking')} disabled={cancel.busy} onConfirm={() => cancel.run()}>
              {t('Cancel the booking')}
            </ConfirmButton>
            <Field label={t('Move to another day')}>
              <Input type="date" min={o?.today} max={o?.last} value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            {date &&
              (slots.data?.slots.length ? (
                <SlotPicker value={startsAt} onPick={setStartsAt} slots={slots.data.slots.map((s) => ({ value: s.startsAt, label: s.time }))} />
              ) : (
                <span className="cr-muted">{slots.loading ? t('Loading…') : t('No free time this day')}</span>
              ))}
            <Button type="button" busy={move.busy} disabled={!startsAt} onClick={() => move.run()}>
              {t('Move')}
            </Button>
          </>
        )}
        <ErrorText error={cancel.error ?? move.error} />
      </div>
    </Card>
    </div>
  )
}
`
}

// ---------------------------------------------------------------------------- app/test/<plural>.test.ts

function testFile(N) {
  const { R, S, B, cap } = N
  const rk = R.key
  const sk = S?.key
  const ids = `${rk}: s.${rk}${S ? `, ${sk}: s.${sk}` : ''}`
  const q = `${rk}=\${s.${rk}}${S ? `&${sk}=\${s.${sk}}` : ''}`
  // The seats a test resource (or service) has: CAPACITY, or the value the test writes into the seats field.
  const capR = cap?.on === 'R' ? `, ${cap.key}: CAP` : ''
  const capS = cap?.on === 'S' ? `, ${cap.key}: CAP` : ''
  const rS = words(R.singular)
  const L = []
  L.push(`// ${pascal(words(B))}: tests written by \`crmrails add booking\`. crmrails check runs them.
// The rules: no double booking (two visitors racing for the last ${cap ? 'seat' : 'slot'}), the public slots route shows free times only, working
// hours past midnight in APP_TZ, days off, the client's private link${S ? `,\n// which ${words(S.table)} each ${rS} does and "anyone free"` : ''}${N.userKey ? `,\n// ${an(rS)} who signs in sees only their own schedule` : ''}.
// Add the business's own rules here.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${['mailOutbox', R.table, ...(S ? [S.table] : [])].join(', ')} } from '../db/schema'
import { ${cap?.n ? 'CAPACITY, ' : ''}SLOT_MINUTES } from '../api/${N.helper}'
import { addDays, localDate } from '../api/_zone'
import { anon, as, seed } from './harness'

const url = '/${N.path}'
/** Length of a visit in these tests: ${S ? 'a service of two slots' : 'one slot'}. */
const LEN = ${S ? '2 * SLOT_MINUTES' : 'SLOT_MINUTES'}
${cap ? `/** Seats at one time in these tests. */\nconst CAP = ${cap.n ? 'CAPACITY' : '3'}\n` : ''}const later = (days: number) => addDays(localDate(new Date()), days)
const hhmm = (m: number) => \`\${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:\${String(m % 60).padStart(2, '0')}\`
const everyDay = (opens: string, closes: string) => [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens, closes }))

/** ${an(rS).replace(/^a/, 'A')} who works every day \${opens}-\${closes}${S ? ', and a service of LEN minutes' : ''}. */
async function setup(opens = '10:00', closes = '20:00') {
  const admin = as('admin')
  const ${rk} = seed(${R.table}${capR ? `, { ${capR.slice(2)} }` : ''}).id
${S ? `  const ${sk} = seed(${S.table}, { ${S.minutes}: LEN${capS} }).id\n` : ''}  expect((await admin.request('PUT', \`/${B}/hours/\${${rk}}\`, { hours: everyDay(opens, closes) })).status).toBe(200)
  return { admin, ${rk}${S ? `, ${sk}` : ''} }
}
type Setup = Awaited<ReturnType<typeof setup>>
const slotsOf = async (s: Setup, date: string) => (await anon().request('GET', \`\${url}/slots?date=\${date}&${q}\`)).body
const visitor = (s: Setup, startsAt: string, name = 'Visitor') => ({ ${ids}, startsAt, name, phone: '+1 555 0100' })
`)
  if (cap) {
    L.push(`test('seats: bookings come until the seats are taken; two visitors race for the last seat: one gets it, the other 409', async () => {
  const s = await setup()
  const date = later(3)
  const first = (await slotsOf(s, date)).slots[0]
  expect(first.left).toBe(CAP)
  if (CAP > 1) expect((await anon().request('POST', url, { ...visitor(s, first.startsAt, 'Group'), seats: CAP - 1 })).status).toBe(200)
  expect((await slotsOf(s, date)).slots[0]).toEqual({ ...first, left: 1 })
  const answers = await Promise.all([anon().request('POST', url, visitor(s, first.startsAt, 'Ann')), anon().request('POST', url, visitor(s, first.startsAt, 'Bob'))])
  expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
  expect((await slotsOf(s, date)).slots.some((x: { startsAt: string }) => x.startsAt === first.startsAt)).toBe(false)
  // Staff cannot overbook either; a visit that overlaps the full time is refused too.
  const inside = new Date(new Date(first.startsAt).getTime() + (LEN - 1) * 60_000).toISOString()
  expect((await s.admin.request('POST', '/${B}', { ${ids}, startsAt: inside, clientName: 'Walk-in', clientPhone: '100' })).status).toBe(409)
  expect((await anon().request('POST', url, { ...visitor(s, first.startsAt), seats: CAP + 1 })).status).toBe(409)
})
`)
  } else {
    L.push(`test('two visitors race for one slot: one gets it, the other 409; overlapping times are refused too', async () => {
  const s = await setup()
  const date = later(3)
  const first = (await slotsOf(s, date)).slots[0]
  const answers = await Promise.all([anon().request('POST', url, visitor(s, first.startsAt, 'Ann')), anon().request('POST', url, visitor(s, first.startsAt, 'Bob'))])
  expect(answers.map((a) => a.status).sort()).toEqual([200, 409])
  const inside = new Date(new Date(first.startsAt).getTime() + (LEN - 1) * 60_000).toISOString()
  const staff = await s.admin.request('POST', '/${B}', { ${ids}, startsAt: inside, clientName: 'Walk-in', clientPhone: '100' })
  expect(staff.status).toBe(409)
})
`)
  }
  L.push(`test('the public slots route returns free times only: no names, phones or booking ids', async () => {
  const s = await setup()
  const date = later(4)
  const before = (await slotsOf(s, date)).slots
  expect((await anon().request('POST', url, { ...visitor(s, before[0].startsAt, 'Secret Client'), phone: '+7 900 123-45-67' })).status).toBe(200)
  const after = await slotsOf(s, date)
  const text = JSON.stringify(after)
  expect(text).not.toContain('Secret')
  expect(text).not.toContain('123-45-67')
  expect(Object.keys(after).sort()).toEqual(['date', 'slots'])
  expect(after.slots.every((x: object) => Object.keys(x).sort().join() === '${cap ? 'left,startsAt,time' : 'startsAt,time'}')).toBe(true)
  ${cap ? `expect(after.slots[0]).toEqual({ ...before[0], left: CAP - 1 })` : 'expect(after.slots.length).toBe(before.length - LEN / SLOT_MINUTES)'}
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
    // A visit from 23:59 the evening before runs past midnight: ${cap ? 'the 00:00 slot has one seat less' : 'the 00:00 slot is gone'}.
    const late = await s.admin.request('POST', '/${B}', { ${ids}, startsAt: \`\${addDays(date, -1)}T14:59:00.000Z\`, clientName: 'Late', clientPhone: '100' })
    expect(late.status).toBe(200)
    ${cap ? 'expect((await slotsOf(s, date)).slots[0]).toEqual({ ...day[0], left: CAP - 1 })' : "expect((await slotsOf(s, date)).slots[0]?.time).not.toBe('00:00')"}
    // 02:00 is closing time: nobody books it.
    expect((await anon().request('POST', url, visitor(s, \`\${date}T17:00:00.000Z\`))).status).toBe(409)
  } finally {
    if (was === undefined) delete process.env.APP_TZ
    else process.env.APP_TZ = was
  }
})

test('staff see every ${rS} and the booking; managers cannot change hours; cancelling frees the time', async () => {
  const s = await setup()
  const date = later(6)
  const free = (await slotsOf(s, date)).slots[0]
  expect((await anon().request('POST', url, visitor(s, free.startsAt, 'Kate'))).status).toBe(200)
  const manager = as('manager')
  const day = (await manager.request('GET', \`/${B}?date=\${date}\`)).body
  const booking = day.${B}.find((a: { clientName: string }) => a.clientName === 'Kate')
  expect(day.${R.table}.some((p: { id: number }) => p.id === s.${rk})).toBe(true)
  expect(day.mine).toBeNull()
  expect(booking.createdBy).toBeNull()
  expect(booking.tokenHash).toBeUndefined()
  expect((await manager.request('PUT', \`/${B}/hours/\${s.${rk}}\`, { hours: [] })).status).toBe(403)
  expect((await manager.request('PATCH', \`/${B}/\${booking.id}\`, { status: 'cancelled' })).status).toBe(200)
  expect((await slotsOf(s, date)).slots[0]).toEqual(free)
})

test('a day off has no free times; an admin sets it, a manager gets 403', async () => {
  const s = await setup()
  const date = later(7)
  expect((await slotsOf(s, date)).slots.length).toBeGreaterThan(0)
  expect((await as('manager').request('PUT', \`/${B}/days-off/\${s.${rk}}\`, { dates: [date] })).status).toBe(403)
  expect((await s.admin.request('PUT', \`/${B}/days-off/\${s.${rk}}\`, { dates: [date] })).status).toBe(200)
  expect((await s.admin.request('GET', \`/${B}/days-off/\${s.${rk}}\`)).body.dates).toEqual([date])
  expect((await slotsOf(s, date)).slots).toEqual([])
  expect((await slotsOf(s, addDays(date, 1))).slots.length).toBeGreaterThan(0)
})

test('the client sees, moves and cancels their own booking by the private link, also from the e-mail; another token gets 404', async () => {
  const s = await setup()
  const date = later(8)
  const first = (await slotsOf(s, date)).slots[0]
  const email = \`client-\${crypto.randomUUID()}@example.test\`
  const sent = await anon().request('POST', url, { ...visitor(s, first.startsAt, 'Link Client'), email })
  expect(sent.status).toBe(200)
  const link: string = sent.body.link
  const token = link.split('/').pop()
  const mail = await db.select().from(mailOutbox).where(eq(mailOutbox.to, email))
  expect(mail.length).toBe(1)
  expect(mail[0].text).toContain(link)
  expect((await anon().request('GET', \`\${url}/visit/not-a-token\`)).status).toBe(404)
  expect((await anon().request('POST', \`\${url}/visit/not-a-token/cancel\`)).status).toBe(404)
  const seen = (await anon().request('GET', \`\${url}/visit/\${token}\`)).body
  expect(seen.startsAt).toBe(first.startsAt)
  expect(seen.status).toBe('booked')
  const target = (await slotsOf(s, date)).slots.at(-1)
  expect((await anon().request('POST', \`\${url}/visit/\${token}/move\`, { startsAt: target.startsAt })).status).toBe(200)
  expect((await anon().request('GET', \`\${url}/visit/\${token}\`)).body.startsAt).toBe(target.startsAt)
  expect((await slotsOf(s, date)).slots[0]).toEqual(first) // the old time is free again
  expect((await anon().request('POST', \`\${url}/visit/\${token}/cancel\`)).status).toBe(200)
  expect((await anon().request('GET', \`\${url}/visit/\${token}\`)).body.status).toBe('cancelled')
  expect((await slotsOf(s, date)).slots.at(-1)).toEqual(target)
  expect((await anon().request('POST', \`\${url}/visit/\${token}/move\`, { startsAt: first.startsAt })).status).toBe(409)
})

test('a bot that fills the hidden field gets ok and books nothing; one address is rate-limited', async () => {
  const s = await setup()
  const date = later(9)
  const free = (await slotsOf(s, date)).slots[0]
  expect((await anon().request('POST', url, { ...visitor(s, free.startsAt), website: 'spam.example' })).body.ok).toBe(true)
  expect((await slotsOf(s, date)).slots[0]).toEqual(free)
  let last = 0
  for (let i = 0; i < 6; i++) last = (await anon({ ip: '203.0.113.7' }).request('POST', url, { ...visitor(s, free.startsAt), website: 'x' })).status
  expect(last).toBe(429)
})
`)
  if (S) {
    L.push(`test('${N.aR} offers only the ${words(S.table)} set for them; "anyone free" books whoever is free${cap ? ' with the seats' : ''}', async () => {
  const s = await setup()
  const date = later(10)
  const other = seed(${S.table}, { ${S.minutes}: LEN${capS} }).id
  const second = seed(${R.table}${capR ? `, { ${capR.slice(2)} }` : ''}).id
  expect((await s.admin.request('PUT', \`/${B}/hours/\${second}\`, { hours: everyDay('10:00', '20:00') })).status).toBe(200)
  expect((await as('manager').request('PUT', \`/${B}/${S.table}/\${s.${rk}}\`, { ${sk}s: [s.${sk}] })).status).toBe(403)
  expect((await s.admin.request('PUT', \`/${B}/${S.table}/\${s.${rk}}\`, { ${sk}s: [s.${sk}] })).status).toBe(200)
  const options = (await anon().request('GET', \`\${url}/options\`)).body
  expect(options.${R.table}.find((p: { id: number }) => p.id === s.${rk}).${sk}s).toEqual([s.${sk}])
  expect(options.${R.table}.find((p: { id: number }) => p.id === second).${sk}s).toBeNull()
  // ${pascal(rS)} s.${rk} does not do \`other\`: no times, and a booking for it is refused.
  const otherSlots = (await anon().request('GET', \`\${url}/slots?date=\${date}&${rk}=\${s.${rk}}&${sk}=\${other}\`)).body.slots
  expect(otherSlots).toEqual([])
  const time = (await slotsOf(s, date)).slots[0].startsAt
  expect((await anon().request('POST', url, { ...visitor(s, time), ${sk}: other })).status).toBe(409)
  // Anyone free: two visitors at one time land on two ${words(R.table)}, both of whom do the service.
  const any = (await anon().request('GET', \`\${url}/slots?date=\${date}&${sk}=\${s.${sk}}\`)).body.slots.find((x: { startsAt: string }) => x.startsAt === time)
  expect(any).toBeTruthy()
  const book = (name: string) => anon().request('POST', url, { ${sk}: s.${sk}, startsAt: time, name, phone: '100'${cap ? ', seats: CAP' : ''} })
  expect((await book('Any One')).status).toBe(200)
  expect((await book('Any Two')).status).toBe(200)
  const day = (await s.admin.request('GET', \`/${B}?date=\${date}\`)).body.${B}.filter((a: { clientName: string }) => a.clientName.startsWith('Any '))
  expect(day.length).toBe(2)
  expect(day[0].${rk}).not.toBe(day[1].${rk})
  for (const a of day) expect(options.${R.table}.find((p: { id: number }) => p.id === a.${rk}).${sk}s?.includes(s.${sk}) ?? true).toBe(true)
})
`)
  }
  if (N.userKey) {
    L.push(`test('${an(rS)} who signs in sees only their own schedule and sets their own hours and days off', async () => {
  const s = await setup()
  const date = later(11)
  const me = as('manager')
  const mine = seed(${R.table}, { ${N.userKey}: me.user.id${capR} }).id
  expect((await me.request('PUT', \`/${B}/hours/\${mine}\`, { hours: everyDay('10:00', '20:00') })).status).toBe(200)
  expect((await me.request('PUT', \`/${B}/hours/\${s.${rk}}\`, { hours: [] })).status).toBe(403)
  const time = (await slotsOf(s, date)).slots[0].startsAt
  const theirs = (await s.admin.request('POST', '/${B}', { ${ids}, startsAt: time, clientName: 'Not Mine', clientPhone: '100' })).body
  const own = (await s.admin.request('POST', '/${B}', { ${rk}: mine, ${S ? `${sk}: s.${sk}, ` : ''}startsAt: time, clientName: 'Mine', clientPhone: '100' })).body
  expect(own.${rk}).toBe(mine)
  const day = (await me.request('GET', \`/${B}?date=\${date}\`)).body
  expect(day.mine).toEqual([mine])
  expect(day.${R.table}.map((p: { id: number }) => p.id)).toEqual([mine])
  expect(day.${B}.map((a: { id: number }) => a.id)).toEqual([own.id])
  expect((await me.request('GET', \`/${B}/\${theirs.id}\`)).status).toBe(404)
  expect((await me.request('PATCH', \`/${B}/\${theirs.id}\`, { status: 'cancelled' })).status).toBe(404)
  expect((await me.request('POST', '/${B}', { ${ids}, startsAt: time, clientName: 'Sneaky', clientPhone: '100' })).status).toBe(404)
  expect((await me.request('PUT', \`/${B}/days-off/\${mine}\`, { dates: [later(12)] })).status).toBe(200)
  expect((await me.request('PUT', \`/${B}/days-off/\${s.${rk}}\`, { dates: [later(12)] })).status).toBe(403)
  expect((await anon().request('GET', \`\${url}/slots?date=\${later(12)}&${rk}=\${mine}${S ? `&${sk}=\${s.${sk}}` : ''}\`)).body.slots).toEqual([])
})
`)
  }
  return L.join('\n')
}

// ---------------------------------------------------------------------------- Russian texts

export const RU = {
  'Book this time': 'Записать на это время',
  'Previous day': 'Предыдущий день',
  'Next day': 'Следующий день',
  'Cancel the booking?': 'Отменить запись?',
  'The time becomes free for others.': 'Это время освободится для других.',
  Schedule: 'Расписание',
  'Times in {tz}': 'Время: {tz}',
  'Nobody works this day': 'В этот день никто не работает',
  Time: 'Время',
  'New booking': 'Новая запись',
  Client: 'Клиент',
  Note: 'Заметка',
  Book: 'Записаться',
  'Working hours': 'Часы работы',
  'My hours': 'Мои часы',
  'The default week. Saving makes it its own.': 'Неделя по умолчанию; после сохранения она станет своей.',
  'Add hours': 'Добавить часы',
  'Days off': 'Выходные',
  'Add day off': 'Добавить выходной',
  '{n} min': '{n} мин',
  '{n} seats': 'мест: {n}',
  '{n} left': 'свободно: {n}',
  Seats: 'Места',
  'You are booked': 'Вы записаны',
  '{date} at {time}. See you!': '{date} в {time}. Ждём вас!',
  'Book another time': 'Записаться ещё раз',
  'Keep this link to cancel or move your booking:': 'Сохраните ссылку, по ней можно отменить или перенести запись:',
  'The client can cancel or move it with this link:': 'Клиент может отменить или перенести запись по ссылке:',
  Day: 'День',
  'No free time this day': 'В этот день нет свободного времени',
  'Your name': 'Ваше имя',
  'E-mail': 'E-mail',
  'E-mail (for the confirmation)': 'E-mail (для подтверждения)',
  Comment: 'Комментарий',
  'Anyone free': 'Любой свободный',
  'Book a visit': 'Записаться',
  'Your booking': 'Ваша запись',
  'Cancel the booking': 'Отменить запись',
  'Move to another day': 'Перенести на другой день',
  Move: 'Перенести',
  Status: 'Статус',
  'Your booking: {when}': 'Ваша запись: {when}',
  'To cancel or move it, open this link: {link}': 'Чтобы отменить или перенести её, откройте ссылку: {link}',
  booking: 'запись',
  'this time is not free': 'Это время не свободно',
  'this time is already taken': 'Это время уже занято',
  'not enough seats left at this time': 'На это время не хватает мест',
  'nobody is free at this time': 'На это время никто не свободен',
  'this one does not do the chosen service': 'Здесь не оказывают выбранную услугу',
  'only an admin or the person themself changes this schedule': 'Это расписание меняет только администратор или сам сотрудник',
  'this booking has already started': 'Запись уже началась',
  'this booking can no longer be moved': 'Эту запись уже нельзя перенести',
  cancelled: 'отменена',
  booked: 'записан',
}

/** The texts of this booking in the app's language; names made from the tables get a TODO, like add entity does. */
function addBookingTexts(root, N, title, given) {
  const names = [pascal(words(N.B)), words(N.b), words(N.R.singular), N.R.title, ...(N.S ? [N.S.title, words(N.S.singular)] : [])]
  addTexts(root, { known: { ...RU, ...(N.days ? DAYS_RU : {}), ...Object.fromEntries(['Added: {name}', 'Today', 'Next 7 days'].map((k) => [k, null])) }, own: given ? [title] : [], names: given ? names : [title, ...names] })
}
