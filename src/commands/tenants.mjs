// Organizations: `crmrails create <dir> --tenants`, or `crmrails add tenants` in an app without entities yet.
// Replaces a few base files with their tenant versions (template/tenants/base): an organizations table, orgId on
// users and invites, sign-up that creates an organization and its admin (and e-mails a link that confirms the address),
// a team limited to one organization, visibleTo/inOrg that filter by organization first. From then on `add entity`, `add form` and `import` write orgId too.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TEMPLATE_DIR, TENANTS_DIR } from '../lib/paths.mjs'
import { dialectOf, toPostgres } from '../lib/dialect.mjs'
import { copyDir, findRoot, listFiles, loadConfig, saveConfig } from '../lib/project.mjs'
import { insertAtMarker, renderAgents } from '../lib/packs.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'

/** Russian texts of the tenant files. */
const RU = {
  'Create an organization': 'Создать организацию',
  Organization: 'Организация',
  'I have an account': 'У меня есть учётная запись',
  'Code for public links: {slug}': 'Код для публичных ссылок: {slug}',
  person: 'сотрудник',
  organization: 'организация',
  'nobody can take this yet: the organization has no people': 'Принять это пока некому: в организации нет сотрудников',
  'Confirm your e-mail': 'Подтвердите почту',
  'Hello, {name}. To confirm this e-mail address, open this link within 24 hours: {link}': 'Здравствуйте, {name}. Чтобы подтвердить этот адрес, откройте ссылку в течение 24 часов: {link}',
  'Confirm your e-mail: we sent a link to {email}.': 'Подтвердите почту: мы отправили ссылку на {email}.',
  'Send the link again': 'Отправить ссылку ещё раз',
  'Sent again.': 'Отправлено ещё раз.',
  'Hello, {name}. {who} invited you to {organization}. To set your password and sign in, open this link within 7 days: {link}': 'Здравствуйте, {name}. {who} приглашает вас в {organization}. Чтобы задать пароль и войти, откройте эту ссылку в течение 7 дней: {link}',
}

const lit = (s) => `'${s.replace(/'/g, "\\'")}'`

/** Copy the tenant versions of the base files into the app at root and add their Russian texts. */
export function writeTenantFiles(root) {
  copyDir(join(TENANTS_DIR, 'base'), root, { overwrite: true })
  for (const [en, ru] of Object.entries(RU)) insertAtMarker(root, { file: 'app/locales/ru.ts', marker: 'locales', line: `${lit(en)}: ${lit(ru)},` })
}

export async function addTenants() {
  const root = findRoot()
  const config = loadConfig(root)
  if (config.tenants) {
    console.log('this app has organizations already')
    return 0
  }
  // Classes (crmrails add classes) need no entity, and their tables have no orgId either.
  const entities = [...Object.keys(config.entities ?? {}), ...Object.keys(config.classes ?? {})]
  if (entities.length || config.packs.length) {
    throw new Error(
      `add tenants works on an app without entities or packs yet; this one has ${[...entities, ...config.packs].join(', ')}, whose tables and endpoints have no orgId. ` +
        'Start a new app with crmrails create <dir> --tenants and run the same add entity commands there',
    )
  }
  // The tenant files replace base files; refuse when those were edited, so nothing written by hand is lost.
  // In a Postgres app the files as create wrote them: the template through toPostgres.
  const asMade = (text) => (dialectOf(root) === 'postgres' ? toPostgres(text) : text)
  const edited = listFiles(join(TENANTS_DIR, 'base')).filter((rel) => {
    const mine = join(root, rel)
    const base = join(TEMPLATE_DIR, rel)
    return existsSync(mine) && (!existsSync(base) || readFileSync(mine, 'utf8') !== asMade(readFileSync(base, 'utf8')))
  })
  if (edited.length) throw new Error(`add tenants replaces ${edited.join(', ')}, which changed since crmrails create; put them back as they were (git, or bunx crmrails undo) and run it again`)

  const snap = takeSnapshot(root, 'before add tenants')
  writeTenantFiles(root)
  saveConfig(root, { ...loadConfig(root), tenants: true })
  renderAgents(root)
  const out = [
    'added organizations: sign-up creates an organization and its admin; admins add people to their own organization (app/db/auth.ts, app/api/auth.ts, users.ts, _owned.ts)',
    `snapshot: ${snap} (undo with "crmrails undo")`,
  ]
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) {
    const mig = generateMigration(root)
    out.push(`migration: ${mig.message}`)
    if (mig.ok) out.push('people who already have an account are moved to one organization, "My organization" (code main), and sign in again')
  } else out.push('next: bunx crmrails db')
  out.push('next: bunx crmrails check')
  console.log(out.join('\n'))
  return 0
}
