// crmrails add classes <plural> [--capacity <n>|<field>] [--teacher <table>|ref:users] [--repeat weekly] [--waitlist] [--public] [--path schedule]
//   [--title <label>] [--accounts <kind>]
// Group classes on a timetable with seats: "Tuesday 18:00 Vinyasa, 12 places", a climbing course, a dance level. A class (one
// session) has a start, an end, a capacity and an optional teacher; weekly series make the sessions ahead (each one editable);
// people take places in one IMMEDIATE transaction (409 when full, one place per person and class), an optional waitlist moves
// up when someone cancels; a public schedule with places left and a form (name, e-mail; rate-limited, honeypot) that answers a
// private cancel link; attendance for a whole class at once; accounts (crmrails add accounts) book for their own record.
// A teacher (a staff user, or a row of a --shared table linked to one) sees and changes only their own classes.
// Recorded in crmrails.json ("classes") for crmrails try and the route probe. The pages are in classes-pages.mjs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { awaitHelpers } from '../lib/awaits.mjs'
import { an, ensureActivity, findTable, lit, localeKeys, singularOf, tr } from './entity.mjs'
import { addAllow, addTableRight } from '../lib/rights.mjs'
import { ensureJobs } from './jobs.mjs'
import { ZONE, publicReadTables, sharedEntity } from './booking.mjs'
import { accountPage, publicPage, rosterPage, schedulePage, spotPage, CLASSES_RU } from './classes-pages.mjs'

const USAGE = `usage: crmrails add classes <plural> [--capacity <n>|<field>] [--teacher <table>|ref:users] [--repeat weekly] [--waitlist] [--public]
                     [--path schedule] [--title <label>] [--accounts <kind>]
  <plural>     the sessions: classes, lessons, sessions (one row = one class on one day and time)
  --capacity   places in a class: a number is the default of every new class (--capacity 12); a name is the column for it,
               given with each class (--capacity spots). Each class and series may change it
  --teacher    who teaches: ref:users (a staff user) or a --shared table (teachers); a teacher linked to a sign-in sees and
               changes only their own classes
  --repeat     weekly: series (Tuesday 18:00 every week) that make the classes ahead; each class stays editable
  --waitlist   when a class is full, people join a waitlist; a cancel moves the first one up
  --public     a schedule page /#/<path> with places left and a form to take a place (and a private link to cancel)
  --accounts   accounts of this kind (crmrails add accounts) take places for their own record in their cabinet
  example: crmrails add classes classes --capacity 12 --teacher ref:users --repeat weekly --waitlist --public`

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const camel = (s) => s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())
const words = (s) => snake(s).replace(/_/g, ' ')
const RESERVED = new Set(['id', 'title', 'startsAt', 'endsAt', 'status', 'note', 'seriesId', 'seriesDate', 'custom', 'createdBy', 'createdAt'])

function parseArgs(argv) {
  const out = { plural: null, capacity: null, teacher: null, repeat: null, waitlist: false, public: false, path: null, title: null, accounts: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      if (out.plural) throw new Error(`unexpected "${a}"\n${USAGE}`)
      out.plural = a
      continue
    }
    if (opt === 'waitlist' || opt === 'public') {
      out[opt] = true
      continue
    }
    if (!['capacity', 'teacher', 'repeat', 'path', 'title', 'accounts'].includes(opt)) throw new Error(`unknown option ${a}\n${USAGE}`)
    out[opt] = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
    if (out[opt] === undefined) throw new Error(`${a} needs a value\n${USAGE}`)
  }
  if (!out.plural) throw new Error(USAGE)
  if (!/^[a-z][a-zA-Z0-9]*s$/.test(out.plural)) throw new Error(`"${out.plural}": use a plural name in camelCase letters, e.g. classes, lessons, sessions`)
  if (out.repeat !== null && out.repeat !== 'weekly') throw new Error(`--repeat ${out.repeat}: only weekly is made (a series on one weekday at one time)`)
  if (out.path !== null && !out.public) throw new Error('--path names the public schedule page; add --public')
  return out
}

/** --capacity 12 → { n: 12, key: 'capacity' }; --capacity spots → { n: null, key: 'spots' }; none → { n: null, key: 'capacity' }. */
function capacityOf(text) {
  if (text === null) return { n: null, key: 'capacity' }
  if (/^\d+$/.test(text)) {
    const n = Number(text)
    if (n < 1 || n > 100000) throw new Error(`--capacity ${text}: places from 1 to 100000`)
    return { n, key: 'capacity' }
  }
  if (!/^[a-z][a-zA-Z0-9]*$/.test(text) || RESERVED.has(text)) throw new Error(`--capacity ${text}: write a number (--capacity 12) or a column name in camelCase (--capacity spots)`)
  return { n: null, key: text }
}

/** --teacher ref:users → staff users; --teacher <table> → a --shared table (its user:ref:users field, if any, is the sign-in). */
function teacherOf(root, config, text) {
  if (text === null) return null
  if (text === 'ref:users' || text === 'users') return { mode: 'users', key: 'teacherId', table: 'users', label: 'name', userKey: 'id', title: 'Teacher' }
  const T = sharedEntity(root, config, text, '--teacher')
  const userKey = T.fields.find((f) => f.type === 'ref' && f.ref === 'users')?.key ?? null
  return { mode: 'table', key: T.key, table: T.table, label: T.label, userKey, title: T.title, file: T.file, singular: T.singular }
}

/** --accounts parent → the kind made by crmrails add accounts, its record table and the column that names the record. */
function accountsOf(config, kind) {
  if (kind === null) return null
  const a = config.accounts?.[kind]
  if (!a) throw new Error(`--accounts ${kind}: no accounts of that kind; make them first (crmrails add accounts ${kind} --record <table>), then add classes (have: ${Object.keys(config.accounts ?? {}).join(', ') || 'none'})`)
  const ent = config.entities?.[a.record]
  if (!ent?.label) throw new Error(`--accounts ${kind}: their record table ${a.record} has no text field to name a person; add one (name:text:required)`)
  return { k: kind, K: pascal(kind), record: a.record, recordKey: a.recordKey, label: ent.label }
}

export async function addClasses(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const opts = parseArgs(argv)
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add classes does not support apps with organizations (crmrails create --tenants) yet: its tables have no orgId and the public page names no organization')
  const C = opts.plural
  const c = singularOf(C)
  if (c === C) throw new Error(`cannot make a singular of "${C}"`)
  const cap = capacityOf(opts.capacity)
  const T = teacherOf(root, config, opts.teacher)
  if (T && cap.key === T.key) throw new Error(`--capacity ${cap.key}: that is the teacher's column`)
  const acc = accountsOf(config, opts.accounts)
  if (acc && [cap.key, T?.key].includes(acc.recordKey)) throw new Error(`--accounts ${acc.k}: its record column ${acc.recordKey} clashes with another column`)
  const path = opts.public ? (opts.path ?? 'schedule') : null
  if (path && !/^[a-z][a-z0-9-]*$/.test(path)) throw new Error(`--path "${path}": lowercase letters, digits and -, e.g. schedule`)
  if (path === C) throw new Error(`--path ${path}: /api/${C} is the staff side of these classes; pick another --path, e.g. schedule`)
  if (!existsSync(join(root, 'app', 'api', '_signin.ts')) || !existsSync(join(root, 'app', 'api', '_mail.ts'))) throw new Error('app/api/_signin.ts or app/api/_mail.ts is missing (the cancel link and e-mail use them); this app predates them. Copy them from a new app (crmrails create)')
  const title = opts.title ?? 'Class schedule'
  const N = makeNames({ C, c, cap, T, acc, path, waitlist: opts.waitlist, repeat: opts.repeat === 'weekly' })
  N.recordFile = acc ? (findTable(root, acc.record)?.file ?? null) : null

  const make = {
    [`app/db/${C}.ts`]: () => dbFile(N),
    [`app/api/${N.helper}.ts`]: () => helperFile(N),
    [`app/api/${C}.ts`]: () => staffApi(N),
    [`app/ui/pages/${N.CP}.tsx`]: () => schedulePage(N),
    [`app/ui/pages/${N.Roster}.tsx`]: () => rosterPage(N),
    [`app/test/${C}.test.ts`]: () => testFile(N),
    ...(path
      ? {
          [`app/api/${path}.ts`]: () => publicApi(N),
          [`app/ui/pages/${N.Comp}.tsx`]: () => publicPage(N, title),
          [`app/ui/pages/${N.Spot}.tsx`]: () => spotPage(N),
        }
      : {}),
    ...(acc ? { [`app/api/${N.accFile}.ts`]: () => accountApi(N), [`app/ui/pages/${N.accPage}.tsx`]: () => accountPage(N) } : {}),
    ...(N.repeat ? { [`app/jobs/${N.job}.ts`]: () => jobFile(N), [`app/test/${N.job}.test.ts`]: () => jobTestFile(N) } : {}),
  }
  const taken = Object.keys(make).filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist; pick another name${path ? ' or --path' : ''}`)
  for (const t of [C, N.E, N.SER]) if (findTable(root, t)) throw new Error(`a table named ${t} already exists in app/db; pick another name`)
  const indexText = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
  for (const p of [C, path, N.accFile].filter(Boolean)) if (indexText.includes(`'/${p}'`)) throw new Error(`/api/${p} is already mounted in app/api/index.ts; pick another name${path ? ' or --path' : ''}`)

  const snap = snapshot ? takeSnapshot(root, `before add classes ${C}`) : null
  N.logFrom = ensureActivity(root).from
  const jobsSetup = N.repeat ? ensureJobs(root) : []
  const zone = join(root, 'app', 'api', '_zone.ts')
  const zoneNew = !existsSync(zone)
  if (zoneNew) writeFileSync(zone, ZONE)
  const files = Object.fromEntries(Object.entries(make).map(([rel, fn]) => [rel, fn()]))
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(root, rel), text)
  addAllow(root, { file: `app/api/${C}.ts`, table: C })
  addTableRight(root, C, { shared: true })
  const ins = [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './${C}'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.routes} } from './${C}'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${C}', ${N.routes})` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.CP} } from './pages/${N.CP}'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Roster} } from './pages/${N.Roster}'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${C}', title: ${tr(pascal(words(C)))}, component: ${N.CP} },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${C}/:id', title: ${tr(pascal(words(c)))}, component: ${N.Roster}, hidden: true },` },
  ]
  if (path) {
    ins.push(
      { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.publicRouter} } from './${path}'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${path}', ${N.publicRouter})` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Comp} } from './pages/${N.Comp}'` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.Spot} } from './pages/${N.Spot}'` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}', title: ${tr(title)}, component: ${N.Comp}, public: true },` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${path}/spot/:token', title: ${tr('Your place')}, component: ${N.Spot}, public: true },` },
    )
  }
  if (acc) {
    ins.push(
      { file: 'app/api/index.ts', marker: 'imports', line: `import { ${N.accRoutes} } from './${N.accFile}'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${N.accFile}', ${N.accRoutes})` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.accPage} } from './pages/${N.accPage}'` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${acc.k}/${C}', title: ${tr(pascal(words(C)))}, component: ${N.accPage}, portal: true },` },
    )
  }
  if (N.repeat) {
    ins.push({ file: 'app/jobs/index.ts', marker: 'job-imports', line: `import { ${N.job} } from './${N.job}'` }, { file: 'app/jobs/index.ts', marker: 'jobs', line: `${N.job},` })
  }
  for (const x of ins) insertAtMarker(root, x)
  // Visitors see the teachers' names on the public schedule: the teacher table is declared public-read for the route probe.
  const marked = []
  if (path && T?.mode === 'table') {
    const open = publicReadTables(root)
    if (!open.has(T.table) && !open.has(snake(T.table))) {
      const file = join(root, 'app', 'db', `${T.file}.ts`)
      writeFileSync(file, `// crmrails:public-read: ${T.table} — visitors of /#/${path} see their ${T.label} (crmrails add classes)\n` + readFileSync(file, 'utf8'))
      marked.push(`app/db/${T.file}.ts`)
    }
  }
  const envExample = join(root, '.env.example')
  if (existsSync(envExample) && !readFileSync(envExample, 'utf8').includes('APP_TZ')) {
    writeFileSync(envExample, readFileSync(envExample, 'utf8').trimEnd() + `\n\n# Time zone of the business (class times, the days people pick); UTC when unset\n# APP_TZ=Europe/Moscow\n`)
  }
  if (config.lang === 'ru') addRussian(root, N, title)

  const fresh = loadConfig(root)
  fresh.classes = {
    ...fresh.classes,
    [C]: {
      key: N.key,
      enrollments: N.E,
      ...(N.repeat ? { series: N.SER } : {}),
      capacity: cap.n ?? cap.key,
      capacityKey: cap.key,
      ...(T ? { teacher: T.table, teacherKey: T.key, ...(T.userKey ? { teacherUser: T.userKey } : {}) } : {}),
      waitlist: opts.waitlist,
      ...(path ? { path, api: `/${path}` } : {}),
      ...(acc ? { accounts: acc.k, recordKey: acc.recordKey, record: acc.record } : {}),
    },
  }
  saveConfig(root, fresh)

  const out = []
  out.push(`added classes ${C}: ${cap.n ? `${cap.n} places by default` : `places in ${C}.${cap.key}, given with each ${words(c)}`}${T ? `, taught by ${T.mode === 'users' ? 'staff users' : T.table}` : ''}${N.repeat ? ', weekly series' : ''}${opts.waitlist ? ', a waitlist' : ''}${path ? `, a public schedule /#/${path}` : ''}${acc ? `, ${acc.k} accounts take places` : ''}`)
  out.push(`  staff  GET /api/${C}?from=&to= · POST /api/${C} · GET PATCH DELETE /api/${C}/:id · POST /api/${C}/:id/enrollments · PUT /api/${C}/:id/attendance · POST /api/${C}/enrollments/:id/cancel${N.repeat ? ` · GET POST /api/${C}/series · PATCH DELETE /api/${C}/series/:id` : ''}`)
  if (path) out.push(`  public GET /api/${path}?from= (classes, times, places left; no names) · POST /api/${path} (5 per 10 min per IP, honeypot "website") · GET /api/${path}/spot/:token · POST /api/${path}/spot/:token/cancel`)
  if (acc) out.push(`  ${acc.k.padEnd(6)} GET /api/${N.accFile}/${C} · GET POST /api/${N.accFile}/${N.E} · POST /api/${N.accFile}/${N.E}/:id/cancel (their own ${words(acc.record)} row only)`)
  out.push(`  json   title* startsAt* ISO minutes* ${cap.key}${cap.n ? '' : '*'}${T ? ` ${T.key}` : ''} note (a ${words(c)}) · name* email${path ? '* (public)' : ''} phone (a place) · { marks: [{ id, attendance: present|absent|null }] } (attendance)${N.repeat ? ` · title* weekday* 1-7 time* HH:MM minutes* ${cap.key}${cap.n ? '' : '*'}${T ? ` ${T.key}` : ''} from* until (a series)` : ''}`)
  out.push(`  pages  /#/${C} (the week, new ${words(c)}${N.repeat ? ', series' : ''}), /#/${C}/<id> (the roster and attendance)${path ? `, /#/${path} (public), /#/${path}/spot/<token> (their own place)` : ''}${acc ? `, /#/${acc.k}/${C} (${acc.k} cabinet)` : ''}`)
  out.push(`  files  ${[...Object.keys(files), ...(zoneNew ? ['app/api/_zone.ts'] : []), ...jobsSetup].join(' ')}`)
  out.push(`  rules  app/api/${N.helper}.ts: ${[...(cap.n ? ['CAPACITY'] : []), 'WAITLIST', ...(N.repeat ? ['WEEKS_AHEAD'] : []), 'DAYS_SHOWN', 'ATTENDANCE_OPENS_MS', 'teachesOnly', 'enroll', 'cancelSpot', 'saveClass', ...(N.repeat ? ['makeSessions', 'applySeries'] : [])].join(', ')}; APP_TZ in .env (UTC when unset)`)
  out.push(`front desk: everyone signed in sees and changes every ${words(c)}${T?.userKey || T?.mode === 'users' ? ', except a teacher, who sees only their own' : ''} — marked // crmrails:team-edit in app/db/${C}.ts; tell the user`)
  if (T?.mode === 'table' && !T.userKey) out.push(`${words(T.table)} have no sign-in: add a user:ref:users field to ${T.table} (and teachesOnly in app/api/${N.helper}.ts) to give each teacher only their own classes`)
  if (N.repeat) out.push(`series make their classes ${'WEEKS_AHEAD'} weeks ahead; the job ${N.job} (app/jobs/${N.job}.ts) adds the next ones every day at 03:00`)
  out.push(`reminders: crmrails add reminder ${N.E}.startsAt --before 1d --to email --when status=enrolled`)
  if (marked.length) out.push(`visitors now see ${T.table}.${T.label}: marked // crmrails:public-read in ${marked.join(', ')}; tell the user`)
  if (snap) out.push(`snapshot: ${snap}`)
  if (migrate) {
    if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
    else out.push('next: bunx crmrails db')
  }
  out.push('next: bunx crmrails check, then bunx crmrails try')
  if (!quiet) console.log(out.join('\n'))
  return 0
}

/** The places table of crmrails add classes seen as an entity, for crmrails add reminder: startsAt, email, status. */
export function classesAsEntity(config, table) {
  const entry = Object.entries(config.classes ?? {}).find(([, x]) => x.enrollments === table)
  if (!entry) return null
  return {
    singular: singularOf(table),
    label: 'name',
    shared: true,
    booking: true,
    fields: [
      { name: 'startsAt', key: 'startsAt', type: 'datetime', required: true, label: 'Class starts' },
      { name: 'email', key: 'email', type: 'email', required: false },
      { name: 'status', key: 'status', type: 'enum', values: ['enrolled', 'waitlist', 'cancelled'], required: true },
    ],
  }
}

function makeNames({ C, c, cap, T, acc, path, waitlist, repeat }) {
  const CP = pascal(C)
  const cP = pascal(c)
  return {
    C,
    c,
    CP,
    cP,
    sql: snake(C),
    key: `${c}Id`,
    SER: `${c}Series`,
    serSql: `${snake(c)}_series`,
    E: `${c}Enrollments`,
    eSql: `${snake(c)}_enrollments`,
    STATUS: `${snake(c).toUpperCase()}_STATUS`,
    PLACE: `${snake(c).toUpperCase()}_PLACE_STATUS`,
    MARK: `${snake(c).toUpperCase()}_ATTENDANCE`,
    routes: `${c}Routes`,
    helper: `_${C}`,
    Roster: `${cP}Roster`,
    job: `${c}SeriesAhead`,
    cap,
    T,
    acc,
    path,
    waitlist,
    repeat,
    publicRouter: path ? `${camel(path)}Public` : null,
    Comp: path ? pascal(camel(path)) : null,
    Spot: path ? `${pascal(camel(path))}Spot` : null,
    client: path ? `client.api[${lit(path)}]` : null,
    accFile: acc ? `${acc.k}-${C}` : null,
    accRoutes: acc ? `${acc.k}${CP}Routes` : null,
    accPage: acc ? `${acc.K}${CP}` : null,
    accClient: acc ? `client.api[${lit(`${acc.k}-${C}`)}]` : null,
    aC: an(words(c)),
  }
}

// ---------------------------------------------------------------------------- app/db/<plural>.ts

function dbFile(N) {
  const { T, acc, cap } = N
  const imports = new Map()
  const need = (file, name) => imports.set(file, [...new Set([...(imports.get(file) ?? []), name])])
  need('auth', 'users')
  if (T?.mode === 'table') need(T.file, T.table)
  if (acc) need(N.recordFile ?? acc.record, acc.record)
  const teacherCol = T
    ? `    // Who teaches it${T.mode === 'users' ? ' (a staff user)' : ''}; null = nobody yet.
    ${T.key}: integer('${snake(T.key)}').references(() => ${T.table}.id, { onDelete: 'set null' }),
`
    : ''
  const capCol = `    ${cap.key}: integer('${snake(cap.key)}').notNull()${cap.n ? `.default(${cap.n})` : ''},\n`
  const L = []
  L.push(`// crmrails:team-edit: ${N.sql}, ${N.eSql}${N.repeat ? `, ${N.serSql}` : ''}`)
  if (N.path) L.push(`// crmrails:public-read: ${N.sql} — visitors of /#/${N.path} see the title, time and places left of each ${words(N.c)} (crmrails add classes)`)
  L.push(`// ${pascal(words(N.C))} on a timetable with places: generated by \`crmrails add classes\`. Edit freely, then run bunx crmrails db.`)
  L.push(`// A front desk (the team-edit line above): everyone signed in sees and changes every ${words(N.c)}${T ? ', except a teacher, who sees only their own (teachesOnly)' : ''}.`)
  L.push(`// startsAt / endsAt are UTC instants; the dates people pick are local to APP_TZ (app/api/_zone.ts). Rules: app/api/${N.helper}.ts.`)
  L.push(`import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core'`)
  for (const [file, names] of imports) L.push(`import { ${names.join(', ')} } from './${file}'`)
  L.push('')
  L.push(`/** A cancelled ${words(N.c)} keeps its people (they see it is cancelled); nobody new joins it. */`)
  L.push(`export const ${N.STATUS} = ['scheduled', 'cancelled'] as const`)
  L.push(`/** A place: enrolled (counts against the capacity), on the waitlist${N.waitlist ? ' (moves up when a place frees)' : ''}, or cancelled. */`)
  L.push(`export const ${N.PLACE} = ['enrolled', 'waitlist', 'cancelled'] as const`)
  L.push(`export const ${N.MARK} = ['present', 'absent'] as const`)
  if (N.repeat) {
    L.push(`
/**
 * A weekly series: "${'Tuesday'} 18:00, 60 min". makeSessions() in app/api/${N.helper}.ts adds its ${words(N.C)} WEEKS_AHEAD weeks ahead, one per
 * local date (seriesDate); a ${words(N.c)} changed on its own (custom) keeps its changes when the series changes.
 */
export const ${N.SER} = sqliteTable('${N.serSql}', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  title: text('title').notNull(),
  // 1 = Monday … 7 = Sunday; startMinutes: minutes after local midnight (APP_TZ)
  weekday: integer('weekday').notNull(),
  startMinutes: integer('start_minutes').notNull(),
  minutes: integer('minutes').notNull(),
${capCol}${teacherCol}  // Local dates 'YYYY-MM-DD'; untilDate null = no end
  fromDate: text('from_date').notNull(),
  untilDate: text('until_date'),
  note: text('note'),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date()),
})`)
  }
  L.push(`
export const ${N.C} = sqliteTable(
  '${N.sql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    title: text('title').notNull(),
    startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
    endsAt: integer('ends_at', { mode: 'timestamp' }).notNull(),
${capCol}${teacherCol}${
    N.repeat
      ? `    // The series it belongs to and its local date in it; custom = changed on its own, series changes leave it alone.
    seriesId: integer('series_id').references(() => ${N.SER}.id, { onDelete: 'set null' }),
    seriesDate: text('series_date'),
    custom: integer('custom', { mode: 'boolean' }).notNull().default(false),
`
      : ''
  }    status: text('status', { enum: ${N.STATUS} }).notNull().default('scheduled'),
    note: text('note'),
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [index('${N.sql}_starts').on(t.startsAt)${N.repeat ? `, uniqueIndex('${N.sql}_series_date').on(t.seriesId, t.seriesDate)` : ''}],
)

/**
 * A person's place in one ${words(N.c)}. One place per person and ${words(N.c)}: the pairs (${N.key}, email)${acc ? ` and (${N.key}, ${acc.recordKey})` : ''} are unique;
 * a cancelled place of the same person comes back when they join again. startsAt is the ${words(N.c)}'s start, kept here for
 * crmrails add reminder (saveClass moves it with the ${words(N.c)}).
 */
export const ${N.E} = sqliteTable(
  '${N.eSql}',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ${N.key}: integer('${snake(N.key)}')
      .notNull()
      .references(() => ${N.C}.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // Lowercase; the person's address for the confirmation and reminders
    email: text('email'),
    phone: text('phone'),
${acc ? `    // The ${words(singularOf(acc.record))} a ${acc.k} account took this place for (null = a visitor or staff added it)\n    ${acc.recordKey}: integer('${snake(acc.recordKey)}').references(() => ${acc.record}.id, { onDelete: 'cascade' }),\n` : ''}    status: text('status', { enum: ${N.PLACE} }).notNull().default('enrolled'),
    attendance: text('attendance', { enum: ${N.MARK} }),
    startsAt: integer('starts_at', { mode: 'timestamp' }).notNull(),
    // SHA-256 of the private cancel link (/#/${N.path ?? '<path>'}/spot/<token>); the link itself is not kept.
    tokenHash: text('token_hash').unique(),
    // Who on the team added it; null = the person did (public page${acc ? ` or ${acc.k} cabinet` : ''}).
    createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at', { mode: 'timestamp' })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => [
    index('${N.eSql}_${snake(N.key).replace(/_id$/, '')}').on(t.${N.key}),
    uniqueIndex('${N.eSql}_email').on(t.${N.key}, t.email),${acc ? `\n    uniqueIndex('${N.eSql}_${snake(acc.recordKey).replace(/_id$/, '')}').on(t.${N.key}, t.${acc.recordKey}),` : ''}
  ],
)
`)
  return L.join('\n')
}

// ---------------------------------------------------------------------------- app/api/_<plural>.ts

function helperFile(N) {
  const { T, acc, cap, E, C, SER } = N
  const ck = cap.key
  const tk = T?.key
  const schema = [C, E, ...(N.repeat ? [SER] : []), ...(T ? [T.table] : [])]
  const teach =
    T?.mode === 'users'
      ? `/**
 * The teachers \`user\` stands for: null = every ${words(N.c)} (admins, and the front desk — everyone who teaches nothing).
 * A staff user who teaches${N.repeat ? ' a series or' : ''} ${N.aC} sees and changes only the ${words(N.C)} they teach.
 */
export async function teachesOnly(user: SessionUser): Promise<number[] | null> {
  if (user.role === 'admin') return null
  const teaches =
    (await db.select({ id: ${C}.id }).from(${C}).where(eq(${C}.${tk}, user.id)).limit(1)).length > 0${N.repeat ? ` ||\n    (await db.select({ id: ${SER}.id }).from(${SER}).where(eq(${SER}.${tk}, user.id)).limit(1)).length > 0` : ''}
  return teaches ? [user.id] : null
}`
      : T?.userKey
        ? `/**
 * The ${words(T.table)} \`user\` is: null = every ${words(N.c)} (admins, and the front desk — everyone no ${words(T.singular)} links to).
 * ${an(words(T.singular)).replace(/^a/, 'A')} whose row links to an account (${T.table}.${T.userKey}) sees and changes only their own ${words(N.C)}.
 */
export async function teachesOnly(user: SessionUser): Promise<number[] | null> {
  if (user.role === 'admin') return null
  const mine = await db.select({ id: ${T.table}.id }).from(${T.table}).where(eq(${T.table}.${T.userKey}, user.id))
  return mine.length ? mine.map((r) => r.id) : null
}`
        : `/**
 * Whose ${words(N.C)} \`user\` sees: null = every one. ${T ? `${pascal(words(T.table))} have no link to accounts here` : 'These classes have no teacher'}; with a user:ref:users field on
 * ${T ? T.table : 'a teacher table'}, a teacher would see only their own:
 *   if (user.role === 'admin') return null
 *   const mine = await db.select({ id: teachers.id }).from(teachers).where(eq(teachers.userId, user.id))
 *   return mine.length ? mine.map((r) => r.id) : null
 */
export async function teachesOnly(_user: SessionUser): Promise<number[] | null> {
  return null
}`
  const filterOf = (col) => (T ? `only ? inArray(${col}.${tk}, only) : undefined` : 'undefined')
  const L = []
  L.push(`// Rules of ${words(C)}, generated by \`crmrails add classes\`: places in one transaction, one place per person and ${words(N.c)}, no
// joining a ${words(N.c)} that started${N.waitlist ? ', the waitlist' : ''}${N.repeat ? ', weekly series' : ''}, attendance, whose ${words(C)} each person sees. Used by app/api/${C}.ts (staff)${N.path ? `,
// app/api/${N.path}.ts (the public schedule)` : ''}${acc ? `, app/api/${N.accFile}.ts (${acc.k} accounts)` : ''}; tests in app/test/${C}.test.ts. Instants are UTC; dates are local to APP_TZ.
import { and, asc, count, eq, gt, gte, inArray, lt, ne, type SQL } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { db, uniqueViolation } from '../db/client'
import { ${schema.join(', ')} } from '../db/schema'
import { t } from '../i18n'
import type { SessionUser } from './_guard'
import { notify } from './_notify'
import { notFound } from './_owned'
import { appLink, hashToken, newToken } from './_signin'
import { addDays, localDate, localTime${N.repeat ? ', weekday, zonedTime' : ', zonedTime'} } from './_zone'
`)
  if (cap.n) L.push(`/** Places of a new ${words(N.c)} or series when none is given; each one may change its own. */\nexport const CAPACITY = ${cap.n}`)
  L.push(`/** A full ${words(N.c)} puts people on a waitlist (true) or answers 409 (false). */`)
  L.push(`export const WAITLIST = ${N.waitlist}`)
  if (N.repeat) L.push(`/** Series make their ${words(C)} this many weeks ahead (the job ${N.job} adds the next ones every day). */\nexport const WEEKS_AHEAD = 8`)
  L.push(`/** The public schedule and the cabinet show this many days from the day asked. */`)
  L.push(`export const DAYS_SHOWN = 14`)
  L.push(`/** Attendance is marked from this long before the start on. */`)
  L.push(`export const ATTENDANCE_OPENS_MS = 60 * 60_000`)
  L.push(`const MINUTE = 60_000

type Row = typeof ${C}.$inferSelect
type Place = typeof ${E}.$inferSelect
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

${teach}

/** The filter "${words(C)} \`user\` sees" for a query on ${C}${N.repeat ? ` (or ${SER})` : ''}. */
export async function seenBy(user: SessionUser): Promise<SQL | undefined> {
  const only = await teachesOnly(user)
  return ${filterOf(C)}
}
${
  N.repeat
    ? `
export async function seriesSeenBy(user: SessionUser): Promise<SQL | undefined> {
  const only = await teachesOnly(user)
  return ${filterOf(SER)}
}
`
    : ''
}
/** The ${words(N.c)} \`id\` if \`user\` sees it; 404 otherwise. */
export async function classFor(user: SessionUser, id: number): Promise<Row> {
  const [row] = await db.select().from(${C}).where(and(eq(${C}.id, id), await seenBy(user)))
  if (!row) notFound('${words(N.c)}')
  return row
}
${
  T
    ? `
/** 404 unless teacher \`id\` exists; 403 when a teacher gives ${N.aC} to someone else (or to nobody). */
export async function assertTeacher(user: SessionUser, id: number | null | undefined) {
  if (id != null && !(await db.select({ id: ${T.table}.id }).from(${T.table}).where(eq(${T.table}.id, id))).length) notFound('teacher')
  const only = await teachesOnly(user)
  if (only && (id == null || !only.includes(id))) throw new HTTPException(403, { message: 'a teacher adds and changes only their own classes' })
}
`
    : ''
}
/** Enrolled and waitlisted people per ${words(N.c)}. */
export async function countsOf(ids: number[]): Promise<Map<number, { enrolled: number; waitlist: number }>> {
  const out = new Map(ids.map((id) => [id, { enrolled: 0, waitlist: 0 }]))
  if (!ids.length) return out
  const rows = await db
    .select({ id: ${E}.${N.key}, status: ${E}.status, n: count() })
    .from(${E})
    .where(and(inArray(${E}.${N.key}, ids), ne(${E}.status, 'cancelled')))
    .groupBy(${E}.${N.key}, ${E}.status)
  for (const r of rows) {
    const c = out.get(r.id)!
    if (r.status === 'enrolled') c.enrolled = r.n
    else c.waitlist = r.n
  }
  return out
}

/** ${an(words(N.c)).replace(/^a/, 'A')} with its local day and times and its counts: enrolled, waitlist, places left. */
export function withCounts(r: Row, n: { enrolled: number; waitlist: number }) {
  return { ...r, date: localDate(r.startsAt), time: localTime(r.startsAt), endTime: localTime(r.endsAt), enrolled: n.enrolled, waitlist: n.waitlist, left: Math.max(0, r.${ck} - n.enrolled) }
}

/** ${pascal(words(C))} from local day \`from\` to \`to\` (both included) that \`filter\` lets through, with their counts and local times. */
export async function listClasses(from: string, to: string, filter: SQL | undefined = undefined) {
  const rows = await db
    .select()
    .from(${C})
    .where(and(gte(${C}.startsAt, zonedTime(from, 0)), lt(${C}.startsAt, zonedTime(addDays(to, 1), 0)), filter))
    .orderBy(asc(${C}.startsAt), asc(${C}.id))
  const counts = await countsOf(rows.map((r) => r.id))
  return rows.map((r) => withCounts(r, counts.get(r.id)!))
}

/** ${an(words(N.c)).replace(/^a/, 'A')} by id, for whoever already may act on it (the public and account routes); 404 when there is none. */
export async function classOf(id: number): Promise<Row> {
  const [row] = await db.select().from(${C}).where(eq(${C}.id, id))
  if (!row) notFound('${words(N.c)}')
  return row
}

/**
 * The ${words(C)} people may still join, from local day \`from\` for DAYS_SHOWN days: not started, not cancelled. Only what a stranger
 * may see — the title, the times, the places left${T?.mode === 'table' ? ` and the ${words(T.singular)}'s ${T.label}` : ''}; never who else has a place.
 */
export async function openClasses(from: string, now = new Date()) {
  const today = localDate(now)
  const start = from < today ? today : from
  return (await listClasses(start, addDays(start, DAYS_SHOWN - 1), eq(${C}.status, 'scheduled')))
    .filter((r) => r.startsAt > now)
    .map((r) => ({ id: r.id, title: r.title, startsAt: r.startsAt.toISOString(), date: r.date, time: r.time, endTime: r.endTime, left: r.left, full: r.left === 0, waitlist: WAITLIST${T?.mode === 'table' ? `, ${T.key}: r.${tk}` : ''} }))
}

export type PlaceInput = { ${N.key}: number; name: string; email: string | null; phone: string | null; ${acc ? `${acc.recordKey}?: number | null; ` : ''}createdBy: number | null }

/** Enrolled places of ${N.aC}, inside a transaction. */
async function enrolledIn(tx: Tx, id: number): Promise<number> {
  return (await tx.select({ n: count() }).from(${E}).where(and(eq(${E}.${N.key}, id), eq(${E}.status, 'enrolled'))))[0]?.n ?? 0
}

/**
 * Takes a place in one transaction that takes the write lock first (app/db/client.ts): the count of places and the write cannot
 * be split by another request, process or server,
 * so two people racing for the last place get it once. A full ${words(N.c)} answers 409${N.waitlist ? ' (WAITLIST: the place goes on the waitlist)' : ''}.
 * One place per person and ${words(N.c)}: 409 when they have one; a cancelled place of theirs comes back. 409 on a started or cancelled ${words(N.c)}.
 */
export async function enroll(input: PlaceInput, now = new Date()): Promise<Place> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(${C}).where(eq(${C}.id, input.${N.key}))
    if (!row) notFound('${words(N.c)}')
    if (row.status === 'cancelled') throw new HTTPException(409, { message: 'this class is cancelled' })
    if (row.startsAt <= now) throw new HTTPException(409, { message: 'this class has already started' })
    const email = input.email ? input.email.trim().toLowerCase() : null
    const same = ${acc ? `input.${acc.recordKey} != null ? eq(${E}.${acc.recordKey}, input.${acc.recordKey}) : ` : ''}email ? eq(${E}.email, email) : undefined
    const [twin] = same ? await tx.select().from(${E}).where(and(eq(${E}.${N.key}, row.id), same)) : []
    if (twin && twin.status !== 'cancelled') throw new HTTPException(409, { message: twin.status === 'waitlist' ? 'already on the waitlist of this class' : 'already has a place in this class' })
    let status: 'enrolled' | 'waitlist' = 'enrolled'
    if ((await enrolledIn(tx, row.id)) >= row.${ck}) {
      if (!WAITLIST) throw new HTTPException(409, { message: 'this class is full' })
      status = 'waitlist'
    }
    const values = { ...input, email, status, attendance: null, startsAt: row.startsAt, tokenHash: null, createdAt: new Date() }
    try {
      const [place] = twin ? await tx.update(${E}).set(values).where(eq(${E}.id, twin.id)).returning() : await tx.insert(${E}).values(values).returning()
      return place
    } catch (e) {
      // The unique pair (${N.key}, email${acc ? ` / ${acc.recordKey}` : ''}): the same person once per ${words(N.c)}, whatever the race.
      if (uniqueViolation(e)) throw new HTTPException(409, { message: 'already has a place in this class' })
      throw e
    }
  })
}

/** Moves people up from the waitlist (first come, first served) while places are free; inside a transaction. */
async function fillFromWaitlist(tx: Tx, row: Row): Promise<Place[]> {
  if (!WAITLIST || row.status === 'cancelled') return []
  const free = row.${ck} - (await enrolledIn(tx, row.id))
  if (free <= 0) return []
  const next = await tx
    .select()
    .from(${E})
    .where(and(eq(${E}.${N.key}, row.id), eq(${E}.status, 'waitlist')))
    .orderBy(asc(${E}.createdAt), asc(${E}.id))
    .limit(free)
  for (const p of next) await tx.update(${E}).set({ status: 'enrolled' }).where(eq(${E}.id, p.id))
  return next.map((p) => ({ ...p, status: 'enrolled' as const }))
}

/**
 * Cancels place \`id\` in one transaction${N.waitlist ? '; a freed place goes to the first on the waitlist (they get an e-mail)' : ''}.
 * 409 once the ${words(N.c)} has started. Answers the place and who moved up.
 */
export async function cancelSpot(id: number, now = new Date()): Promise<{ place: Place; promoted: Place[] }> {
  const done = await db.transaction(async (tx) => {
    const [place] = await tx.select().from(${E}).where(eq(${E}.id, id))
    if (!place) notFound('place')
    const [row] = await tx.select().from(${C}).where(eq(${C}.id, place.${N.key}))
    if (!row) notFound('${words(N.c)}')
    if (row.startsAt <= now) throw new HTTPException(409, { message: 'this class has already started' })
    if (place.status === 'cancelled') return { place, promoted: [] as Place[], row }
    const [cancelled] = await tx.update(${E}).set({ status: 'cancelled' }).where(eq(${E}.id, id)).returning()
    return { place: cancelled ?? place, promoted: place.status === 'enrolled' ? await fillFromWaitlist(tx, row) : [], row }
  })
  for (const p of done.promoted) await sendMovedUp(p, done.row)
  return { place: done.place, promoted: done.promoted }
}

export type ClassValues = { title: string; startsAt: Date; endsAt: Date; ${ck}: number;${T ? ` ${tk}: number | null;` : ''} note: string | null; status?: 'scheduled' | 'cancelled'${N.repeat ? '; custom?: boolean' : ''} }

/**
 * Adds ${N.aC} (or, with \`id\`, changes that one) in one transaction: fewer places than people enrolled answer 409; more
 * places move people up from the waitlist; a new time moves the places' startsAt (reminders follow it).
 */
export async function saveClass(values: ClassValues, id?: number): Promise<Row> {
  if (values.endsAt <= values.startsAt) throw new HTTPException(400, { message: 'a class ends after it starts' })
  const done = await db.transaction(async (tx) => {
    if (id === undefined) return { row: (await tx.insert(${C}).values(values).returning())[0], promoted: [] as Place[] }
    if (values.${ck} < (await enrolledIn(tx, id))) throw new HTTPException(409, { message: 'more people are enrolled than these places' })
    const [row] = await tx.update(${C}).set(values).where(eq(${C}.id, id)).returning()
    if (!row) notFound('${words(N.c)}')
    await tx.update(${E}).set({ startsAt: row.startsAt }).where(eq(${E}.${N.key}, id))
    return { row, promoted: await fillFromWaitlist(tx, row) }
  })
  for (const p of done.promoted) await sendMovedUp(p, done.row)
  return done.row
}

/** Marks attendance of a whole ${words(N.c)} at once: only its enrolled people (404 for any other id); from ATTENDANCE_OPENS_MS before the start on. */
export async function markAttendance(row: Row, marks: { id: number; attendance: 'present' | 'absent' | null }[], now = new Date()) {
  if (row.status === 'cancelled') throw new HTTPException(409, { message: 'this class is cancelled' })
  if (row.startsAt.getTime() - ATTENDANCE_OPENS_MS > now.getTime()) throw new HTTPException(409, { message: 'attendance is marked from one hour before the class' })
  await db.transaction(async (tx) => {
    for (const m of marks) {
      const [done] = await tx
        .update(${E})
        .set({ attendance: m.attendance })
        .where(and(eq(${E}.id, m.id), eq(${E}.${N.key}, row.id), eq(${E}.status, 'enrolled')))
        .returning({ id: ${E}.id })
      if (!done) notFound('enrolled person')
    }
  })
}

/** People of ${N.aC} for the roster: enrolled first, then the waitlist in its order, then cancelled; no link hashes. */
export async function rosterOf(id: number) {
  const order = { enrolled: 0, waitlist: 1, cancelled: 2 }
  return (
    await db
      .select()
      .from(${E})
      .where(eq(${E}.${N.key}, id))
      .orderBy(asc(${E}.createdAt), asc(${E}.id))
  )
    .sort((a, b) => order[a.status] - order[b.status])
    .map(shownPlace)
}

/** A place without its link hash. */
export function shownPlace(p: Place): Omit<Place, 'tokenHash'> {
  const { tokenHash: _hash, ...rest } = p
  return rest
}

/** A new private link to place \`id\` (/#/${N.path ?? '<path>'}/spot/<token>); only the token's hash is stored. */
export async function issueLink(id: number): Promise<string> {
  const { token, tokenHash } = newToken()
  await db.update(${E}).set({ tokenHash }).where(eq(${E}.id, id))
  return appLink(\`/${N.path ?? 'schedule'}/spot/\${token}\`)
}

/** The place a private link points at, with its ${words(N.c)}; 404 for a token nobody has. */
export async function byLink(token: string) {
  const [place] = await db.select().from(${E}).where(eq(${E}.tokenHash, hashToken(token)))
  if (!place) notFound('place')
  const [row] = await db.select().from(${C}).where(eq(${C}.id, place.${N.key}))
  if (!row) notFound('${words(N.c)}')
  return { place, row }
}

const whenOf = (row: Row) => \`\${row.title}, \${localDate(row.startsAt)} \${localTime(row.startsAt)}\`

/** The confirmation by notify() (e-mail, or the client's channel): the place or the waitlist, and the cancel link when there is one. */
export async function sendConfirmation(place: Place, row: Row, link: string | null) {
  if (!place.email) return
  const subject = place.status === 'waitlist' ? t('On the waitlist: {what}', { what: whenOf(row) }) : t('Your place: {what}', { what: whenOf(row) })
  await notify(place.email, { kind: 'booking', subject, text: [subject, link ? t('To cancel, open this link: {link}', { link }) : ''].filter(Boolean).join('\\n\\n') })
}

/** Someone moved up from the waitlist: they have a place now. */
async function sendMovedUp(place: Place, row: Row) {
  if (!place.email) return
  const subject = t('A place opened: you are in {what}', { what: whenOf(row) })
  await notify(place.email, { kind: 'booking', subject, text: subject })
}
`)
  if (N.repeat) {
    L.push(`type Series = typeof ${SER}.$inferSelect

/** Local dates of series \`s\` from \`from\` to \`to\` (both included). */
function datesOf(s: Series, from: string, to: string): string[] {
  const out: string[] = []
  let day = from
  while (weekday(day) !== s.weekday) day = addDays(day, 1)
  for (; day <= to; day = addDays(day, 7)) if (day >= s.fromDate && (!s.untilDate || day <= s.untilDate)) out.push(day)
  return out
}

/**
 * Adds the ${words(C)} of series \`s\` from today up to WEEKS_AHEAD weeks ahead that are not there yet (one per local date; a date
 * already made is never made again, also when its ${words(N.c)} was moved or cancelled). Answers how many it added.
 */
export async function makeSessions(s: Series, now = new Date()): Promise<number> {
  const today = localDate(now)
  let made = 0
  for (const date of datesOf(s, today, addDays(today, WEEKS_AHEAD * 7))) {
    const startsAt = zonedTime(date, s.startMinutes)
    if (startsAt <= now) continue
    const added = await db
      .insert(${C})
      .values({ title: s.title, startsAt, endsAt: new Date(startsAt.getTime() + s.minutes * MINUTE), ${ck}: s.${ck},${T ? ` ${tk}: s.${tk},` : ''} note: s.note, seriesId: s.id, seriesDate: date, createdBy: s.createdBy })
      .onConflictDoNothing()
      .returning({ id: ${C}.id })
    made += added.length
  }
  return made
}

/** Every series that has not ended makes its next ${words(C)} (the daily job ${N.job}). */
export async function extendSeries(now = new Date()): Promise<number> {
  const today = localDate(now)
  let made = 0
  for (const s of await db.select().from(${SER})) if (!s.untilDate || s.untilDate >= today) made += await makeSessions(s, now)
  return made
}

/**
 * A changed series: its ${words(C)} not started yet and not changed on their own (custom) get the new title, time, length,
 * places${T ? ', teacher' : ''} and note; dates after untilDate go (deleted when nobody has a place, cancelled otherwise).
 * 409 when a ${words(N.c)} would get fewer places than people enrolled. Answers how many ${words(C)} changed.
 */
export async function applySeries(s: Series, now = new Date()): Promise<number> {
  const changed = await db.transaction(async (tx) => {
    const future = await tx.select().from(${C}).where(and(eq(${C}.seriesId, s.id), gt(${C}.startsAt, now)))
    let n = 0
    const promoted: { place: Place; row: Row }[] = []
    for (const row of future) {
      const ended = !!s.untilDate && !!row.seriesDate && row.seriesDate > s.untilDate
      if (ended) {
        const people = (await enrolledIn(tx, row.id)) + ((await tx.select({ n: count() }).from(${E}).where(and(eq(${E}.${N.key}, row.id), eq(${E}.status, 'waitlist'))))[0]?.n ?? 0)
        if (people) await tx.update(${C}).set({ status: 'cancelled' }).where(eq(${C}.id, row.id))
        else await tx.delete(${C}).where(eq(${C}.id, row.id))
        n++
        continue
      }
      if (row.custom || !row.seriesDate) continue
      if (s.${ck} < (await enrolledIn(tx, row.id))) throw new HTTPException(409, { message: 'more people are enrolled than these places' })
      const startsAt = zonedTime(row.seriesDate, s.startMinutes)
      const [next] = await tx
        .update(${C})
        .set({ title: s.title, startsAt, endsAt: new Date(startsAt.getTime() + s.minutes * MINUTE), ${ck}: s.${ck},${T ? ` ${tk}: s.${tk},` : ''} note: s.note })
        .where(eq(${C}.id, row.id))
        .returning()
      await tx.update(${E}).set({ startsAt }).where(eq(${E}.${N.key}, row.id))
      for (const p of await fillFromWaitlist(tx, next)) promoted.push({ place: p, row: next })
      n++
    }
    return { n, promoted }
  })
  for (const p of changed.promoted) await sendMovedUp(p.place, p.row)
  await makeSessions(s, now)
  return changed.n
}
`)
  }
  return L.join('\n')
}

// ---------------------------------------------------------------------------- app/api/<plural>.ts (staff)

function staffApi(N) {
  const { T, acc, cap, E, C, SER } = N
  const ck = cap.key
  const tk = T?.key
  const helpers = ['assertTeacher', 'cancelSpot', 'classFor', 'countsOf', 'enroll', 'listClasses', 'withCounts', 'markAttendance', 'rosterOf', 'saveClass', 'seenBy', 'shownPlace', 'teachesOnly', ...(N.repeat ? ['applySeries', 'makeSessions', 'seriesSeenBy'] : []), ...(cap.n ? ['CAPACITY'] : []), ...(N.path ? ['issueLink'] : []), 'sendConfirmation'].filter((h) => T || h !== 'assertTeacher')
  const capZ = `z.number().int().min(1).max(100000)${cap.n ? '.optional()' : ''}`
  const teacherList =
    T?.mode === 'users'
      ? `await db.select({ id: users.id, name: users.name }).from(users).orderBy(asc(users.name))`
      : T
        ? `await db.select({ id: ${T.table}.id, name: ${T.table}.${T.label} }).from(${T.table}).orderBy(asc(${T.table}.id))`
        : null
  const schema = [C, E, N.MARK, N.STATUS, ...(N.repeat ? [SER] : []), ...(T ? [T.table] : [])]
  return `// ${pascal(words(C))}: the staff side, generated by \`crmrails add classes\`. Rules live in app/api/${N.helper}.ts.
// A front desk: everyone signed in reads and changes every ${words(N.c)} (app/db/${C}.ts is marked crmrails:team-edit)${T ? `, except a
// teacher: they see and change only the ${words(C)} they teach (seenBy / classFor / teachesOnly)` : ''}. Attendance: the whole ${words(N.c)} at once.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { ${N.repeat ? 'and, ' : ''}asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${schema.join(', ')} } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { notFound } from './_owned'
import { logActivity } from '${N.logFrom}'
import { addDays, appTz, localDate, localTime } from './_zone'
import { ${helpers.join(', ')} } from './${N.helper}'

const date = z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/, 'a date like 2026-05-01')
${N.repeat ? "const clock = z.string().regex(/^([01]\\d|2[0-3]):[0-5]\\d$/, 'a time like 18:00')\nconst minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))\nconst hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`\n" : ''}const MINUTE = 60_000

const classInput = z.object({
  title: z.string().trim().min(1).max(200),
  startsAt: z.coerce.date(),
  minutes: z.number().int().min(5).max(1440),
  ${ck}: ${capZ},
${T ? `  ${tk}: z.number().int().nullable().optional(),\n` : ''}  note: z.string().trim().max(2000).nullable().optional(),
})
const classChange = classInput.partial().extend({ status: z.enum(${N.STATUS}).optional() })
const placeInput = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.union([z.literal(''), z.email().max(200)]).nullable().optional(),
  phone: z.string().trim().max(50).nullable().optional(),
})
const attendanceInput = z.object({ marks: z.array(z.object({ id: z.number().int(), attendance: z.enum(${N.MARK}).nullable() })).min(1).max(1000) })
${
  N.repeat
    ? `const seriesInput = z.object({
  title: z.string().trim().min(1).max(200),
  weekday: z.number().int().min(1).max(7),
  time: clock,
  minutes: z.number().int().min(5).max(1440),
  ${ck}: ${capZ},
${T ? `  ${tk}: z.number().int().nullable().optional(),\n` : ''}  from: date,
  until: date.nullable().optional(),
  note: z.string().trim().max(2000).nullable().optional(),
})
// A series keeps its weekday and first date; to move it to another day, end it and start a new one.
const seriesChange = seriesInput.omit({ weekday: true, from: true }).partial()
`
    : ''
}const summary = (r: { title: string; startsAt: Date }) => \`\${r.title}, \${localDate(r.startsAt)} \${localTime(r.startsAt)}\`

/** The place \`id\` if \`user\` sees its ${words(N.c)}; 404 otherwise. */
async function placeFor(user: Env['Variables']['user'], id: number) {
  const [place] = await db.select().from(${E}).where(eq(${E}.id, id))
  if (!place) notFound('place')
  await classFor(user, place.${N.key})
  return place
}

export const ${N.routes} = new Hono<Env>()
  .use('*', requireUser)
  // ?from=&to= (local dates; this day and the 6 after when left out): the ${words(C)} the user sees, with places taken and left
  .get('/', query(z.object({ from: date.optional(), to: date.optional() })), async (c) => {
    const user = c.get('user')
    const q = c.req.valid('query')
    const from = q.from ?? localDate(new Date())
    const to = q.to && q.to >= from && q.to <= addDays(from, 92) ? q.to : addDays(from, 6)
    return c.json({ from, to, tz: appTz(), mine: await teachesOnly(user), ${N.C}: await listClasses(from, to, await seenBy(user))${teacherList ? `, teachers: ${teacherList}` : ''}${cap.n ? ', capacity: CAPACITY' : ''} })
  })
  // One ${words(N.c)}: { minutes } is its length; a teacher adds only their own
  .post('/', body(classInput), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
${T ? `    await assertTeacher(user, data.${tk} ?? null)\n` : ''}    const row = await saveClass({ title: data.title, startsAt: data.startsAt, endsAt: new Date(data.startsAt.getTime() + data.minutes * MINUTE), ${ck}: data.${ck}${cap.n ? ' ?? CAPACITY' : ''},${T ? ` ${tk}: data.${tk} ?? null,` : ''} note: data.note ?? null })
    await logActivity(user, '${N.c}', row.id, 'created', summary(row))
    return c.json(row)
  })
${
  N.repeat
    ? `  // Series the user sees, by weekday and time
  .get('/series', async (c) => {
    const rows = await db.select().from(${SER}).where(await seriesSeenBy(c.get('user'))).orderBy(asc(${SER}.weekday), asc(${SER}.startMinutes))
    return c.json({ series: rows.map((s) => ({ ...s, time: hhmm(s.startMinutes) })) })
  })
  // A weekly series: its ${words(C)} are made WEEKS_AHEAD weeks ahead at once (app/api/${N.helper}.ts)
  .post('/series', body(seriesInput), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
${T ? `    await assertTeacher(user, data.${tk} ?? null)\n` : ''}    if (data.until && data.until < data.from) throw new HTTPException(400, { message: 'until: a date on or after from' })
    const [s] = await db
      .insert(${SER})
      .values({ title: data.title, weekday: data.weekday, startMinutes: minutesOf(data.time), minutes: data.minutes, ${ck}: data.${ck}${cap.n ? ' ?? CAPACITY' : ''},${T ? ` ${tk}: data.${tk} ?? null,` : ''} fromDate: data.from, untilDate: data.until ?? null, note: data.note ?? null, createdBy: user.id })
      .returning()
    const made = await makeSessions(s)
    await logActivity(user, '${N.c} series', s.id, 'created', \`\${s.title}: \${made} ${words(C)}\`)
    return c.json({ ...s, time: hhmm(s.startMinutes), made })
  })
  // Change a series: its ${words(C)} not started and not changed on their own follow; { until } ends it
  .patch('/series/:id', body(seriesChange), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const data = c.req.valid('json')
    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })
    const [before] = await db.select().from(${SER}).where(and(eq(${SER}.id, id), await seriesSeenBy(user)))
    if (!before) notFound('series')
${T ? `    if (data.${tk} !== undefined) await assertTeacher(user, data.${tk})\n` : ''}    if (data.until && data.until < before.fromDate) throw new HTTPException(400, { message: 'until: a date on or after from' })
    const { time, until, ...rest } = data
    const [s] = await db
      .update(${SER})
      .set({ ...rest, ...(time ? { startMinutes: minutesOf(time) } : {}), ...(until !== undefined ? { untilDate: until } : {}) })
      .where(eq(${SER}.id, id))
      .returning()
    const changed = await applySeries(s)
    await logActivity(user, '${N.c} series', id, 'updated', \`\${s.title}: \${changed} ${words(C)} changed\`)
    return c.json({ ...s, time: hhmm(s.startMinutes), changed })
  })
  // End a series today: its later ${words(C)} go (cancelled when someone has a place); the past ones stay
  .delete('/series/:id', async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [before] = await db.select().from(${SER}).where(and(eq(${SER}.id, id), await seriesSeenBy(user)))
    if (!before) notFound('series')
    // Its last date is yesterday (before fromDate for a series that has not begun): from today on nothing is made.
    const [s] = await db.update(${SER}).set({ untilDate: addDays(localDate(new Date()), -1) }).where(eq(${SER}.id, id)).returning()
    const changed = await applySeries(s)
    await logActivity(user, '${N.c} series', id, 'updated', \`\${s.title}: ended, \${changed} ${words(C)} removed or cancelled\`)
    return c.json({ ok: true, changed })
  })
`
    : ''
}  // A person's place: cancel it (the first on the waitlist moves up)
  .post('/enrollments/:id/cancel', async (c) => {
    const user = c.get('user')
    const place = await placeFor(user, Number(c.req.param('id')))
    const done = await cancelSpot(place.id)
    await logActivity(user, '${N.c}', place.${N.key}, 'updated', \`\${place.name}: place cancelled\${done.promoted.length ? \`; moved up: \${done.promoted.map((p) => p.name).join(', ')}\` : ''}\`)
    return c.json({ place: shownPlace(done.place), promoted: done.promoted.map(shownPlace) })
  })
  // One ${words(N.c)} with its roster (enrolled, waitlist, cancelled; attendance)
  .get('/:id', async (c) => {
    const row = await classFor(c.get('user'), Number(c.req.param('id')))
    return c.json({ ...withCounts(row, (await countsOf([row.id])).get(row.id)!), people: await rosterOf(row.id)${teacherList ? `, teachers: ${teacherList}` : ''} })
  })
  // Change one ${words(N.c)} (title, startsAt, minutes, ${ck}${T ? `, ${tk}` : ''}, note) or cancel it ({ status: 'cancelled' })${N.repeat ? '; it then keeps its changes when its series changes' : ''}
  .patch('/:id', body(classChange), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const data = c.req.valid('json')
    if (!Object.keys(data).length) throw new HTTPException(400, { message: 'nothing to change: send at least one field' })
    const before = await classFor(user, id)
${T ? `    if (data.${tk} !== undefined) await assertTeacher(user, data.${tk})\n` : ''}    const startsAt = data.startsAt ?? before.startsAt
    const minutes = data.minutes ?? Math.round((before.endsAt.getTime() - before.startsAt.getTime()) / MINUTE)
    const row = await saveClass(
      {
        title: data.title ?? before.title,
        startsAt,
        endsAt: new Date(startsAt.getTime() + minutes * MINUTE),
        ${ck}: data.${ck} ?? before.${ck},${T ? `\n        ${tk}: data.${tk} !== undefined ? data.${tk} : before.${tk},` : ''}
        note: data.note !== undefined ? data.note : before.note,
        status: data.status ?? before.status,${N.repeat ? '\n        custom: true,' : ''}
      },
      id,
    )
    await logActivity(user, '${N.c}', id, 'updated', summary(row) + (row.status !== before.status ? \` → \${row.status}\` : ''))
    return c.json(row)
  })
  // Only ${N.aC} nobody has a place in${N.repeat ? ' and that is not part of a series (a deleted date of a series would come back): cancel it instead' : ''}
  .delete('/:id', async (c) => {
    const user = c.get('user')
    const row = await classFor(user, Number(c.req.param('id')))
${N.repeat ? `    if (row.seriesId !== null) throw new HTTPException(409, { message: 'this class is part of a series: cancel it instead' })\n` : ''}    if ((await rosterOf(row.id)).some((p) => p.status !== 'cancelled')) throw new HTTPException(409, { message: 'people have places in this class: cancel it instead' })
    await db.delete(${C}).where(eq(${C}.id, row.id))
    await logActivity(user, '${N.c}', row.id, 'deleted', summary(row))
    return c.json({ ok: true })
  })
  // Staff give someone a place (or a place on the waitlist); 409 when full${N.waitlist ? ' and there is no waitlist' : ''} or they have one
  .post('/:id/enrollments', body(placeInput), async (c) => {
    const user = c.get('user')
    const row = await classFor(user, Number(c.req.param('id')))
    const data = c.req.valid('json')
    const place = await enroll({ ${N.key}: row.id, name: data.name, email: data.email || null, phone: data.phone || null, createdBy: user.id })
    ${N.path ? 'const link = place.email ? await issueLink(place.id) : null\n    await sendConfirmation(place, row, link)' : 'await sendConfirmation(place, row, null)'}
    await logActivity(user, '${N.c}', row.id, 'updated', \`\${place.name}: \${place.status}\`)
    return c.json(shownPlace(place))
  })
  // Attendance of the whole ${words(N.c)} at once: { marks: [{ id, attendance: 'present' | 'absent' | null }] } for its enrolled people
  .put('/:id/attendance', body(attendanceInput), async (c) => {
    const user = c.get('user')
    const row = await classFor(user, Number(c.req.param('id')))
    const { marks } = c.req.valid('json')
    await markAttendance(row, marks)
    await logActivity(user, '${N.c}', row.id, 'updated', \`attendance: \${marks.filter((m) => m.attendance === 'present').length} present\`)
    return c.json({ ok: true, people: await rosterOf(row.id) })
  })
`
}

// ---------------------------------------------------------------------------- app/api/<path>.ts (public)

function publicApi(N) {
  const { C, T } = N
  const teachers =
    T?.mode === 'table'
      ? `\n    // Teachers' names only (public-read): who teaches what
    const ids = [...new Set(rows.map((r) => r.${T.key}).filter((id): id is number => id !== null))]
    const names = ids.length ? await db.select({ id: ${T.table}.id, name: ${T.table}.${T.label} }).from(${T.table}).where(inArray(${T.table}.id, ids)) : []`
      : ''
  return `// crmrails:public — the class schedule /#/${N.path}: ${words(C)} with their times and places left, a form to take a place (name,
// e-mail, phone), and the private link to cancel it. Generated by \`crmrails add classes\`. Visitors read ${C} (marked crmrails:public-read
// in app/db): titles, times, places left${T?.mode === 'table' ? ` and teachers' names` : ''} — never who else has a place. Every write is rate-limited;
// a filled "website" field is a bot (ok, nothing stored). Rules: app/api/${N.helper}.ts.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
${T?.mode === 'table' ? `import { inArray } from 'drizzle-orm'\nimport { db } from '../db/client'\nimport { ${T.table} } from '../db/schema'\n` : ''}import { rateLimit } from './_guard'
import { appLink, newToken } from './_signin'
import { body, query } from './_validate'
import { localDate, localTime } from './_zone'
import { byLink, cancelSpot, classOf, enroll, issueLink, openClasses, sendConfirmation } from './${N.helper}'

const place = z.object({
  ${N.key}: z.number().int(),
  name: z.string().trim().min(1).max(200),
  email: z.email().max(200),
  phone: z.string().trim().max(50).optional(),
  website: z.string().optional(), // honeypot: hidden in the page, only bots fill it
})

/** What a person sees of their own place: the ${words(N.c)} and their status, nothing about anyone else. */
function placeOf({ place, row }: Awaited<ReturnType<typeof byLink>>) {
  return { status: place.status, name: place.name, title: row.title, ${N.c}Status: row.status, startsAt: row.startsAt.toISOString(), date: localDate(row.startsAt), time: localTime(row.startsAt), endTime: localTime(row.endsAt) }
}

export const ${N.publicRouter} = new Hono()
  // ?from=YYYY-MM-DD (today when left out): { from, ${C}: [{ id, title, startsAt, date, time, endTime, left, full, waitlist }] }
  .get('/', rateLimit({ max: 120, windowSec: 60 }), query(z.object({ from: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional() })), async (c) => {
    const from = c.req.valid('query').from ?? localDate(new Date())
    const rows = await openClasses(from)${teachers}
    return c.json({ from, ${C}: rows${T?.mode === 'table' ? ', teachers: names' : ''} })
  })
  .post('/', rateLimit({ max: 5, windowSec: 600 }), body(place), async (c) => {
    const { website, name, email, phone, ${N.key} } = c.req.valid('json')
    if (website) return c.json({ ok: true, status: 'enrolled' as 'enrolled' | 'waitlist', link: appLink(\`/${N.path}/spot/\${newToken().token}\`) }) // a bot: the same answer, nothing stored
    const taken = await enroll({ ${N.key}, name, email, phone: phone || null, createdBy: null })
    const link = await issueLink(taken.id)
    await sendConfirmation(taken, await classOf(taken.${N.key}), link)
    return c.json({ ok: true, status: taken.status as 'enrolled' | 'waitlist', link })
  })
  // The person's own place, by the private link /#/${N.path}/spot/<token>: see it, cancel it
  .get('/spot/:token', rateLimit({ max: 60, windowSec: 600 }), async (c) => c.json(placeOf(await byLink(c.req.param('token')))))
  .post('/spot/:token/cancel', rateLimit({ max: 10, windowSec: 600 }), async (c) => {
    const found = await byLink(c.req.param('token'))
    if (found.place.status === 'cancelled') throw new HTTPException(409, { message: 'this place is already cancelled' })
    await cancelSpot(found.place.id)
    return c.json(placeOf(await byLink(c.req.param('token'))))
  })
`
}

// ---------------------------------------------------------------------------- app/api/<kind>-<plural>.ts (accounts)

function accountApi(N) {
  const { C, E, acc } = N
  const rk = acc.recordKey
  return `// crmrails:account ${acc.k}
// ${pascal(words(C))} for ${words(acc.k)} accounts (crmrails add classes --accounts ${acc.k}): the schedule with places left, and places for their own
// ${words(singularOf(acc.record))} only — every query of ${E} keeps mine(c.get('account'), ${E}.${rk}); the ${words(singularOf(acc.record))} comes from the account, never the body.
// crmrails check calls each route as another ${words(acc.k)} and as staff, and fails on a leak. Rules: app/api/${N.helper}.ts.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '../db/client'
import { ${[C, E, acc.record].join(', ')} } from '../db/schema'
import { body, query } from './_validate'
import { notFound } from './_owned'
import { localDate, localTime } from './_zone'
import { mine, requireAccount, type AccountEnv } from './_${acc.k}'
import { cancelSpot, classOf, enroll, openClasses, sendConfirmation } from './${N.helper}'

/** What ${an(words(acc.k))} sees of their places: the ${words(N.c)} and the status, not who else has a place. */
const placeFields = { id: ${E}.id, ${N.key}: ${E}.${N.key}, status: ${E}.status, attendance: ${E}.attendance, title: ${C}.title, startsAt: ${C}.startsAt, ${N.c}Status: ${C}.status }

export const ${N.accRoutes} = new Hono<AccountEnv>()
  .use('*', requireAccount)
  // The schedule from ?from= (today when left out): titles, times, places left
  .get('/${C}', query(z.object({ from: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/).optional() })), async (c) => {
    const from = c.req.valid('query').from ?? localDate(new Date())
    return c.json({ from, ${C}: await openClasses(from) })
  })
  // Their own places, the coming ones first
  .get('/${E}', async (c) => {
    const rows = await db
      .select(placeFields)
      .from(${E})
      .innerJoin(${C}, eq(${C}.id, ${E}.${N.key}))
      .where(and(mine(c.get('account'), ${E}.${rk}), gt(${C}.startsAt, new Date(Date.now() - 30 * 86400_000))))
      .orderBy(asc(${C}.startsAt))
    return c.json({ rows: rows.map((r) => ({ ...r, date: localDate(r.startsAt), time: localTime(r.startsAt) })), total: rows.length })
  })
  // A place for the account's own ${words(singularOf(acc.record))}, whatever the body says
  .post('/${E}', body(z.object({ ${N.key}: z.number().int() })), async (c) => {
    const account = c.get('account')
    const [record] = await db.select({ name: ${acc.record}.${acc.label} }).from(${acc.record}).where(eq(${acc.record}.id, account.${rk}))
    if (!record) notFound('${words(singularOf(acc.record))}')
    const place = await enroll({ ${N.key}: c.req.valid('json').${N.key}, name: String(record.name ?? account.name), email: account.email, phone: null, ${rk}: account.${rk}, createdBy: null })
    await sendConfirmation(place, await classOf(place.${N.key}), null)
    return c.json({ id: place.id, ${N.key}: place.${N.key}, status: place.status })
  })
  .post('/${E}/:id/cancel', async (c) => {
    const [place] = await db
      .select({ id: ${E}.id, status: ${E}.status })
      .from(${E})
      .where(and(eq(${E}.id, Number(c.req.param('id'))), mine(c.get('account'), ${E}.${rk})))
    if (!place) notFound('place')
    if (place.status === 'cancelled') throw new HTTPException(409, { message: 'this place is already cancelled' })
    const done = await cancelSpot(place.id)
    return c.json({ id: done.place.id, status: done.place.status })
  })
`
}

// ---------------------------------------------------------------------------- app/jobs/<class>SeriesAhead.ts

function jobFile(N) {
  return `// Job ${N.job}: every day at 03:00 (APP_TZ), each weekly series of ${words(N.C)} adds its classes up to WEEKS_AHEAD weeks ahead.
// Written by \`crmrails add classes --repeat weekly\`; listed in app/jobs/index.ts. A date already made is never made twice (a unique index).
import { extendSeries } from '../api/${N.helper}'
import type { Job } from './_scheduler'

export const ${N.job}: Job = {
  name: '${N.job}',
  every: '1d',
  at: '03:00',
  startsAt: new Date('2020-01-01T00:00:00.000Z'),
  async run({ now }) {
    await extendSeries(now)
  },
}
`
}

function jobTestFile(N) {
  const { C, SER, cap, T } = N
  return `// Job ${N.job}: tests written by \`crmrails add classes\`. crmrails check runs them. The scheduler gets a clock of its own.
import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${C}, ${SER} } from '../db/schema'
import { runJobs } from '../jobs/_scheduler'
import { ${N.job} } from '../jobs/${N.job}'
import { addDays, localDate, weekday } from '../api/_zone'

test('${N.job} adds the next weeks of a series once, also when it runs again', async () => {
  const now = new Date()
  const today = localDate(now)
  const [s] = await db
    .insert(${SER})
    .values({ title: 'Job series', weekday: weekday(addDays(today, 2)), startMinutes: 10 * 60, minutes: 60, ${cap.key}: 5,${T ? ` ${T.key}: null,` : ''} fromDate: today })
    .returning()
  const sessions = () => db.select().from(${C}).where(and(eq(${C}.seriesId, s.id)))
  expect(await sessions()).toHaveLength(0)
  await runJobs([${N.job}], now)
  const made = (await sessions()).length
  expect(made).toBeGreaterThanOrEqual(8)
  await runJobs([${N.job}], new Date(now.getTime() + 1000))
  await runJobs([${N.job}], new Date(now.getTime() + 2 * 86400_000))
  const after = await sessions()
  expect(after.length).toBeLessThanOrEqual(made + 1)
  expect(new Set(after.map((r) => r.seriesDate)).size).toBe(after.length)
})
`
}

// ---------------------------------------------------------------------------- app/test/<plural>.test.ts

function testFile(N) {
  const { C, E, cap, T, acc } = N
  const ck = cap.key
  const tk = T?.key
  const L = []
  const usersMode = T?.mode === 'users'
  const tableTeacher = T?.mode === 'table'
  L.push(`// ${pascal(words(C))}: tests written by \`crmrails add classes\`. crmrails check runs them.
// The rules: places in one transaction (two people racing for the last place), one place per person and ${words(N.c)}, no joining a
// started ${words(N.c)}${N.waitlist ? ', the waitlist moves up on a cancel' : ''}${N.path ? ', the public schedule shows places left and no names, the cancel link' : ''}, attendance for the whole
// ${words(N.c)}${T ? ', a teacher sees only their own' : ''}${N.repeat ? ', weekly series' : ''}${acc ? `, ${acc.k} accounts take places for their own ${words(singularOf(acc.record))} only` : ''}. Add the business's own rules here.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { ${['mailOutbox', C, E, ...(tableTeacher ? [T.table] : []), ...(acc ? [`${acc.k}Accounts`, `${acc.k}Sessions`, acc.record] : [])].join(', ')} } from '../db/schema'
import { addDays, localDate, zonedTime } from '../api/_zone'
${acc ? `import { api } from '../api'\nimport { COOKIE } from '../api/_${acc.k}'\n` : ''}import { anon, as${tableTeacher || acc ? ', seed' : ''} } from './harness'

const later = (days: number) => addDays(localDate(new Date()), days)
// A moment on the local day later(days) (APP_TZ), so the class is on that day whatever the time of the test run.
const inDays = (days: number, hour = 18) => zonedTime(later(days), hour * 60).toISOString()
let people = 0
const person = (name = 'Person') => {
  people++
  return { name: \`\${name} \${people}\`, email: \`person-\${people}-\${crypto.randomUUID().slice(0, 6)}@example.test\`, phone: '+1 555 0100' }
}

/** ${an(words(N.c)).replace(/^a/, 'A')} \`days\` from now with \`places\` places, added by an admin${T ? ' (taught by `teacher` when given)' : ''}. */
async function newClass(days: number, places: number${T ? ', teacher: number | null = null' : ''}) {
  const admin = as('admin')
  const res = await admin.request('POST', '/${C}', { title: 'Test class', startsAt: inDays(days), minutes: 60, ${ck}: places${T ? `, ${tk}: teacher` : ''} })
  expect(res.status).toBe(200)
  return { admin, id: res.body.id as number }
}
const placesOf = (id: number) => db.select().from(${E}).where(eq(${E}.${N.key}, id))
const join = async (id: number, who = person()) => (await as('manager')).request('POST', \`/${C}/\${id}/enrollments\`, who)
`)
  L.push(`test('places: two people race for the last place: one gets it, the other ${N.waitlist ? 'goes on the waitlist' : 'gets 409'}; nobody gets two', async () => {
  const k = await newClass(3, 2)
  expect((await join(k.id)).status).toBe(200)
  const race = await Promise.all([join(k.id, person('Ann')), join(k.id, person('Bob'))])
  ${N.waitlist ? "expect(race.map((r) => r.status)).toEqual([200, 200])\n  expect(race.map((r) => r.body.status).sort()).toEqual(['enrolled', 'waitlist'])" : 'expect(race.map((r) => r.status).sort()).toEqual([200, 409])'}
  expect(placesOf(k.id).filter((p) => p.status === 'enrolled')).toHaveLength(2)
  const day = (await k.admin.request('GET', \`/${C}?from=\${later(3)}&to=\${later(3)}\`)).body.${C}.find((r: { id: number }) => r.id === k.id)
  expect(day.left).toBe(0)
  expect(day.enrolled).toBe(2)
})

test('one place per person and ${words(N.c)}: the same e-mail again is 409; after a cancel they may come back', async () => {
  const k = await newClass(4, 5)
  const who = person()
  const first = await join(k.id, who)
  expect(first.status).toBe(200)
  expect((await join(k.id, { ...who, email: who.email.toUpperCase() })).status).toBe(409)
  expect((await as('manager').request('POST', \`/${C}/enrollments/\${first.body.id}/cancel\`)).status).toBe(200)
  const again = await join(k.id, who)
  expect(again.status).toBe(200)
  expect(again.body.id).toBe(first.body.id)
  expect(placesOf(k.id)).toHaveLength(1)
})

test('nobody joins or leaves ${N.aC} that has started or is cancelled', async () => {
  const k = await newClass(5, 5)
  const taken = await join(k.id)
  await db.update(${C}).set({ startsAt: new Date(Date.now() - 60_000) }).where(eq(${C}.id, k.id))
  expect((await join(k.id)).status).toBe(409)
  expect((await as('manager').request('POST', \`/${C}/enrollments/\${taken.body.id}/cancel\`)).status).toBe(409)
  const other = await newClass(5, 5)
  expect((await k.admin.request('PATCH', \`/${C}/\${other.id}\`, { status: 'cancelled' })).status).toBe(200)
  expect((await join(other.id)).status).toBe(409)
})

test('fewer places than people enrolled is refused; ${N.waitlist ? 'more places move people up from the waitlist' : 'more places let more people in'}', async () => {
  const k = await newClass(6, 1)
  await join(k.id)
  expect((await k.admin.request('PATCH', \`/${C}/\${k.id}\`, { ${ck}: 0 })).status).toBe(400)
  ${N.waitlist ? `const waiting = await join(k.id)
  expect(waiting.body.status).toBe('waitlist')
  expect((await k.admin.request('PATCH', \`/${C}/\${k.id}\`, { ${ck}: 2 })).status).toBe(200)
  expect(placesOf(k.id).find((p) => p.id === waiting.body.id)?.status).toBe('enrolled')
  // The waitlist e-mail, then "a place opened"
  expect(await db.select().from(mailOutbox).where(eq(mailOutbox.to, waiting.body.email))).toHaveLength(2)` : `expect((await join(k.id)).status).toBe(409)
  expect((await k.admin.request('PATCH', \`/${C}/\${k.id}\`, { ${ck}: 2 })).status).toBe(200)
  expect((await join(k.id)).status).toBe(200)`}
  await join(k.id)
  const enrolled = placesOf(k.id).filter((p) => p.status === 'enrolled').length
  if (enrolled > 1) expect((await k.admin.request('PATCH', \`/${C}/\${k.id}\`, { ${ck}: 1 })).status).toBe(409)
})

test('attendance: the whole ${words(N.c)} at once, enrolled people only, from an hour before the start', async () => {
  const k = await newClass(2, 5)
  const a = (await join(k.id)).body
  const b = (await join(k.id)).body
  const marks = [
    { id: a.id, attendance: 'present' },
    { id: b.id, attendance: 'absent' },
  ]
  expect((await k.admin.request('PUT', \`/${C}/\${k.id}/attendance\`, { marks })).status).toBe(409)
  await db.update(${C}).set({ startsAt: new Date(Date.now() + 30 * 60_000) }).where(eq(${C}.id, k.id))
  const done = await k.admin.request('PUT', \`/${C}/\${k.id}/attendance\`, { marks })
  expect(done.status).toBe(200)
  expect(placesOf(k.id).map((p) => p.attendance).sort()).toEqual(['absent', 'present'])
  const other = await newClass(2, 5)
  const stranger = (await join(other.id)).body
  expect((await k.admin.request('PUT', \`/${C}/\${k.id}/attendance\`, { marks: [{ id: stranger.id, attendance: 'present' }] })).status).toBe(404)
  expect((await anon().request('PUT', \`/${C}/\${k.id}/attendance\`, { marks })).status).toBe(401)
})
`)
  if (N.waitlist) {
    L.push(`test('waitlist: a cancel moves the first one up and tells them by e-mail', async () => {
  const k = await newClass(7, 1)
  const first = (await join(k.id)).body
  const second = (await join(k.id, person('Second'))).body
  const third = (await join(k.id, person('Third'))).body
  expect([first.status, second.status, third.status]).toEqual(['enrolled', 'waitlist', 'waitlist'])
  const res = await as('manager').request('POST', \`/${C}/enrollments/\${first.id}/cancel\`)
  expect(res.status).toBe(200)
  expect(res.body.promoted.map((p: { id: number }) => p.id)).toEqual([second.id])
  const now = placesOf(k.id)
  expect(now.find((p) => p.id === second.id)?.status).toBe('enrolled')
  expect(now.find((p) => p.id === third.id)?.status).toBe('waitlist')
  // The waitlist e-mail, then "a place opened"
  expect(await db.select().from(mailOutbox).where(eq(mailOutbox.to, second.email))).toHaveLength(2)
})
`)
  }
  if (T && (usersMode || T.userKey)) {
    const mk = usersMode ? (who) => `${who}.user.id` : (who) => `seed(${T.table}, { ${T.userKey}: ${who}.user.id }).id`
    L.push(`test('a teacher sees and changes only their own ${words(C)}; the front desk sees all', async () => {
  const teacherA = as('manager')
  const teacherB = as('manager')
  const a = ${mk('teacherA')}
  const b = ${mk('teacherB')}
  const mineA = await newClass(8, 5, a)
  const mineB = await newClass(8, 5, b)
  const who = person('Roster Secret')
  await join(mineA.id, who)
  const seen = (await teacherB.request('GET', \`/${C}?from=\${later(7)}&to=\${later(9)}\`)).body
  expect(seen.mine).toEqual([b])
  expect(seen.${C}.map((r: { id: number }) => r.id)).toEqual([mineB.id])
  expect((await teacherB.request('GET', \`/${C}/\${mineA.id}\`)).status).toBe(404)
  expect((await teacherB.request('PATCH', \`/${C}/\${mineA.id}\`, { title: 'Taken over' })).status).toBe(404)
  expect((await teacherB.request('POST', \`/${C}/\${mineA.id}/enrollments\`, person())).status).toBe(404)
  const place = placesOf(mineA.id)[0]
  expect((await teacherB.request('POST', \`/${C}/enrollments/\${place.id}/cancel\`)).status).toBe(404)
  expect((await teacherB.request('POST', '/${C}', { title: 'Not mine', startsAt: inDays(8), minutes: 60, ${ck}: 5, ${tk}: a })).status).toBe(403)
  const own = (await teacherA.request('GET', \`/${C}/\${mineA.id}\`)).body
  expect(own.people.map((p: { name: string }) => p.name)).toEqual([who.name])
  const desk = (await as('manager').request('GET', \`/${C}?from=\${later(7)}&to=\${later(9)}\`)).body
  expect(desk.mine).toBeNull()
  expect(desk.${C}.map((r: { id: number }) => r.id)).toEqual(expect.arrayContaining([mineA.id, mineB.id]))
})
`)
  }
  if (N.path) {
    L.push(`test('the public schedule shows times and places left, no names or e-mails; a visitor takes a place and cancels it by the link', async () => {
  const k = await newClass(9, 2)
  const secret = person('Secret Visitor')
  await join(k.id, secret)
  const url = \`/${N.path}?from=\${later(9)}\`
  const before = (await anon().request('GET', url)).body
  const text = JSON.stringify(before)
  expect(text).not.toContain('Secret')
  expect(text).not.toContain(secret.email)
  const row = before.${C}.find((r: { id: number }) => r.id === k.id)
  expect(row.left).toBe(1)
  const sent = await anon().request('POST', '/${N.path}', { ${N.key}: k.id, name: 'Visitor', email: \`visitor-\${crypto.randomUUID()}@example.test\` })
  expect(sent.status).toBe(200)
  expect(sent.body.status).toBe('enrolled')
  const token = String(sent.body.link).split('/').pop()
  expect((await anon().request('GET', url)).body.${C}.find((r: { id: number }) => r.id === k.id).full).toBe(true)
  expect((await anon().request('GET', \`/${N.path}/spot/\${token}\`)).body.status).toBe('enrolled')
  expect((await anon().request('GET', '/${N.path}/spot/not-a-token')).status).toBe(404)
  expect((await anon().request('POST', '/${N.path}/spot/not-a-token/cancel')).status).toBe(404)
  expect((await anon().request('POST', \`/${N.path}/spot/\${token}/cancel\`)).status).toBe(200)
  expect((await anon().request('GET', \`/${N.path}/spot/\${token}\`)).body.status).toBe('cancelled')
  expect((await anon().request('GET', url)).body.${C}.find((r: { id: number }) => r.id === k.id).left).toBe(1)
  expect((await anon().request('GET', '/${C}')).status).toBe(401)
})

test('public: a bot that fills the hidden field gets ok and takes nothing; one address is rate-limited', async () => {
  const k = await newClass(10, 5)
  const bot = await anon().request('POST', '/${N.path}', { ${N.key}: k.id, name: 'Bot', email: 'bot@example.test', website: 'spam.example' })
  expect(bot.body.ok).toBe(true)
  expect(placesOf(k.id)).toHaveLength(0)
  let last = 0
  for (let i = 0; i < 6; i++) last = (await anon({ ip: '203.0.113.9' }).request('POST', '/${N.path}', { ${N.key}: k.id, name: 'Bot', email: 'bot@example.test', website: 'x' })).status
  expect(last).toBe(429)
})
`)
  }
  if (N.repeat) {
    L.push(`test('a weekly series makes its ${words(C)} ahead; one changed on its own keeps its changes when the series changes', async () => {
  const admin = as('admin')
  const made = await admin.request('POST', '/${C}/series', { title: 'Weekly', weekday: 2, time: '18:00', minutes: 60, ${ck}: 4, from: later(0) })
  expect(made.status).toBe(200)
  expect(made.body.made).toBeGreaterThanOrEqual(8)
  const rows = async () => (await db.select().from(${C}).where(eq(${C}.seriesId, made.body.id))).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
  const [first, second] = rows()
  expect(first.endsAt.getTime() - first.startsAt.getTime()).toBe(60 * 60_000)
  expect((await admin.request('PATCH', \`/${C}/\${first.id}\`, { title: 'Special', ${ck}: 9 })).status).toBe(200)
  expect((await admin.request('PATCH', \`/${C}/series/\${made.body.id}\`, { title: 'Renamed', time: '19:00' })).status).toBe(200)
  const after = rows()
  expect(after.find((r) => r.id === first.id)?.title).toBe('Special')
  expect(after.find((r) => r.id === second.id)?.title).toBe('Renamed')
  expect(after.find((r) => r.id === second.id)?.startsAt.getTime()).toBe(second.startsAt.getTime() + 60 * 60_000)
  expect((await admin.request('DELETE', \`/${C}/\${second.id}\`)).status).toBe(409)
  expect((await admin.request('PATCH', \`/${C}/series/\${made.body.id}\`, {})).status).toBe(400)
  expect((await admin.request('DELETE', \`/${C}/series/\${made.body.id}\`)).status).toBe(200)
  expect(rows().filter((r) => r.startsAt > new Date() && r.status === 'scheduled')).toHaveLength(0)
})
`)
  }
  if (acc) {
    L.push(`test('${acc.k} accounts take places for their own ${words(singularOf(acc.record))} only, whatever the body says', async () => {
  // Two ${acc.k} accounts, signed in with a session row each (app/test/${acc.k}-accounts.test.ts tests the sign-in itself).
  const account = async (n: number) => {
    const record = seed(${acc.record})
    const [row] = await db.insert(${acc.k}Accounts).values({ ${acc.recordKey}: record.id, email: \`${acc.k}-\${n}-\${crypto.randomUUID().slice(0, 6)}@example.test\`, name: \`Account \${n}\`, passwordHash: 'x' }).returning()
    const sid = crypto.randomUUID()
    await db.insert(${acc.k}Sessions).values({ id: sid, accountId: row.id, expiresAt: new Date(Date.now() + 86400_000) })
    const send = async (method: string, path: string, json?: unknown) => {
      const res = await api.request(\`/api/${N.accFile}\${path}\`, { method, headers: { 'content-type': 'application/json', cookie: \`\${COOKIE}=\${sid}\` }, body: json === undefined ? undefined : JSON.stringify(json) }, { ip: \`account-\${n}\` })
      return { status: res.status, body: await res.json() }
    }
    return { record, send }
  }
  const k = await newClass(11, 5)
  const one = await account(1)
  const two = await account(2)
  const schedule = await one.send('GET', \`/${C}?from=\${later(11)}\`)
  expect(schedule.body.${C}.some((r: { id: number }) => r.id === k.id)).toBe(true)
  const mine = await one.send('POST', '/${E}', { ${N.key}: k.id, ${acc.recordKey}: two.record.id })
  expect(mine.status).toBe(200)
  expect(placesOf(k.id)[0].${acc.recordKey}).toBe(one.record.id)
  expect((await one.send('POST', '/${E}', { ${N.key}: k.id })).status).toBe(409)
  expect((await one.send('GET', '/${E}')).body.rows.map((r: { id: number }) => r.id)).toEqual([mine.body.id])
  expect((await two.send('GET', '/${E}')).body.rows).toEqual([])
  expect((await two.send('POST', \`/${E}/\${mine.body.id}/cancel\`)).status).toBe(404)
  expect((await one.send('POST', \`/${E}/\${mine.body.id}/cancel\`)).status).toBe(200)
  expect((await as('manager').request('GET', '/${N.accFile}/${E}')).status).toBe(401)
})
`)
  }
  return awaitHelpers(L.join('\n'), ['as', 'seed', 'newOrg', 'placesOf', 'rows'])
}

// ---------------------------------------------------------------------------- Russian texts

function addRussian(root, N, title) {
  const have = localeKeys(root)
  const add = { ...Object.fromEntries([pascal(words(N.C)), pascal(words(N.c)), title, words(N.c), ...(N.T?.mode === 'table' ? [N.T.title] : [])].map((en) => [en, null])), ...CLASSES_RU }
  for (const [en, ru] of Object.entries(add)) {
    if (have.has(en) || /[^\x00-\x7f]/.test(en)) continue
    insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: ru ? `${lit(en)}: ${lit(ru)},` : `${lit(en)}: ${lit(en)}, // TODO translate` })
    have.add(en)
  }
}
