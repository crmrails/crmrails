import { existsSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'
import { TEMPLATE_DIR, FRAMEWORK_ROOT, RUNNING_FROM_SOURCE, VERSION } from '../lib/paths.mjs'
import { copyDir, readJSON, writeJSON, saveConfig } from '../lib/project.mjs'
import { renderAgents } from '../lib/packs.mjs'
import { EXAMPLES, buildExample } from '../examples/index.mjs'
import { hasBun, run } from '../lib/run.mjs'
import { generateMigration } from './db.mjs'
import { writeTenantFiles } from './tenants.mjs'
import { applyTheme, nextTheme } from './theme.mjs'

export const LANGS = ['en', 'ru']

export async function create(dir, { install = true, lang = 'en', example = null, tenants = false, theme = {} } = {}) {
  if (!dir) throw new Error('usage: crmrails create <dir> [--lang ru] [--example crm] [--tenants]')
  if (!LANGS.includes(lang)) throw new Error(`--lang ${lang}: supported languages are ${LANGS.join(', ')}`)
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
  writeJSON(pkgPath, pkg)

  if (lang !== 'en') setLanguage(root, lang)
  if (tenants) writeTenantFiles(root)
  saveConfig(root, { version: VERSION, lang, packs: [], entities: {}, ...(tenants ? { tenants: true } : {}) })
  // The look: app/ui/crmrails.css from this crmrails, and the theme options given to create (crmrails theme later).
  applyTheme(root, nextTheme(root, theme))
  renderAgents(root)
  const lines = [`created ${dir} (crmrails ${VERSION}${lang !== 'en' ? `, interface in ${lang}` : ''}): ${tenants ? 'organizations (sign-up creates one and its admin), roles, team' : 'sign-in, roles, team'}${example ? '' : '; no business tables yet'}`]
  // The example is built by the same generators an agent runs; their commands are listed in AGENTS.md.
  if (example) lines.push(...(await buildExample(root, example, lang)))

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

  lines.push(`next: cd ${dir} && bun run dev (http://localhost:3000, ${tenants ? 'sign up to create an organization' : 'the first account is admin'}). Agents: read AGENTS.md`)
  console.log(lines.join('\n'))
  return 0
}

/** The app's language: LANG in app/i18n.ts and <html lang> in app/ui/index.html. */
function setLanguage(root, lang) {
  const i18n = join(root, 'app', 'i18n.ts')
  writeFileSync(i18n, readFileSync(i18n, 'utf8').replace(/^export const LANG = '\w+' as /m, `export const LANG = '${lang}' as `))
  const html = join(root, 'app', 'ui', 'index.html')
  writeFileSync(html, readFileSync(html, 'utf8').replace('<html lang="en">', `<html lang="${lang}">`))
}
