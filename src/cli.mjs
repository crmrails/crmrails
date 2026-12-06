import { create } from './commands/create.mjs'
import { add, listPacks } from './commands/add.mjs'
import { addEntity } from './commands/entity.mjs'
import { addForm } from './commands/form.mjs'
import { addEmbed, addHook } from './commands/leads.mjs'
import { addTotal } from './commands/total.mjs'
import { addBooking } from './commands/booking.mjs'
import { addClasses } from './commands/classes.mjs'
import { addReport } from './commands/report.mjs'
import { addPrint } from './commands/print.mjs'
import { check } from './commands/check.mjs'
import { tryApp } from './commands/try.mjs'
import { selection } from './commands/selection.mjs'
import { db, generateMigration } from './commands/db.mjs'
import { moveToPostgres } from './commands/move.mjs'
import { snapshot, undo } from './commands/snapshot.mjs'
import { changes, refreshChangesLog, status } from './commands/changes.mjs'
import { ship } from './commands/ship.mjs'
import { logs } from './commands/logs.mjs'
import { importData } from './commands/import.mjs'
import { addExternal } from './commands/external.mjs'
import { addTenants } from './commands/tenants.mjs'
import { addRole } from './commands/role.mjs'
import { addAccounts } from './commands/accounts.mjs'
import { addPayments, ensureChargesFollowRows } from './commands/payments.mjs'
import { addInvoices, ensureInvoiceFixes } from './commands/invoices.mjs'
import { addNotifications } from './commands/notifications.mjs'
import { addJob, addReminder } from './commands/jobs.mjs'
import { addBulk, addCalendar, addComments, addTasks, addViews } from './commands/crm.mjs'
import { addView } from './commands/view.mjs'
import { addCatalog } from './commands/catalog.mjs'
import { theme, parseThemeArgs, THEME_OPTIONS } from './commands/theme.mjs'
import { ensureChanges, ensureCleanLogs, ensureDates, ensureDeployFiles, ensureErrorLog, ensureFirstLook, ensureHashedSessions, ensureI18n, ensureInspector, ensureNotify, ensureNotifyKinds, ensureReviewFixes, ensureGenFixes, ensureTheme } from './lib/upgrade.mjs'
import { SKILL_FILE, renderSkill } from './lib/packs.mjs'
import { leakFixes } from './lib/leakfix.mjs'
import { ensureRights, RIGHTS_RU } from './lib/rights.mjs'
import { addTexts, appLang, localeFile, localeKeys, todoLine } from './lib/i18n.mjs'
import { setLang } from './commands/lang.mjs'
import { findRoot } from './lib/project.mjs'
import { VERSION, RULES_DIR } from './lib/paths.mjs'
import { codeState, convertChanged } from './lib/dialect.mjs'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const HELP = `crmrails ${VERSION} — AI-first framework for business apps (CRM, warehouse, booking, helpdesk…)

Usage:
  crmrails create <dir> [--lang en|ru|es|de|pt|fr] [--locale es-MX] [--currency MXN] [--example crm] [--tenants] [--db postgres]
                     [--no-install] [theme options]
                                     empty app: sign-in, roles, team, UI kit (--example crm: a CRM built by the generators;
                                     --db postgres: Postgres instead of SQLite, crmrails help database;
                                     --tenants: organizations, each with its own users and data;
                                     --lang: the interface language, --locale/--currency: formats, crmrails help languages)
  crmrails lang <en|ru|es|de|pt|fr> [--locale es-MX] [--currency MXN]
                                     change the interface language of an app: app/locales/<lang>.ts from crmrails's
                                     translations, the app's own texts marked // TODO translate (crmrails help languages)
  crmrails theme [--name Text] [--logo <file>] [--accent <hex>] [--neutral cool|warm|neutral] [--font <Google font>|system]
                 [--radius sharp|default|round] [--density comfortable|compact] [--mode light|dark|auto]
                                     the look of every page: name and logo, an accent with readable derived shades, light and
                                     dark; app/ui/theme.css and crmrails.json "theme"; check warns on poor contrast (crmrails help theme)
  crmrails add tenants               organizations in an app that has no entities yet
  crmrails add entity <plural> [name:type[:required][:unique[:global]][:label=Text]...] [--parent <table>] [--shared] [--ledger] [--kanban]
                     [--flow a:b,c/b:c] [--owner-from <link>|creator] [--assign] [--calendar <date field>]
                                     table + API + list page (search, filters, pages) + record page + test; types: text email int
                                     money date datetime bool enum:a,b status:a,b ref:<table> file  (e.g. client:ref:clients:required
                                     make:text:label=Марка contract:file:types=pdf photos:file:many:max=5mb)
  crmrails add form <plural> [field...] [--path <url>] [--title <label>] [--also <plural>]
                                     public page + rate-limited endpoint that creates a row (and a linked one with --also);
                                     keeps UTM, referrer and page; the owner (LEAD_RULES, FORM_ASSIGN) gets an e-mail
  crmrails add embed <form path> --allow mysite.com,other.com
                                     that form on other sites (WordPress, Webflow, Wix): a script tag or an iframe, CORS allowlist
  crmrails add hook <source> --to <entity> [--assign first-admin|round-robin]
                                     incoming webhook (form builders, any JSON or form POST): secret URL from .env, rate limit,
                                     repeats stored once, log for admins; fields in imports/<source>.json (crmrails help leads)
  crmrails add total <table>.<name> sum:<child>.<field> | count:<child> | calc:<a>-<b> [--where f=v] [--sign f] [--min n] [--max n]
                     [--period year|month|week|<date field>] [--date <child date field>]
                                     a value computed from child rows (stock, debt, invoice total) in the parent's API and
                                     pages; --min/--max: a child write that crosses it answers 409; --period: this year,
                                     month or week only; calc: totals and columns combined, available = copies - out
                                     (crmrails help totals)
  crmrails add view <plural> <name> --where '<field><op><value>'... [--title Text]
                                     a saved list: overdue (--where 'dueOn<today' --where status=out), expiring
                                     ('expiresOn<=today+30d'), a total below a number; route, page, test (crmrails help lists)
  crmrails add catalog <plural> [--fields a,b] [--path <url>] [--title Text]
                                     a public read-only list and record page of a --shared table: only its name and the
                                     fields, search, rate-limited; check fails if visitors get another column (crmrails help public)
  crmrails add booking <plural> --resource <table> [--service <table>] [--slot 30] [--hours 09:00-18:00] [--days mon-fri] [--path book]
                     [--capacity <n>|<field>] [--multi-day]
                                     working hours, days off, free slots, no double booking (409), seats per time, whole days,
                                     services per resource, "anyone free", the client's link to cancel or move; staff schedule
                                     (a resource linked to an account sees only its own) + public booking page (crmrails help booking)
  crmrails add classes <plural> [--capacity <n>|<field>] [--teacher <table>|ref:users] [--repeat weekly] [--waitlist] [--public] [--path schedule]
                     [--accounts <kind>]
                                     group classes on a timetable with places: one place per person (409 when full), weekly series,
                                     a waitlist that moves up, a public schedule with a cancel link, attendance for a whole class,
                                     a teacher sees only their classes, accounts book for their own record (crmrails help classes)
  crmrails add role <name> [--can <table>:read|write[:all]]... [--sees <table> --by <field>]...
                                     a staff role beyond admin and manager (technician, doctor): rights per table (403),
                                     rows it owns, all, or assigned to it through a ref:users field (crmrails help roles)
  crmrails add accounts <kind> --record <table> [--sees <table> [--by <field>]]... [--create <table>]... [--reads <table>]... [--signup]
                                     sign-in for people outside the company (residents, dealers): each account belongs to one
                                     <table> row and sees only rows linked to it and the row's totals; own cookie, invite links,
                                     a small cabinet (crmrails help accounts)
  crmrails add payments <table> [--amount <money field>] [--for owner|<account kind>] [--kind one-time|package|subscription] [--uses <table>]
                                     paying for rows with any provider (Stripe and manual ready): a payments ledger, a Pay button and
                                     a pay link, class packs as credits, monthly charges, accounts pay their own; paid only by a verified
                                     webhook (crmrails help payments)
  crmrails add invoices --customer <table> [--accounts <kind>] | --from <table> [--qty f] [--price f] | --monthly <table>
                                     invoices, quotes and credit notes with lines, discounts and tax rates, numbered per year,
                                     a PDF, sent by e-mail with a pay link, paid in parts; made from records or monthly fees
                                     (crmrails help invoices)
  crmrails add notifications --channels telegram,sms
                                     notify() beyond e-mail: each person (staff and outside accounts) picks e-mail, Telegram or SMS
                                     per kind; one outbox for every channel with retries, an Outbox page for admins; SMS only to a
                                     confirmed number, with daily limits and STOP (crmrails help notifications)
  crmrails add reminder <table>.<date field> --before 1d|--after 1d --to owner|<email field>|<link field> [--when f=v[,v]] [--at 09:00]
                                     a message by notify() (e-mail, or the person's channel), once per row and date, sent by the scheduler in the app (APP_TZ);
                                     --after: once the date has passed, if --when still holds (overdue returns, unpaid fees)
  crmrails add job <name> --every 15m|1h|1d|1w|1mo [--at 09:00] [--day 1]
                                     recurring work (monthly charges, clean-ups) run once per scheduled moment, with a test
  crmrails add tasks --on <plural>[,<plural>] [--remind 1h]
                                     tasks with a due moment and an assignee on records: a tab with a form on their pages,
                                     /#/my-tasks (overdue, due today), a calendar; --remind e-mails the assignee (crmrails help crm)
  crmrails add calendar <plural>.<date field>   a month calendar of any entity with a date
  crmrails add views <plural>...     saved views on list pages: named filters (status, owner, dates) per person
  crmrails add bulk <plural>...      tick rows on a list page: change status or owner (admins), delete; every row or none
  crmrails add comments <plural>...  comments and the change history on record pages, seen by whoever may see the record
  crmrails add report <name> --from <table> --group <field>[:day|week|month] (--sum <field> | --count) [--where f=v] [--chart bar|line]
                                     sums or counts by a field or by period: API (owner filter), page with a period
                                     filter and an SVG chart, test (crmrails help reports)
  crmrails add print <table> --template invoice|work-order|receipt|<name> [--lines <child>]
                                     an HTML page of one record for paper; the browser saves it as PDF
  crmrails add external <table>...  externalSource/externalId columns for crmrails import
  crmrails import <entity> <file|imports/x.json> [--dry-run] [--restart] [--owner <email>] [--org <slug>] [--id <column>] [--save-tokens]
                                     upsert rows from CSV/XLSX/JSON or a REST API (config); snapshot first
  crmrails import --init <service>   copy an example config (acuity, hubspot, pipedrive, zendesk, zoho-inventory) to imports/
  crmrails db [--allow-data-loss] [--redo]   migration after editing app/db/*.ts (--redo: replace the newest, unapplied one)
  crmrails db --to postgres [--url postgres://…]   move a SQLite app to Postgres: code, migrations, every row (crmrails help database)
  crmrails check [--pretty]          types, route probe (every route as each role and account kind, against app/rights.ts),
                                     tests, secrets, migrations (one line of JSON; crmrails help check)
  crmrails upgrade                   bring an app made by an earlier crmrails up to this one (app/rights.ts, theme, deploy
                                     files); every add does it too
  crmrails try [--visual] [--pages /a,/b*]
                                     runs the app on a temporary database as an admin and two managers: every entity's
                                     endpoints, public forms, pages (--tenants apps: and a second organization's admin;
                                     with roles or accounts: a person of each role and two accounts of each kind);
                                     stops it and prints pass/fail; --visual: every page in a headless Chrome as each
                                     person, desktop, phone and dark: screenshots in .crmrails/visual/ and layout
                                     findings as JSON lines (crmrails help visual)
  crmrails selection                 what the person pointed at with the Point button of bun run dev: file, line,
                                     component, table (one line of JSON)
  crmrails snapshot | undo [--code] [--force]
                                     save / restore code and the local database together (every generator takes a
                                     snapshot first); undo refuses when data entered since would be lost, unless --force
  crmrails changes [--since <snapshot|last|first|git ref>] [--trust-ref] [--lang ru] [--json]
                                     every change since the app was created, newest first (--since last: since the last
                                     snapshot), in plain words for the person: who may now see or change what, money,
                                     messages, public pages, deleted data (crmrails help changes);
                                     --since a git commit runs that version's app/rights.ts and schema as code, with
                                     this user's file access: only commits in the history of HEAD; --trust-ref reads
                                     another branch's too: it runs that commit's code with your file access (from an
                                     empty temporary folder, without .env), so only for code you have read
  crmrails status [--json]           the app as crmrails knows it: tables, rights, public pages, jobs, payments,
                                     settings with keys (names only), deploy targets
  crmrails ship fly [--app name] [--region ams] [--domain d] [--memory 512mb]
                                     no server needed: the app on Fly.io (the person signs in with fly auth login in a
                                     browser), a volume, HTTPS on <app>.fly.dev; then the same as ship (crmrails help deploy)
  crmrails ship init <user@host|local:/abs/path> [--domain d] [--port n] [--name prod]
  crmrails ship init --provider hetzner|digitalocean   a new server from an API token in .env, then the same setup
  crmrails ship [--dry-run] | ship rollback [--data] | ship backup [--pull] | ship restore <backup> | ship status
                                     every deploy: check, backup, release, health check, rollback on failure; backups go to
                                     an S3 bucket (R2, B2, AWS) when BACKUP_S3_* is in .env.production; a release that
                                     records new problems while it is checked is flagged; status counts problems since it
  crmrails logs [--json] [--since 1h] [--all] [--target prod]
                                     what went wrong in the app: unhandled errors of routes, failed jobs, reminders, messages
                                     and payment webhooks, slow pages and queries, grouped, with the route, the code line and
                                     the role; from this folder or the deployed app (ship's ssh or fly); admins see the same
                                     on the Problems page and the owner gets a message about a new one (crmrails help problems)
  crmrails packs | add <pack> --frozen   old hand-written packs (crm, portal, helpdesk, shop), kept but not developed

Agents: read AGENTS.md in the app. Run "crmrails check" after every change and "crmrails try" before you finish.`

const [cmd, ...rest] = process.argv.slice(2)
const flags = new Set(rest.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0]))
// "--lang ru" / "--lang=ru", "--example crm": the value is not a positional argument.
const valued = new Set()
function optionValue(name) {
  const at = rest.findIndex((a) => a === name || a.startsWith(name + '='))
  if (at < 0) return null
  if (rest[at].includes('=')) return rest[at].split('=')[1]
  valued.add(at + 1)
  return rest[at + 1]
}
const lang = optionValue('--lang') ?? 'en'
const locale = optionValue('--locale')
const currency = optionValue('--currency')
optionValue('--example')
optionValue('--db')
optionValue('--to')
optionValue('--url')
optionValue('--pages')
optionValue('--since')
optionValue('--expect')
if (cmd === 'create') for (const o of THEME_OPTIONS) optionValue(o)
const args = rest.filter((a, i) => !a.startsWith('--') && !valued.has(i))

// The daily tools of a CRM (src/commands/crm.mjs).
const CRM = { tasks: addTasks, calendar: addCalendar, views: addViews, bulk: addBulk, comments: addComments }

const commands = {
  create: () => create(args[0], { install: !flags.has('--no-install'), lang, locale, currency, example: optionValue('--example'), tenants: flags.has('--tenants'), db: optionValue('--db') ?? 'sqlite', theme: parseThemeArgs(rest, { strict: false }) }),
  theme: () => theme(rest),
  lang: () => {
    upgradeTheme()
    return setLang(args[0], { locale, currency })
  },
  add: () => {
    upgradeTheme()
    return (
    args[0] === 'entity'
      ? addEntity(rest.slice(rest.indexOf('entity') + 1))
      : args[0] === 'form'
        ? addForm(rest.slice(rest.indexOf('form') + 1))
        : args[0] === 'embed'
        ? addEmbed(rest.slice(rest.indexOf('embed') + 1))
        : args[0] === 'hook'
        ? addHook(rest.slice(rest.indexOf('hook') + 1))
        : args[0] === 'total'
          ? addTotal(rest.slice(rest.indexOf('total') + 1))
          : args[0] === 'booking'
            ? addBooking(rest.slice(rest.indexOf('booking') + 1))
            : args[0] === 'classes'
            ? addClasses(rest.slice(rest.indexOf('classes') + 1))
            : args[0] === 'report'
              ? addReport(rest.slice(rest.indexOf('report') + 1))
              : args[0] === 'print'
                ? addPrint(rest.slice(rest.indexOf('print') + 1))
            : args[0] === 'external'
              ? addExternal(args.slice(1))
              : args[0] === 'tenants'
                ? addTenants()
                : args[0] === 'role'
                  ? addRole(rest.slice(rest.indexOf('role') + 1))
                  : args[0] === 'accounts'
                    ? addAccounts(rest.slice(rest.indexOf('accounts') + 1))
                    : args[0] === 'payments'
                    ? addPayments(rest.slice(rest.indexOf('payments') + 1))
                    : args[0] === 'invoices'
                    ? addInvoices(rest.slice(rest.indexOf('invoices') + 1))
                    : args[0] === 'notifications'
                    ? addNotifications(rest.slice(rest.indexOf('notifications') + 1))
                    : args[0] === 'reminder'
                      ? addReminder(rest.slice(rest.indexOf('reminder') + 1))
                      : args[0] === 'job'
                        ? addJob(rest.slice(rest.indexOf('job') + 1))
                        : args[0] === 'view'
                        ? addView(rest.slice(rest.indexOf('view') + 1))
                        : args[0] === 'catalog'
                        ? addCatalog(rest.slice(rest.indexOf('catalog') + 1))
                        : Object.hasOwn(CRM, args[0] ?? '')
                          ? CRM[args[0]](rest.slice(rest.indexOf(args[0]) + 1))
                          : add(args[0], { frozen: flags.has('--frozen') })
    )
  },
  import: () => importData(rest),
  packs: () => listPacks(),
  check: () => check({ pretty: flags.has('--pretty') }),
  try: () => tryApp({ visual: flags.has('--visual') || !!optionValue('--pages'), pages: optionValue('--pages') }),
  selection: () => selection(),
  db: () => (optionValue('--to') ? moveToPostgres({ to: optionValue('--to'), url: optionValue('--url') }) : db({ allowDataLoss: flags.has('--allow-data-loss'), redo: flags.has('--redo') })),
  snapshot: () => snapshot(),
  undo: () => undo({ code: flags.has('--code'), force: flags.has('--force'), check: flags.has('--check'), expect: optionValue('--expect'), json: flags.has('--json') }),
  changes: () => changes({ since: optionValue('--since'), lang: optionValue('--lang'), json: flags.has('--json'), trustRef: flags.has('--trust-ref') }),
  status: () => status({ json: flags.has('--json') }),
  ship: () => ship(rest),
  logs: () => logs(rest),
  help: () => help(args[0]),
  upgrade: () => upgrade(),
  version: () => console.log(VERSION),
  '--version': () => console.log(VERSION),
}

/**
 * Before any generator: an app made by an earlier crmrails gets the theme (stylesheet, blocks), so the pages the generator
 * writes find what they use. Prints what changed.
 */
function upgradeTheme() {
  let root
  try {
    root = findRoot()
  } catch {
    return
  }
  const changed = ensureTheme(root)
  if (changed.length) console.log(`theme added to this app (crmrails ${VERSION}): ${changed.join('; ')}`)
  const deploy = ensureDeployFiles(root)
  if (deploy.length) console.log(`deploy files added to this app (crmrails ${VERSION}): ${deploy.join(', ')}`)
  const i18n = ensureI18n(root)
  if (i18n.length) console.log(`language settings added to this app (crmrails ${VERSION}): ${i18n.join(', ')}`)
  const notify = ensureNotify(root)
  if (notify.length) console.log(`added to this app (crmrails ${VERSION}): ${notify.join(', ')} (notify(): reminders, bookings and assignments go through it)`)
  const inspector = ensureInspector(root)
  if (inspector.changed.length) console.log(inspector.changed.includes('app/dev/plugin.ts') ? `the Point button of bun run dev added to this app (crmrails ${VERSION}): ${inspector.changed.join(', ')} (crmrails help visual)` : `the Point button of bun run dev answers this computer only (crmrails ${VERSION}): ${inspector.changed.join(', ')}`)
  // The app's own Agent Skill (0.9): added to older apps, kept at this version while crmrails owns it.
  const skill = existsSync(join(root, 'crmrails.json')) ? renderSkill(root) : null
  if (skill === 'added' || skill === 'updated') console.log(`${SKILL_FILE} ${skill} (crmrails ${VERSION}): which generator and help topic a request starts with`)
  const rights = ensureRights(root)
  const changesPage = ensureChanges(root)
  if (changesPage.changed.length) console.log(`the Changes page added to this app (crmrails ${VERSION}): ${changesPage.changed.join(', ')}; admins see what each change did and undo the latest (crmrails help changes)`)
  // 0.10: the error log (app/api/_errors.ts), which add job, add payments and add notifications now write to.
  const errorLog = ensureErrorLog(root)
  if (errorLog.changed.length) console.log(`the error log and the Problems page added to this app (crmrails ${VERSION}): ${errorLog.changed.join(', ')}; admins see what went wrong in plain words (crmrails help problems)`)
  if (errorLog.migrate) console.log(`migration: ${generateMigration(root).message}`)
  rights.byHand.push(...inspector.byHand, ...changesPage.byHand, ...errorLog.byHand)
  if (rights.changed.length) console.log(`app/rights.ts added to this app (crmrails ${VERSION}): ${rights.changed.join(', ')}; a role or table it does not list now gets nothing (crmrails help rights)`)
  for (const h of rights.byHand) console.log(`  by hand: ${h}`)
  // The 403 messages of app/api/_rights.ts in the app's dictionary (nothing in an English app).
  if (existsSync(join(root, 'app', 'api', '_rights.ts'))) {
    const before = localeKeys(root).size
    const todo = addTexts(root, { known: RIGHTS_RU })
    if (localeKeys(root).size > before) {
      console.log(`messages of app/rights.ts added to ${localeFile(appLang(root))}${todo.length ? `; ${todoLine(root, todo)}` : ''}`)
      rights.other = true
    }
  }
  // 0.8.1: generated code that let a role or an outside account reach rows app/rights.ts does not give (src/lib/leakfix.mjs).
  const fixes = leakFixes(root)
  if (fixes.changed.length) {
    console.log(`Changed: access fixes of crmrails ${VERSION}: ${fixes.changed.join('; ')}`)
    if (fixes.migrate) console.log(`migration: ${generateMigration(root).message}`)
    else if (fixes.changed.some((c) => c.startsWith('app/db/'))) console.log('migration: run bunx crmrails db (a new column)')
    rights.other = true
  }
  for (const h of fixes.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.9.0-0.9.2: a charge goes with its row to a new owner and payer; staff reach a charge only while they see its row
  // (admins also those whose row is gone), accounts only while the row is theirs.
  const charges = ensureChargesFollowRows(root)
  if (charges.changed.length) {
    console.log(`Changed: access fixes of crmrails ${VERSION}: ${charges.changed.join('; ')}`)
    rights.other = true
  }
  for (const h of charges.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.9.2: the 0.9.1 fixes of invoices for apps whose invoices came before them.
  const invoiceFixes = ensureInvoiceFixes(root)
  if (invoiceFixes.changed.length) {
    console.log(`Changed: fixes of crmrails ${VERSION}: ${invoiceFixes.changed.join('; ')}`)
    rights.other = true
  }
  for (const h of invoiceFixes.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  if (changed.length || deploy.length || i18n.length || notify.length || inspector.changed.length || changesPage.changed.length || errorLog.changed.length || skill === 'added' || skill === 'updated') rights.other = true
  rights.skill = skill
  // 0.10: errors printed to the console (the platform's log) are cleaned as the error log keeps them (app/api/_clean.ts).
  const quiet = ensureCleanLogs(root)
  if (quiet.changed.length) {
    console.log(`Changed: errors in the console are cleaned (crmrails ${VERSION}): ${quiet.changed.join('; ')}`)
    rights.other = true
  }
  for (const h of quiet.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: days and times (date fields without a zone shift, times in APP_TZ), lists that reload after an action, app/api/_events.ts.
  const dates = ensureDates(root)
  if (dates.changed.length) {
    const env = existsSync(join(root, '.env')) ? readFileSync(join(root, '.env'), 'utf8') : ''
    const zone = /^APP_TZ=\S/m.test(env) ? '' : `; set APP_TZ in .env (e.g. APP_TZ=${Intl.DateTimeFormat().resolvedOptions().timeZone}) to show times in the business's time zone, else each viewer sees their own`
    console.log(`days and times of crmrails ${VERSION}: ${dates.changed.join(', ')}${zone}`)
    rights.other = true
  }
  for (const h of dates.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: sessions stored as the hash of the cookie, so a copy of the database (a backup) signs nobody in.
  const hashed = ensureHashedSessions(root)
  if (hashed.changed.length) {
    console.log(`Changed: sessions are stored hashed (crmrails ${VERSION}): ${hashed.changed.join('; ')}. Everyone signed in now signs in again once this version runs (the sessions they have stop working)`)
    rights.other = true
  }
  for (const h of hashed.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: the review before release: clientIp trusts forwarding headers only from a trusted proxy; server.ts listens on HOST; the history of a record shows lines per reader.
  const review = ensureReviewFixes(root)
  if (review.changed.length) {
    console.log(`Changed: fixes of crmrails ${VERSION}: ${review.changed.join('; ')}`)
    rights.other = true
  }
  for (const h of review.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: generated code as crmrails wrote it: moves under another person's row, payments rights, booking staff, setup code, My account.
  const gen = ensureGenFixes(root)
  if (gen.changed.length) {
    console.log(`Changed: fixes of generated code (crmrails ${VERSION}): ${gen.changed.join('; ')}`)
    rights.other = true
  }
  for (const h of gen.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: an admin routes the problems of the app to Telegram or SMS; the outbox keeps the service's id of a message.
  const kinds = ensureNotifyKinds(root)
  if (kinds.changed.length) {
    console.log(`Changed: notifications (crmrails ${VERSION}): ${kinds.changed.join('; ')}`)
    rights.other = true
  }
  if (kinds.migrate) console.log(`migration: ${generateMigration(root).message}`)
  for (const h of kinds.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  // 0.10: the home summary, forms and phone tables. Last: its checks of files "as crmrails wrote them" see kit.tsx after
  // ensureDates and the pages after every earlier step.
  const firstLook = ensureFirstLook(root)
  if (firstLook.changed.length) {
    console.log(`the home summary, forms and phone tables of crmrails ${VERSION} added to this app: ${firstLook.changed.join(', ')} (crmrails help theme)`)
    rights.other = true
  }
  for (const h of firstLook.byHand) rights.byHand.push(h), console.log(`  by hand: ${h}`)
  return rights
}

/** crmrails upgrade: what every add does first, on its own. */
function upgrade() {
  findRoot()
  const rights = upgradeTheme()
  // Said by upgrade only: every add runs the same steps, and this would repeat on each.
  if (rights?.skill === 'by hand') console.log(`left as is: ${SKILL_FILE} has no crmrails:skill line (edited by hand)`)
  if (!rights?.changed.length && !rights?.byHand.length && !rights?.other) console.log(`up to date with crmrails ${VERSION}`)
  return rights?.byHand.length ? 1 : 0
}

/** crmrails help <topic>: a recipe printed when the agent needs it, instead of always sitting in AGENTS.md. */
function help(topic) {
  const dir = join(RULES_DIR, 'topics')
  const topics = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort() : []
  if (!topic) {
    console.log(HELP + `\n\nTopics: crmrails help ${topics.join('|')}`)
    return 0
  }
  if (!topics.includes(topic)) throw new Error(`no help topic "${topic}". Topics: ${topics.join(', ')}`)
  console.log(readFileSync(join(dir, `${topic}.md`), 'utf8').trimEnd())
  return 0
}

// exitCode instead of process.exit(): a long output to a pipe is written in full before node exits.
const run = commands[cmd]
if (!run) {
  console.log(HELP)
  process.exitCode = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0
} else {
  try {
    // In a Postgres app the files a generator wrote are passed through toPostgres (src/lib/dialect.mjs).
    let root = null
    try {
      root = cmd === 'add' || cmd === 'upgrade' ? findRoot() : null
    } catch {}
    const before = root ? codeState(root) : null
    const code = await run()
    if (root) convertChanged(root, before)
    process.exitCode = typeof code === 'number' ? code : 0
    // The Changes page of the app (.crmrails/changes.json) follows every generator and new snapshot; never fails the command.
    if (root || cmd === 'snapshot' || cmd === 'db') {
      try {
        refreshChangesLog(root ?? findRoot())
      } catch {}
    }
  } catch (e) {
    console.error(`crmrails: ${e.message}`)
    process.exitCode = 1
  }
}
