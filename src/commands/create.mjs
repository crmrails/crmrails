import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { TEMPLATE_DIR, FRAMEWORK_ROOT, RUNNING_FROM_SOURCE, VERSION } from '../lib/paths.mjs'
import { copyDir, readJSON, writeJSON, saveConfig } from '../lib/project.mjs'
import { renderAgents } from '../lib/packs.mjs'
import { EXAMPLES, buildExample } from '../examples/index.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { generateMigration } from './db.mjs'
import { writeTenantFiles } from './tenants.mjs'
import { DIALECTS, convertChanged } from '../lib/dialect.mjs'
import { applyTheme, nextTheme } from './theme.mjs'
import { LANGS, FORMATS, baseDictionary, setI18nConstants, weekStart, defaultWeekStart } from '../lib/i18n.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { CREATED_NOTE, refreshChangesLog } from './changes.mjs'

export { LANGS }

export async function create(dir, { install = true, lang = 'en', locale = null, currency = null, example = null, tenants = false, db = 'sqlite', theme = {} } = {}) {
  if (!dir) throw new Error('usage: crmrails create <dir> [--lang es] [--example crm] [--tenants] [--db postgres]')
  if (!DIALECTS.includes(db)) throw new Error(`--db ${db}: the app's database is sqlite (the default) or postgres (crmrails help database)`)
  if (!LANGS.includes(lang)) throw new Error(`--lang ${lang}: supported languages are ${LANGS.join(', ')} (crmrails help languages)`)
  checkFormat({ locale, currency })
  if (example !== null && !EXAMPLES[example]) throw new Error(`--example ${example}: examples are ${Object.keys(EXAMPLES).join(', ')}`)
  const root = resolve(dir)
  if (existsSync(root) && readdirSync(root).length > 0) throw new Error(`${dir} exists and is not empty`)
  mkdirSync(root, { recursive: true })

  copyDir(TEMPLATE_DIR, root)

  const pkgPath = join(root, 'package.json')
  const pkg = readJSON(pkgPath)
  pkg.name = basename(root).toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  // From a source checkout, link the local framework so "crmrails check" works before it is published.
  // CRMRAILS_DEP overrides it (scripts/pack-test.mjs points the app at a packed tarball before a release is on npm).
  pkg.devDependencies.crmrails = process.env.CRMRAILS_DEP || (RUNNING_FROM_SOURCE ? `file:${FRAMEWORK_ROOT}` : `^${VERSION}`)
  if (db === 'postgres') usePostgres(root, pkg)
  writeJSON(pkgPath, pkg)

  setLanguage(root, { lang, locale, currency })
  saveConfig(root, { version: VERSION, lang, ...(db === 'postgres' ? { db } : {}), packs: [], entities: {}, ...(tenants ? { tenants: true } : {}) })
  if (tenants) writeTenantFiles(root)
  convertChanged(root)
  // The look: app/ui/crmrails.css from this crmrails, and the theme options given to create (crmrails theme later).
  applyTheme(root, nextTheme(root, theme))
  renderAgents(root)
  const lines = [`created ${dir} (crmrails ${VERSION}${lang !== 'en' ? `, interface in ${lang}` : ''}${db === 'postgres' ? ', Postgres' : ''}): ${tenants ? 'organizations (sign-up creates one and its admin), roles, team' : 'sign-in, roles, team'}${example ? '' : '; no business tables yet'}`]
  // The example is built by the same generators an agent runs; their commands are listed in AGENTS.md.
  if (example) lines.push(...(await buildExample(root, example, lang)))
  convertChanged(root)
  setTimeZone(root)
  // The first snapshot: the app as created, so the Changes page and crmrails changes always have a start to count from.
  try {
    takeSnapshot(root, CREATED_NOTE)
  } catch {}

  if (!install) {
    lines.push('skipped install. Next: cd ' + dir + ' && bun install && bunx crmrails db && bun run dev')
    console.log(lines.join('\n'))
    return 0
  }
  if (!hasBun()) {
    lines.push('Bun is required to run the app. Install it: npm install -g bun   (or see https://bun.sh)')
    lines.push(`Then: cd ${dir} && bun install && bunx crmrails db && bun run dev`)
    console.log(lines.join('\n'))
    return 0
  }

  const inst = run('bun', ['install'], { cwd: root })
  if (inst.status !== 0) {
    console.log(lines.join('\n'))
    console.error(inst.stderr || inst.stdout)
    throw new Error('bun install failed')
  }
  const mig = generateMigration(root)
  if (!mig.ok) lines.push(`migration: ${mig.message}`)
  try {
    refreshChangesLog(root)
  } catch {}

  lines.push(`next: cd ${dir} && bun run dev (http://localhost:3000, ${tenants ? 'sign up to create an organization' : 'the first account is admin'}). Agents: read AGENTS.md`)
  console.log(lines.join('\n'))
  return 0
}

/**
 * APP_TZ in .env: this computer's time zone, the business's until changed. Times are shown and entered in it on every page,
 * whatever the viewer's computer says; days of date fields have no zone at all. .env.example says what it is for.
 */
function setTimeZone(root) {
  let zone = 'UTC'
  try {
    const here = Intl.DateTimeFormat().resolvedOptions().timeZone
    if (here && new Intl.DateTimeFormat('en-US', { timeZone: here })) zone = here
  } catch {}
  const env = join(root, '.env')
  const now = existsSync(env) ? readFileSync(env, 'utf8') : ''
  if (!/^APP_TZ=/m.test(now)) writeFileSync(env, `${now}${now && !now.endsWith('\n') ? '\n' : ''}# The business's time zone: times are shown and entered in it (bookings, reminders, reports); this computer's at create.\nAPP_TZ=${zone}\n`)
  const example = join(root, '.env.example')
  if (existsSync(example) && !readFileSync(example, 'utf8').includes('APP_TZ')) {
    writeFileSync(example, readFileSync(example, 'utf8').replace(/^(DATABASE_(?:PATH|URL)=.*\n)/m, `$1\n# Time zone of the business (an IANA name such as Europe/Moscow): times are shown and entered in it; dates have none.\n# create sets it in .env to the computer's own; UTC when unset.\n# APP_TZ=Europe/Moscow\n`))
  }
}

/**
 * Postgres as the app's database: the files of template/postgres over the base (connection, health, reports, backups,
 * tests on PGlite), node-postgres and PGlite in package.json, DATABASE_URL in .env.example.
 */
export function usePostgres(root, pkg) {
  copyDir(join(TEMPLATE_DIR, '..', 'postgres'), root, { overwrite: true })
  pkg.dependencies['@electric-sql/pglite'] = PG_DEPS.pglite
  pkg.dependencies.pg = PG_DEPS.pg
  pkg.devDependencies['@types/pg'] = PG_DEPS.types
  const env = join(root, '.env.example')
  writeFileSync(
    env,
    readFileSync(env, 'utf8').replace(
      /^DATABASE_PATH=data\.db$/m,
      [
        '# Postgres (crmrails help database). Without it: pglite:./data.pglite, Postgres inside the app process, data in that folder.',
        '# DATABASE_URL=postgres://user:password@host:5432/name',
        'DATABASE_URL=pglite:./data.pglite',
      ].join('\n'),
    ),
  )
  const ignore = join(root, '.gitignore')
  writeFileSync(ignore, readFileSync(ignore, 'utf8').replace(/^data\.db-\*$/m, '$&\ndata.pglite/'))
}

export const PG_DEPS = { pglite: '^0.6.1', pg: '^8.23.1', types: '^8.15.6' }

/** --locale and --currency, when given: a locale Intl knows (es-MX) and a three-letter currency code (MXN). */
export function checkFormat({ locale, currency }) {
  if (locale != null) {
    let ok = false
    try {
      ok = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale) && Intl.DateTimeFormat.supportedLocalesOf([locale]).length === 1
    } catch {}
    if (!ok) throw new Error(`--locale ${locale}: a language and region tag such as es-MX, de-AT, en-GB, pt-PT`)
  }
  if (currency != null && !/^[A-Za-z]{3}$/.test(currency)) throw new Error(`--currency ${currency}: a three-letter code such as EUR, MXN, CHF`)
}

/**
 * The app's language: LANG, LOCALE, CURRENCY, WEEK_START and the dictionary import in app/i18n.ts, <html lang> in
 * app/ui/index.html, and the dictionary app/locales/<lang>.ts (es, de, pt, fr: written from the catalog in place of ru.ts).
 */
function setLanguage(root, { lang, locale, currency }) {
  if (lang !== 'en' && lang !== 'ru') {
    writeFileSync(join(root, 'app', 'locales', `${lang}.ts`), baseDictionary(lang))
    rmSync(join(root, 'app', 'locales', 'ru.ts'))
  }
  setI18nConstants(root, { lang, locale: locale ?? FORMATS[lang].locale, currency: (currency ?? FORMATS[lang].currency).toUpperCase(), week: locale ? weekStart(locale) : defaultWeekStart(lang) })
  const html = join(root, 'app', 'ui', 'index.html')
  writeFileSync(html, readFileSync(html, 'utf8').replace(/<html lang="[\w-]+"/, `<html lang="${lang}"`))
}
