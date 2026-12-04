// crmrails add reminder <table>.<date field> --before 1d --to owner|<email field>|<link field> [--when field=value[,value]] [--at 09:00] [--name <name>]
// crmrails add job <name> --every 15m|1h|1d|1w|1mo [--at 09:00] [--day 1]
// Reminders: a message through notify() (app/api/_notify.ts: e-mail, or the person's channel) once per row and date. Jobs: a function run once per scheduled
// moment. Both run in the app process (app/jobs/index.ts, started by server.ts); times are local to APP_TZ. The first one
// copies template/jobs (the scheduler and its two tables) and app/api/_zone.ts. Each writes its file and a test.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { copyDir, findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { awaitHelpers } from '../lib/awaits.mjs'
import { an, findTable, labelOf, lit, localeKeys, singularOf, tr } from './entity.mjs'
import { ZONE, bookingAsEntity } from './booking.mjs'
import { classesAsEntity } from './classes.mjs'

const JOBS_DIR = join(FRAMEWORK_ROOT, 'template', 'jobs')

const REMINDER_USAGE = `usage: crmrails add reminder <table>.<date field> --before 1d|--after 1d --to owner|<email field>|<link field> [--when field=value[,value]] [--at 09:00] [--name <name>]
  --before  how long before the date: 30m, 2h, 1d, 1w
  --after   how long after the date has passed, while --when still holds (overdue returns, unpaid fees); goes out up to
            30 days late if the app was off
  --to      owner (the row's owner; on a --shared table the person who added it), an email field of the row,
            or a link field whose table has an email field (client:ref:clients → the client's email; a link to users → that user)
  --when    only rows with these values: stage=open, stage=open,review, stage!=closed, paid=false, returnedOn=none
            (empty), returnedOn!=none (repeat for more)
  --at      for a date field (a whole day): the local time (APP_TZ) the reminder goes out on its day; default 09:00
  examples: crmrails add reminder matters.deadline --before 2d --to owner --when stage=open
            crmrails add reminder loans.dueOn --after 1d --to member --when status=out`

const JOB_USAGE = `usage: crmrails add job <name> --every 15m|1h|1d|1w|1mo [--at 09:00] [--day 1]
  --every   15m, 2h: from local midnight; 1d, 1w, 1mo: at --at (local time, APP_TZ; default 00:00)
  --day     1w: 1 (Monday) … 7; 1mo: 1 … 28. Default 1
  example: crmrails add job monthlyRent --every 1mo --day 1 --at 09:00`

const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const words = (s) => snake(s).replace(/_/g, ' ')

/** --name value, --name=value; flags without a value are refused. */
function readOptions(argv, names, usage, repeat = []) {
  const out = { args: [] }
  for (const n of repeat) out[n] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const opt = a.match(/^--([a-z-]+)/)?.[1]
    if (!opt) {
      out.args.push(a)
      continue
    }
    if (!names.includes(opt)) throw new Error(`unknown option ${a}\n${usage}`)
    const v = a.includes('=') ? a.slice(opt.length + 3) : argv[++i]
    if (v === undefined || v === '') throw new Error(`${a} needs a value\n${usage}`)
    if (repeat.includes(opt)) out[opt].push(v)
    else out[opt] = v
  }
  return out
}

/** '30m', '2h', '1d', '1w' → milliseconds. */
export function parseBefore(text) {
  const m = String(text).match(/^(\d+)(m|h|d|w)$/)
  if (!m || Number(m[1]) < 1) throw new Error(`--before ${text}: write a length like 30m, 2h, 1d or 1w`)
  const ms = Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2]]
  if (ms > 366 * 86_400_000) throw new Error(`--before ${text}: at most a year`)
  return ms
}

/** '09:00' → minutes after midnight. */
function minutesOf(text, flag) {
  const m = String(text).match(/^(\d{1,2}):(\d{2})$/)
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`${flag} ${text}: write a time like 09:00`)
  return Number(m[1]) * 60 + Number(m[2])
}

/** The ms expression a person reads: 86_400_000 → '24 * 60 * 60_000'. */
const msCode = (ms) => {
  const times = (n, unit) => (n === 1 ? unit : `${n} * ${unit}`)
  if (ms % 86_400_000 === 0) return times(ms / 86_400_000, '24 * 60 * 60_000')
  if (ms % 3_600_000 === 0) return times(ms / 3_600_000, '60 * 60_000')
  return times(ms / 60_000, '60_000')
}

// ---------------------------------------------------------------------------- the scheduler, once per app

/**
 * The scheduler (template/jobs), app/api/_zone.ts, the start line in server.ts and the .env.example lines, unless the app
 * has them. Returns what it did, for the summary.
 */
export function ensureJobs(root) {
  const done = []
  if (!existsSync(join(root, 'app', 'jobs', 'index.ts'))) {
    if (findTable(root, 'jobRuns') || findTable(root, 'remindersSent')) throw new Error('app/db already has a table named jobRuns or remindersSent; rename it first')
    copyDir(JOBS_DIR, root)
    insertAtMarker(root, { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './jobs'` })
    done.push('app/jobs/index.ts app/jobs/_scheduler.ts app/db/jobs.ts (the scheduler, new)')
  }
  const zone = join(root, 'app', 'api', '_zone.ts')
  if (!existsSync(zone)) {
    writeFileSync(zone, ZONE)
    done.push('app/api/_zone.ts')
  }
  const serverPath = join(root, 'server.ts')
  const server = readFileSync(serverPath, 'utf8')
  if (!server.includes('startScheduler()')) {
    insertAtMarker(root, { file: 'server.ts', marker: 'server-imports', line: `import { startScheduler } from './app/jobs'` })
    const text = readFileSync(serverPath, 'utf8')
    if (text.includes('// crmrails:server-start')) insertAtMarker(root, { file: 'server.ts', marker: 'server-start', line: 'startScheduler()' })
    else if (text.includes('\nretryFailedMail()\n')) writeFileSync(serverPath, text.replace('\nretryFailedMail()\n', '\nretryFailedMail()\nstartScheduler()\n'))
    else throw new Error('server.ts: cannot find where the server starts; add startScheduler() (from ./app/jobs) after runMigrations()')
    done.push('server.ts starts the scheduler')
  }
  const envExample = join(root, '.env.example')
  if (existsSync(envExample)) {
    let env = readFileSync(envExample, 'utf8')
    if (!env.includes('APP_TZ')) env = env.trimEnd() + `\n\n# Time zone of the business (bookings, reminders, scheduled jobs); UTC when unset\n# APP_TZ=Europe/Moscow\n`
    if (!env.includes('SCHEDULER=')) env = env.trimEnd() + `\n\n# Reminders and scheduled jobs (app/jobs) run inside the app process; off in this process with:\n# SCHEDULER=off\n`
    writeFileSync(envExample, env)
  }
  return done
}

// ---------------------------------------------------------------------------- add reminder

/** The Russian texts of the reminder e-mail, added to app/locales/ru.ts once. */
const REMINDER_RU = { 'Reminder: {what}, {field} {when}': 'Напоминание: {what}, {field} {when}' }

function parseReminder(argv, root, config) {
  const o = readOptions(argv, ['before', 'after', 'to', 'when', 'at', 'name'], REMINDER_USAGE, ['when'])
  if (o.before && o.after) throw new Error('--before or --after, not both: add two reminders')
  const after = o.after !== undefined
  if (after) o.before = o.after
  if (o.args.length !== 1 || !o.before || !o.to) throw new Error(REMINDER_USAGE)
  const m = o.args[0].match(/^([a-z][a-zA-Z0-9]*)\.([a-z][a-zA-Z0-9]*)$/)
  if (!m) throw new Error(`"${o.args[0]}": write <table>.<date field>, e.g. matters.deadline\n${REMINDER_USAGE}`)
  const [, table, fieldName] = m
  // A booking table (crmrails add booking) reminds its client: appointments.startsAt --to clientEmail --when status=booked.
  // So does the places table of crmrails add classes: classEnrollments.startsAt --to email --when status=enrolled.
  const ent = config.entities?.[table] ?? bookingAsEntity(config, table) ?? classesAsEntity(config, table)
  if (!ent) throw new Error(`${table}: not an entity made by crmrails add entity, add booking or add classes (have: ${[...Object.keys(config.entities ?? {}), ...Object.keys(config.bookings ?? {}), ...Object.values(config.classes ?? {}).map((x) => x.enrollments)].join(', ') || 'none'})`)
  if (!findTable(root, table)) throw new Error(`${table}: no table "export const ${table} = sqliteTable(" in app/db`)
  const field = ent.fields.find((f) => f.name === fieldName || f.key === fieldName)
  if (!field) throw new Error(`${table} has no field "${fieldName}" (fields: ${ent.fields.map((f) => f.name).join(', ')})`)
  if (field.type !== 'date' && field.type !== 'datetime') throw new Error(`${table}.${field.name} is ${an(field.type)} field; a reminder needs a date or datetime field`)
  const before = parseBefore(o.before)
  if (o.at !== undefined && field.type !== 'date') throw new Error(`--at is for a date field (a whole day); ${field.name} is a datetime, its reminder goes out exactly ${o.before} ${after ? 'after' : 'before'} it`)
  const at = minutesOf(o.at ?? '09:00', '--at')

  let to
  if (o.to === 'owner') to = { kind: 'owner', column: ent.shared ? 'createdBy' : 'ownerId', what: ent.shared ? 'the person who added it' : 'its owner' }
  else {
    const f = ent.fields.find((x) => x.name === o.to || x.key === o.to)
    if (!f) throw new Error(`--to ${o.to}: write owner, an email field or a link field of ${table} (fields: ${ent.fields.map((x) => x.name).join(', ')})`)
    if (f.type === 'email') to = { kind: 'field', key: f.key, what: `its ${words(f.name)}` }
    else if (f.type === 'ref') {
      const email = f.ref === 'users' ? 'email' : config.entities?.[f.ref]?.fields?.find((x) => x.type === 'email')?.key
      if (!email) throw new Error(`--to ${o.to}: ${f.ref} has no email field to send to; add one (email:email) or pick another --to`)
      to = { kind: 'link', key: f.key, table: f.ref, email, what: `its ${words(f.name)}'s ${words(email)}` }
    } else throw new Error(`--to ${o.to}: ${an(f.type)} field holds no address; use owner, an email field or a link field`)
  }

  const when = o.when.map((w) => {
    const wm = w.match(/^([a-z][a-zA-Z0-9]*)(!?=)(.+)$/)
    if (!wm) throw new Error(`--when ${w}: write field=value, field=a,b or field!=value`)
    const f = ent.fields.find((x) => x.name === wm[1] || x.key === wm[1])
    if (!f) throw new Error(`--when ${w}: ${table} has no field "${wm[1]}"`)
    const values = wm[3].split(',').map((v) => v.trim()).filter(Boolean)
    // returnedOn=none: the field is empty (not returned yet); !=none: it is filled.
    if (values.length === 1 && values[0] === 'none') {
      if (f.required) throw new Error(`--when ${w}: ${f.name} is required, so it is never empty`)
      const filled = f.type === 'date' || f.type === 'datetime' ? 'new Date()' : f.type === 'bool' ? 'true' : ['int', 'money'].includes(f.type) ? '1' : f.type === 'enum' || f.type === 'status' ? lit(f.values[0]) : f.type === 'ref' ? null : lit('set')
      if (filled === null) throw new Error(`--when ${w}: use a link only with a status or enum field; leave this --when out or add a status (status:out,returned)`)
      return { key: f.key, type: 'none', not: wm[2] === '!=', values: ['none'], filled }
    }
    if (f.type === 'bool') {
      if (values.length !== 1 || !['true', 'false'].includes(values[0]) || wm[2] !== '=') throw new Error(`--when ${w}: a bool field takes ${f.name}=true or ${f.name}=false`)
      return { key: f.key, type: 'bool', not: false, values: [values[0] === 'true'], all: [true, false] }
    }
    if (f.type !== 'enum' && f.type !== 'status') throw new Error(`--when ${w}: ${f.name} is ${an(f.type)} field; use an enum, status or bool field`)
    for (const v of values) if (!f.values.includes(v)) throw new Error(`--when ${w}: "${v}" is not one of ${f.values.join(', ')}`)
    return { key: f.key, type: f.type, not: wm[2] === '!=', values, all: f.values }
  })

  const unit = o.before.replace(/[^a-z0-9]/gi, '')
  const name = o.name ?? `${table}${pascal(field.key)}${after ? 'After' : ''}${pascal(unit)}`
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name)) throw new Error(`--name ${name}: camelCase letters and digits, e.g. hearingReminder`)
  return { table, ent, field, before, beforeText: o.before, after, at, to, when, name, title: `${table}.${field.key}${after ? '+' : '-'}${o.before}` }
}

/** app/jobs/<name>.ts: which rows are due and the message. */
function reminderFile(r) {
  const T = r.table
  const F = r.field.key
  const day = r.field.type === 'date'
  const label = r.ent.label
  const S = words(r.ent.singular ?? singularOf(T))
  const sel = [`id: ${T}.id`, `at: ${T}.${F}`, ...(label ? [`label: ${T}.${label}`] : [])]
  let from = `.from(${T})`
  const tables = new Set([T])
  if (r.to.kind === 'owner') {
    sel.push('to: users.email')
    from += `\n      .innerJoin(users, eq(users.id, ${T}.${r.to.column}))`
    tables.add('users')
  } else if (r.to.kind === 'field') sel.push(`to: ${T}.${r.to.key}`)
  else {
    sel.push(`to: ${r.to.table}.${r.to.email}`)
    from += `\n      .leftJoin(${r.to.table}, eq(${r.to.table}.id, ${T}.${r.to.key}))`
    tables.add(r.to.table)
  }
  const A = r.after
  const conds = A
    ? day
      ? [`gte(${T}.${F}, new Date(now.getTime() - AFTER_MS - LATE_MS - 2 * DAY))`, `lte(${T}.${F}, new Date(now.getTime() - AFTER_MS + 2 * DAY))`]
      : [`gt(${T}.${F}, new Date(now.getTime() - AFTER_MS - LATE_MS))`, `lte(${T}.${F}, new Date(now.getTime() - AFTER_MS))`]
    : day
      ? [`gte(${T}.${F}, new Date(now.getTime() - 2 * DAY))`, `lte(${T}.${F}, new Date(now.getTime() + BEFORE_MS + 2 * DAY))`]
      : [`gt(${T}.${F}, now)`, `lte(${T}.${F}, new Date(now.getTime() + BEFORE_MS))`]
  for (const w of r.when) {
    if (w.type === 'none') conds.push(`${w.not ? 'isNotNull' : 'isNull'}(${T}.${w.key})`)
    else if (w.type === 'bool') conds.push(`eq(${T}.${w.key}, ${w.values[0]})`)
    else if (w.values.length === 1) conds.push(`${w.not ? 'ne' : 'eq'}(${T}.${w.key}, ${lit(w.values[0])})`)
    else conds.push(`${w.not ? 'notInArray' : 'inArray'}(${T}.${w.key}, [${w.values.map(lit).join(', ')}])`)
  }
  const whenText = r.when.map((w) => `${words(w.key)} ${w.not ? 'is not' : 'is'} ${w.values.join(' or ')}`).join(' and ')
  const what = label ? `r.label || '#' + r.id` : `'#' + r.id`
  const L = []
  L.push(`// Reminder: ${r.beforeText} ${A ? 'after' : 'before'} ${words(F)} of ${an(S)}${day ? ` (at ${hhmm(r.at)} APP_TZ on ${A ? 'that' : 'its'} day)` : ''}, to ${r.to.what}${whenText ? `, while ${whenText}` : ''}.`)
  L.push(`// Written by \`crmrails add reminder\`; listed in app/jobs/index.ts. app/jobs/_scheduler.ts sends it once per ${S} and ${words(F)}`)
  L.push(`// (${an(words(F))} that moves gets a reminder of its own) through notify(), so every message is in mail_outbox.`)
  L.push(`// Change the text and the rules freely; renaming \`name\` sends again the reminders that are still pending.`)
  const body = []
  if (A) {
    body.push(`/** How long after the ${words(F)} the reminder goes out, if the row still matches then. */`)
    body.push(`const AFTER_MS = ${msCode(r.before)}`)
    body.push(`/** If the app was off at that moment, it goes out when the app is back, for up to this long; older rows get none. */`)
    body.push(`const LATE_MS = 30 * 24 * 60 * 60_000`)
  } else {
    body.push(`/** How long before the ${words(F)} the reminder goes out. */`)
    body.push(`const BEFORE_MS = ${msCode(r.before)}`)
  }
  if (A && day) {
    body.push(`/** A date is a whole day: the reminder goes out AFTER_MS after this local time (APP_TZ) of the day. */`)
    body.push(`const AT_MINUTES = ${r.at === 0 ? '0' : `${Math.floor(r.at / 60)} * 60${r.at % 60 ? ` + ${r.at % 60}` : ''}`}`)
    body.push(`const DAY = 24 * 60 * 60_000`)
  } else if (day) {
    body.push(`/** A date is a whole day: the reminder goes out BEFORE_MS before this local time (APP_TZ) of the day, until the day is over. */`)
    body.push(`const AT_MINUTES = ${r.at === 0 ? '0' : `${Math.floor(r.at / 60)} * 60${r.at % 60 ? ` + ${r.at % 60}` : ''}`}`)
    body.push(`const DAY = 24 * 60 * 60_000`)
  }
  body.push('')
  body.push(`export const ${r.name}: Reminder = {`)
  body.push(`  name: ${lit(r.title)},`)
  body.push(`  async due(now) {`)
  body.push(`    const rows = await db`)
  body.push(`      .select({ ${sel.join(', ')} })`)
  body.push(`      ${from}`)
  body.push(`      .where(and(${conds.join(', ')}))`)
  body.push(`    return rows.flatMap((r) => {`)
  body.push(`      if (!r.at) return []`)
  if (A) {
    body.push(day ? `      const sendAt = new Date(zonedTime(r.at.toISOString().slice(0, 10), AT_MINUTES).getTime() + AFTER_MS)` : `      const sendAt = new Date(r.at.getTime() + AFTER_MS)`)
    body.push(`      if (now < sendAt || now.getTime() >= sendAt.getTime() + LATE_MS) return []`)
  } else if (day) {
    body.push(`      const date = r.at.toISOString().slice(0, 10)`)
    body.push(`      const sendAt = new Date(zonedTime(date, AT_MINUTES).getTime() - BEFORE_MS)`)
    body.push(`      if (now < sendAt || now >= zonedTime(addDays(date, 1), 0)) return []`)
  }
  body.push(`      const text = t('Reminder: {what}, {field} {when}', { what: ${what}, field: ${tr(labelOf(r.field))}, when: shownAt(r.at${day ? ', { day: true }' : ''}) })`)
  // A booking's client has no sign-in: their reminder carries no link into the staff app.
  if (r.ent.booking) body.push(`      const mail = r.to ? { to: r.to, subject: text, text } : null`)
  else body.push(`      const mail = r.to ? { to: r.to, subject: text, text: [text, recordLink(\`/${T}/\${r.id}\`)].filter(Boolean).join('\\n\\n') } : null`)
  body.push(`      return [{ rowId: r.id, dueAt: r.at, mail }]`)
  body.push(`    })`)
  body.push(`  },`)
  body.push(`}`)
  const code = body.join('\n')
  const orm = ['and', 'eq', 'gt', 'gte', 'inArray', 'isNotNull', 'isNull', 'lte', 'ne', 'notInArray'].filter((n) => new RegExp(`\\b${n}\\(`).test(code))
  L.push(`import { ${orm.join(', ')} } from 'drizzle-orm'`)
  L.push(`import { db } from '../db/client'`)
  L.push(`import { ${[...tables].join(', ')} } from '../db/schema'`)
  L.push(`import { t } from '../i18n'`)
  if (day) L.push(`import { ${A ? 'zonedTime' : 'addDays, zonedTime'} } from '../api/_zone'`)
  L.push(`import { ${r.ent.booking ? '' : 'recordLink, '}shownAt, type Reminder } from './_scheduler'`)
  return L.join('\n') + '\n\n' + code + '\n'
}

const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`

/** A value of a --when field that is not allowed (for the test that no reminder goes out), or null. */
function otherValue(w) {
  if (w.type === 'none') return w.not ? 'null' : w.filled
  if (w.type === 'bool') return !w.values[0]
  const out = w.not ? w.values : w.all.filter((v) => !w.values.includes(v))
  return out.length ? out[0] : null
}
const allowedValue = (w) => (w.type === 'none' ? (w.not ? w.filled : 'null') : w.type === 'bool' ? w.values[0] : w.not ? w.all.find((v) => !w.values.includes(v)) : w.values[0])

/** app/test/<name>.test.ts: once, not early, not twice, again for a moved date; nothing for rows --when leaves out. */
function reminderTest(r, rowValues) {
  const T = r.table
  const F = r.field.key
  const day = r.field.type === 'date'
  // The times below are in UTC: the test sets APP_TZ=UTC while it runs.
  const dueAt = day ? Date.UTC(2030, 4, 10) : Date.UTC(2030, 4, 10, 12)
  const shift = r.after ? r.before : -r.before
  const sendAt = day ? dueAt + r.at * 60_000 + shift : dueAt + shift
  const iso = (ms) => lit(new Date(ms).toISOString())
  const moved = dueAt + 31 * 86_400_000
  const movedSend = moved - (dueAt - sendAt)
  const when = r.when.length ? r.when : []
  const allowed = Object.fromEntries(when.map((w) => [w.key, allowedValue(w)]))
  const fieldValue = (ms) => `new Date(${iso(ms)})`
  const L = []
  L.push(`// Reminder ${r.title}: tests written by \`crmrails add reminder\`. crmrails check runs them.`)
  L.push(`import { afterEach, beforeEach, expect, test } from 'bun:test'`)
  L.push(`import { eq } from 'drizzle-orm'`)
  L.push(`import { db } from '../db/client'`)
  const schema = new Set(['mailOutbox', T])
  if (r.to.kind === 'link' && r.to.table !== 'users') schema.add(r.to.table)
  L.push(`import { ${[...schema].join(', ')} } from '../db/schema'`)
  L.push(`import { sendReminders } from '../jobs/_scheduler'`)
  L.push(`import { ${r.name} } from '../jobs/${r.name}'`)
  L.push(`import { as, seed } from './harness'`)
  L.push('')
  L.push(`// The moments below are UTC: APP_TZ is UTC while these tests run.`)
  L.push(`const tz = process.env.APP_TZ`)
  L.push(`beforeEach(() => {`)
  L.push(`  process.env.APP_TZ = 'UTC'`)
  L.push(`})`)
  L.push(`afterEach(() => {`)
  L.push(`  if (tz === undefined) delete process.env.APP_TZ`)
  L.push(`  else process.env.APP_TZ = tz`)
  L.push(`})`)
  L.push('')
  L.push(`const mailsTo = (to: string) => db.select().from(mailOutbox).where(eq(mailOutbox.to, to))`)
  L.push(`const run = (at: string) => sendReminders([${r.name}], new Date(at))`)
  L.push('')
  // The row: owned by a new manager; the recipient is that manager, an address on the row, or the linked row's address.
  const rowLines = (who, extra, keep = true) => {
    const out = []
    const values = { ...rowValues(who), [F]: extra.at, ...extra.values }
    if (r.to.kind === 'owner') out.push(`  const to = ${who}.user.email`)
    else if (r.to.kind === 'field') {
      out.push(`  const to = \`reminder-\${crypto.randomUUID()}@example.test\``)
      values[r.to.key] = 'to'
    } else if (r.to.table === 'users') {
      out.push(`  const to = ${who}.user.email`)
      values[r.to.key] = `${who}.user.id`
    } else {
      out.push(`  const to = \`reminder-\${crypto.randomUUID()}@example.test\``)
      out.push(`  const linked = seed(${r.to.table}, { ${r.to.email}: to })`)
      values[r.to.key] = 'linked.id'
    }
    out.push(`  ${keep ? 'const row = ' : ''}seed(${T}, { ${Object.entries(values).map(([k, v]) => `${k}: ${v}`).join(', ')} })`)
    return out
  }
  // A --when field=none value is code already (null, new Date()); other values are literals.
  const code = (w, v) => (w.type === 'none' ? v : typeof v === 'string' ? lit(v) : String(v))
  const good = Object.fromEntries(when.map((w) => [w.key, code(w, allowed[w.key])]))
  L.push(`test('${r.title} goes out once, ${r.beforeText} ${r.after ? 'after' : 'before'} the ${words(F)}: not earlier, not on the next runs, again for a moved ${words(F)}', async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(...rowLines('a', { at: fieldValue(dueAt), values: good }))
  L.push(`  run(${iso(sendAt - 60_000)})`)
  L.push(`  expect(mailsTo(to)).toHaveLength(0)`)
  L.push(`  run(${iso(sendAt)})`)
  L.push(`  run(${iso(sendAt + 60_000)})`)
  L.push(`  // Later runs (after a restart too) send nothing more: what went out is in reminders_sent.`)
  L.push(`  run(${iso(sendAt + 3_600_000 < dueAt + (day ? 86_400_000 : 0) ? sendAt + 3_600_000 : sendAt + 120_000)})`)
  L.push(`  expect(mailsTo(to)).toHaveLength(1)`)
  L.push(`  await db.update(${T}).set({ ${F}: ${fieldValue(moved)} }).where(eq(${T}.id, row.id))`)
  L.push(`  run(${iso(movedSend)})`)
  L.push(`  expect(mailsTo(to)).toHaveLength(2)`)
  L.push(`})`)
  if (r.after) {
    L.push('')
    L.push(`test('${r.title}: a row whose moment passed more than 30 days before the first run gets none', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(...rowLines('a', { at: fieldValue(dueAt), values: good }, false))
    L.push(`  run(${iso(sendAt + 31 * 86_400_000)})`)
    L.push(`  expect(mailsTo(to)).toHaveLength(0)`)
    L.push(`})`)
  }
  const refused = when.map((w) => ({ w, v: otherValue(w) })).find((x) => x.v !== null)
  if (refused) {
    const v = code(refused.w, refused.v)
    const shown = refused.w.type === 'none' ? (refused.w.not ? 'empty' : 'filled in') : String(refused.v)
    L.push('')
    L.push(`test('${r.title}: no reminder when ${words(refused.w.key)} is ${shown}', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(...rowLines('a', { at: fieldValue(dueAt), values: { ...good, [refused.w.key]: v } }, false))
    L.push(`  run(${iso(sendAt)})`)
    L.push(`  expect(mailsTo(to)).toHaveLength(0)`)
    L.push(`})`)
  }
  return awaitHelpers(L.join('\n'), ['as', 'seed', 'newOrg', 'mailsTo', 'run']) + '\n'
}

export async function addReminder(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false } = {}) {
  const config = loadConfig(root)
  const r = parseReminder(argv, root, config)
  const file = `app/jobs/${r.name}.ts`
  const test = `app/test/${r.name}.test.ts`
  const taken = [file, test].filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist; pick another --name or edit that file`)
  const snap = snapshot ? takeSnapshot(root, `before add reminder ${r.title}`) : null
  const setup = ensureJobs(root)
  // The row the test seeds: the owner (or creator) is manager `who`; links the owner may need are seeded by seed().
  const rowValues = (who) => ({ [r.ent.shared ? 'createdBy' : 'ownerId']: `${who}.user.id` })
  writeFileSync(join(root, file), reminderFile(r))
  writeFileSync(join(root, test), reminderTest(r, rowValues))
  insertAtMarker(root, { file: 'app/jobs/index.ts', marker: 'job-imports', line: `import { ${r.name} } from './${r.name}'` })
  insertAtMarker(root, { file: 'app/jobs/index.ts', marker: 'reminders', line: `${r.name},` })
  if (config.lang === 'ru') addRussian(root, REMINDER_RU)
  const fresh = loadConfig(root)
  fresh.reminders = { ...fresh.reminders, [r.name]: { table: r.table, field: r.field.key, [r.after ? 'after' : 'before']: r.beforeText, to: r.to.kind === 'owner' ? 'owner' : r.to.key, ...(r.when.length ? { when: r.when.map((w) => `${w.key}${w.not ? '!=' : '='}${w.values.join(',')}`) } : {}) } }
  saveConfig(root, fresh)

  const day = r.field.type === 'date'
  const out = [`added reminder ${r.title}: an e-mail ${r.beforeText} ${r.after ? 'after' : 'before'} ${r.table}.${r.field.key}${day ? ` (at ${hhmm(r.at)} on ${r.after ? 'that' : 'its'} day)` : ''}${r.after ? ' if it still matches then (up to 30 days late when the app was off)' : ''} to ${r.to.what}${r.when.length ? `, only when ${r.when.map((w) => `${w.key}${w.not ? '!=' : '='}${w.values.join(',')}`).join(' and ')}` : ''}`]
  out.push(`  runs   inside the app (server.ts → startScheduler, every minute, APP_TZ); once per row and ${r.field.key}, also across restarts; by notify(): e-mail through mail_outbox, or the channel the person chose (crmrails help notifications)`)
  out.push(`  files  ${file} ${test}${setup.length ? ` ${setup.join(', ')}` : ''}`)
  out.push(`  rules  the rows and the text are in ${file}; a test for each rule you add in ${test} (runs sendReminders with a clock of its own)`)
  if (snap) out.push(`snapshot: ${snap}`)
  finish(root, out, { migrate, schemaChanged: setup.some((s) => s.includes('app/db/jobs.ts')) })
  if (!quiet) console.log(out.join('\n'))
  return 0
}

// ---------------------------------------------------------------------------- add job

function parseJob(argv) {
  const o = readOptions(argv, ['every', 'at', 'day'], JOB_USAGE)
  if (o.args.length !== 1 || !o.every) throw new Error(JOB_USAGE)
  const name = o.args[0]
  if (!/^[a-z][a-zA-Z0-9]*$/.test(name)) throw new Error(`"${name}": a job name is camelCase letters and digits, e.g. monthlyRent`)
  const m = o.every.match(/^(\d+)(m|h|d|w|mo)$/)
  const n = Number(m?.[1])
  const unit = m?.[2]
  if (!m || n < 1 || (unit === 'm' && n > 1440) || (unit === 'h' && n > 24) || (['d', 'w', 'mo'].includes(unit) && n !== 1)) throw new Error(`--every ${o.every}: write 15m, 2h, 1d, 1w or 1mo (days, weeks and months only as 1)`)
  const long = ['d', 'w', 'mo'].includes(unit)
  if (o.at !== undefined && !long) throw new Error(`--at is for 1d, 1w and 1mo; ${o.every} counts from local midnight`)
  if (o.at !== undefined) minutesOf(o.at, '--at')
  let day
  if (o.day !== undefined) {
    day = Number(o.day)
    const max = unit === 'w' ? 7 : unit === 'mo' ? 28 : 0
    if (!max || !Number.isInteger(day) || day < 1 || day > max) throw new Error(max ? `--day ${o.day}: 1 … ${max}${unit === 'w' ? ' (1 = Monday)' : ' (29-31 do not exist in every month)'}` : '--day is for 1w and 1mo')
  }
  return { name, every: o.every, unit, at: o.at, day }
}

/** In words: 'every 15 minutes', 'every month on day 1 at 09:00'. */
function scheduleText(j) {
  const [, n] = j.every.match(/^(\d+)/)
  const at = ` at ${j.at ?? '00:00'}`
  if (j.unit === 'm') return `every ${n} minutes from local midnight`
  if (j.unit === 'h') return `every ${n === '1' ? 'hour' : `${n} hours from local midnight`}`
  if (j.unit === 'd') return `every day${at}`
  if (j.unit === 'w') return `every week on ${['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'][(j.day ?? 1) - 1]}${at}`
  return `every month on day ${j.day ?? 1}${at}`
}

export function jobFile(j, startsAt) {
  const L = []
  L.push(`// Job ${j.name}: ${scheduleText(j)} (APP_TZ). Written by \`crmrails add job\`; listed in app/jobs/index.ts. Put the work in run().`)
  L.push(`// It runs once per scheduled moment, also across restarts; if the app was off, the latest missed moment runs once when it is back.`)
  L.push(`// Make the work safe for one moment at a time: e.g. one rent charge per tenant and month, named by slot (check before you add).`)
  L.push(`import type { Job } from './_scheduler'`)
  L.push('')
  L.push(`export const ${j.name}: Job = {`)
  L.push(`  name: ${lit(j.name)},`)
  L.push(`  every: ${lit(j.every)},`)
  if (j.at) L.push(`  at: ${lit(j.at)},`)
  if (j.day) L.push(`  day: ${j.day},`)
  L.push(`  startsAt: new Date(${lit(startsAt.toISOString())}),`)
  L.push(`  async run({ now, slot }) {`)
  L.push(`    // The work goes here. slot is the scheduled moment (the same Date however late it runs), now the clock of this run;`)
  L.push(`    // for a monthly job localDate(slot).slice(0, 7) from ../api/_zone names the month. Test it in app/test/${j.name}.test.ts.`)
  L.push(`  },`)
  L.push(`}`)
  return L.join('\n') + '\n'
}

export function jobTest(j) {
  return `// Job ${j.name}: tests written by \`crmrails add job\`. crmrails check runs them. The scheduler gets a clock of its own.
// Add a test of what run() does (rows it adds, mail it sends) next to this one.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { jobRuns } from '../db/schema'
import { latestSlot, nextSlot, runJobs } from '../jobs/_scheduler'
import { ${j.name} } from '../jobs/${j.name}'

const runs = () => db.select().from(jobRuns).where(eq(jobRuns.job, ${lit(j.name)}))
const at = (ms: number) => new Date(ms)

test('${j.name} runs on schedule (${j.every}), once per moment, never before it was added', async () => {
  const first = nextSlot(${j.name}, latestSlot(${j.name}, ${j.name}.startsAt))
  await runJobs([${j.name}], at(first.getTime() - 1000))
  expect(await runs()).toHaveLength(0)
  await runJobs([${j.name}], at(first.getTime()))
  await runJobs([${j.name}], at(first.getTime() + 1000))
  expect((await runs()).map((r) => r.slot.getTime())).toEqual([first.getTime()])
  expect((await runs())[0].error).toBeNull()
  const second = nextSlot(${j.name}, first)
  await runJobs([${j.name}], at(second.getTime() + 1000))
  expect((await runs()).map((r) => r.slot.getTime())).toEqual([first.getTime(), second.getTime()])
})
`
}

export async function addJob(argv, { root = findRoot(), snapshot = true, migrate = true, quiet = false, now = new Date() } = {}) {
  const j = parseJob(argv)
  const file = `app/jobs/${j.name}.ts`
  const test = `app/test/${j.name}.test.ts`
  const taken = [file, test].filter((f) => existsSync(join(root, f)))
  if (taken.length) throw new Error(`${taken.join(', ')} already exist; pick another name or edit that file`)
  const snap = snapshot ? takeSnapshot(root, `before add job ${j.name}`) : null
  const setup = ensureJobs(root)
  writeFileSync(join(root, file), jobFile(j, now))
  writeFileSync(join(root, test), jobTest(j))
  insertAtMarker(root, { file: 'app/jobs/index.ts', marker: 'job-imports', line: `import { ${j.name} } from './${j.name}'` })
  insertAtMarker(root, { file: 'app/jobs/index.ts', marker: 'jobs', line: `${j.name},` })
  const fresh = loadConfig(root)
  fresh.jobs = { ...fresh.jobs, [j.name]: { every: j.every, ...(j.at ? { at: j.at } : {}), ...(j.day ? { day: j.day } : {}) } }
  saveConfig(root, fresh)
  const out = [`added job ${j.name}: ${scheduleText(j)} (APP_TZ), from now on`]
  out.push(`  runs   inside the app (server.ts → startScheduler, checked every minute); once per moment, also across restarts; a missed moment runs once; a run that throws is kept in job_runs.error`)
  out.push(`  files  ${file} ${test}${setup.length ? ` ${setup.join(', ')}` : ''}`)
  out.push(`  rules  the work goes in run() in ${file}; test it in ${test} (runJobs with a clock of its own)`)
  if (snap) out.push(`snapshot: ${snap}`)
  finish(root, out, { migrate, schemaChanged: setup.some((s) => s.includes('app/db/jobs.ts')) })
  if (!quiet) console.log(out.join('\n'))
  return 0
}

// ---------------------------------------------------------------------------- shared

function finish(root, out, { migrate, schemaChanged }) {
  if (migrate && schemaChanged) {
    if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) out.push(`migration: ${generateMigration(root).message}`)
    else out.push('next: bunx crmrails db')
  }
  out.push('next: bunx crmrails check')
}

/** Russian entries in app/locales/ru.ts, unless there. */
function addRussian(root, texts) {
  const have = localeKeys(root)
  for (const [en, ru] of Object.entries(texts)) if (!have.has(en)) insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(en)}: ${lit(ru)},` })
}
