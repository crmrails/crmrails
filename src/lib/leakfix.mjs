// crmrails 0.8.1: generated code of apps made by 0.8.0 and earlier, brought up to date where it is still as crmrails wrote
// it (what changed by hand is listed for the person to do). Run by every add and by crmrails upgrade.
//   accounts — an invite never takes over an account that exists (forgot-password links name their account: a new column);
//              account routes read app/rights.ts ACCOUNT_RIGHTS at runtime (allowAccount) and drop its hidden columns;
//   --assign — handing a row to another person needs reassign in app/rights.ts; managers keep it on these tables.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig } from './project.mjs'
import { hasBun } from './run.mjs'
import { RIGHTS_FILE } from './rights.mjs'
import { TEMPLATE_DIR } from './paths.mjs'

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const read = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null)

/** Returns { changed: [...], byHand: [...], migrate: boolean }. */
export function leakFixes(root) {
  const config = loadConfig(root)
  const changed = []
  const byHand = []
  let migrate = false
  // app/api/_rights.ts: handsOver (generated routes ask it before a write gives a row to someone else).
  const rightsApi = read(root, 'app/api/_rights.ts')
  if (rightsApi && !rightsApi.includes('export function handsOver') && rightsApi.includes('export function rightOf(') && rightsApi.includes('ROW_RULES')) {
    const tmpl = readFileSync(join(TEMPLATE_DIR, 'app', 'api', '_rights.ts'), 'utf8')
    const fn = tmpl.slice(tmpl.indexOf('/**\n * Whether a write hands a row'), tmpl.indexOf('/** What a request does'))
    const at = rightsApi.indexOf('/** What a request does')
    writeFileSync(join(root, 'app/api/_rights.ts'), at >= 0 ? rightsApi.slice(0, at) + fn + rightsApi.slice(at) : `${rightsApi.trimEnd()}\n\n${fn.trimEnd()}\n`)
    changed.push('app/api/_rights.ts (handsOver)')
  }
  // The activity log: changesOf leaves out the columns app/rights.ts hides (whoever reads the log would see them).
  const activity = read(root, 'app/api/_activity.ts')
  const oldSkip = "export function changesOf(before: Record<string, unknown>, after: Record<string, unknown>): string {\n  const skip = ['id', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId']\n"
  if (activity && !activity.includes('hiddenColumns') && read(root, RIGHTS_FILE)) {
    const imp = "import type { SessionUser } from './_guard'\n"
    if (activity.includes(oldSkip) && activity.includes(imp)) {
      const tmpl = readFileSync(join(TEMPLATE_DIR, '..', 'activity', 'app', 'api', '_activity.ts'), 'utf8')
      const fn = tmpl.slice(tmpl.indexOf('/** Columns of `table`'), tmpl.indexOf('/**\n * What an edit changed'))
      const at = activity.lastIndexOf('/**', activity.indexOf(oldSkip))
      const next = activity.slice(0, at) + fn + activity.slice(at).replace(oldSkip, "export function changesOf(before: Record<string, unknown>, after: Record<string, unknown>, table?: string): string {\n  const skip = ['id', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId', ...hiddenColumns(table)]\n")
      writeFileSync(join(root, 'app/api/_activity.ts'), next.replace(imp, `${imp}import { ACCOUNT_RIGHTS, RIGHTS, type Rights } from '../rights'\n`))
      changed.push('app/api/_activity.ts (the log leaves out hidden columns)')
    } else if (activity.includes('export function changesOf(')) byHand.push("app/api/_activity.ts: changesOf must leave out the columns app/rights.ts hides (see a new app's _activity.ts)")
  }
  for (const [k, a] of Object.entries(config.accounts ?? {})) {
    const R = a.recordKey
    // The invites table: accountId (the one account a forgot-password link resets).
    const dbRel = `app/db/${k}Accounts.ts`
    let dbText = read(root, dbRel)
    const invites = dbText?.slice(dbText.indexOf(`export const ${k}Invites`)).split('\n})')[0] ?? ''
    if (dbText && invites && !invites.includes("accountId: integer('account_id')")) {
      const m = dbText.match(new RegExp(`(export const ${k}Invites = \\w+Table\\([^\\n]*\\n(?:[^\\n]*\\n)*?\\s*${R}: integer\\([^)]*\\)\\s*\\.notNull\\(\\)\\s*\\.references\\([^\\n]*\\),\\n)`))
      if (m) {
        dbText = dbText.replace(m[1], `${m[1]}  accountId: integer('account_id').references(() => ${k}Accounts.id, { onDelete: 'cascade' }),\n`)
        writeFileSync(join(root, dbRel), dbText)
        changed.push(`${dbRel} (forgot-password links name their account)`)
        migrate = true
      } else byHand.push(`${dbRel}: add accountId: integer('account_id').references(() => ${k}Accounts.id, { onDelete: 'cascade' }) to ${k}Invites`)
    }
    // The join route: an invite for an e-mail that has an account is refused; a forgot-password link sets only the password.
    const authRel = `app/api/${k}-auth.ts`
    let auth = read(root, authRel)
    if (auth && !auth.includes('invite.accountId')) {
      const old = new RegExp(
        `    const passwordHash = await hashPassword\\(password\\)\\n    const accountId = await db\\.transaction\\(async \\(tx\\) => \\{\\n      await tx\\.update\\(${k}Invites\\)\\.set\\(\\{ usedAt: new Date\\(\\) \\}\\)\\.where\\(eq\\(${k}Invites\\.tokenHash, invite\\.tokenHash\\)\\)\\n      const \\[existing\\] = await tx\\.select\\(\\{ id: ${k}Accounts\\.id \\}\\)\\.from\\(${k}Accounts\\)\\.where\\(eq\\(${k}Accounts\\.email, invite\\.email\\)\\)\\n      // A new invite or a forgot-password link[^\\n]*\\n      if \\(existing\\) \\{\\n        await tx\\.update\\(${k}Accounts\\)\\.set\\(\\{ passwordHash, ${R}: invite\\.${R} \\}\\)`,
      )
      const forgot = `${k}Invites).values({ tokenHash: hashToken(token), ${R}: account.${R}, email,`
      if (old.test(auth) && auth.includes(forgot)) {
        auth = auth
          .replace(
            old,
            [
              `    const [existing] = await db.select({ id: ${k}Accounts.id }).from(${k}Accounts).where(eq(${k}Accounts.email, invite.email))`,
              `    // An invite never takes over an account that exists: its password, sessions and record stay; its owner signs in.`,
              `    if (existing && invite.accountId !== existing.id) throw new HTTPException(409, { message: 'this email already has an account; sign in instead' })`,
              `    const passwordHash = await hashPassword(password)`,
              `    const accountId = await db.transaction(async (tx) => {`,
              `      await tx.update(${k}Invites).set({ usedAt: new Date() }).where(eq(${k}Invites.tokenHash, invite.tokenHash))`,
              `      // A forgot-password link names its account: a new password, and every other session ends.`,
              `      if (existing) {`,
              `        await tx.update(${k}Accounts).set({ passwordHash })`,
            ].join('\n'),
          )
          .replace(forgot, `${k}Invites).values({ tokenHash: hashToken(token), ${R}: account.${R}, accountId: account.id, email,`)
        writeFileSync(join(root, authRel), auth)
        changed.push(`${authRel} (an invite never takes over an existing account)`)
      } else byHand.push(`${authRel}: in POST /join, refuse (409) an invite whose e-mail already has an account unless the link is that account's forgot-password link (invite.accountId); never change its record by a link`)
    }
    // The guard: allowAccount reads ACCOUNT_RIGHTS.
    const guardRel = `app/api/_${k}.ts`
    let guard = read(root, guardRel)
    if (guard && !guard.includes('export const allowAccount')) {
      const at = guard.indexOf('/** Filter for "rows of this')
      const imp = guard.match(/^import \{ [^}]*\} from '\.\.\/db\/schema'\n/m)
      if (at >= 0 && imp) {
        guard = guard.slice(0, at) + allowAccountCode(k) + '\n' + guard.slice(at)
        guard = guard.replace(imp[0], `${imp[0]}import { ACCOUNT_RIGHTS } from '../rights'\nimport { actionOf, strip } from './_rights'\n`)
        writeFileSync(join(root, guardRel), guard)
        changed.push(`${guardRel} (allowAccount: what ACCOUNT_RIGHTS gives, without its hidden columns)`)
      } else byHand.push(`${guardRel}: add allowAccount(table) (see a new app's guard) and use it on each table of app/api/${k}.ts`)
    }
    const routesRel = `app/api/${k}.ts`
    let routes = read(root, routesRel)
    guard = read(root, guardRel)
    if (routes && guard?.includes('export const allowAccount') && !routes.includes('allowAccount(')) {
      const start = `export const ${k}CabinetRoutes = new Hono<AccountEnv>()\n  .use('*', requireAccount)\n`
      const imp = routes.match(new RegExp(`^import \\{ ([^}]*)\\} from '\\./_${esc(k)}'$`, 'm'))
      if (routes.includes(start) && imp) {
        const uses = [`  .use('/summary', allowAccount('${a.record}'))`, ...[...(a.sees ?? []).map((s) => s.table), ...(a.reads ?? [])].map((t) => `  .use('/${t}/*', allowAccount('${t}'))`)]
        routes = routes.replace(start, `${start}  // What app/rights.ts ACCOUNT_RIGHTS.${k} gives them on each table (403 otherwise), without the columns it hides.\n${uses.join('\n')}\n`).replace(imp[0], `import { allowAccount, ${imp[1].trim()} } from './_${k}'`)
        writeFileSync(join(root, routesRel), routes)
        changed.push(`${routesRel} (each table through allowAccount)`)
      } else byHand.push(`${routesRel}: add .use('/<table>/*', allowAccount('<table>')) for each table after requireAccount`)
    }
  }
  // --assign tables: handing a row to someone else needs reassign; managers get it on these tables in app/rights.ts.
  let rights = read(root, RIGHTS_FILE)
  // The frozen helpdesk: managers hand their tickets to a colleague by design.
  const ticketLine = "\n    tickets: { rows: 'own', can: WORK },"
  const managerEnd = rights?.indexOf('// crmrails:rights-manager') ?? -1
  if ((config.packs ?? []).includes('helpdesk') && rights && managerEnd >= 0 && rights.slice(0, managerEnd).includes(ticketLine)) {
    rights = rights.replace(ticketLine, "\n    tickets: { rows: 'own', can: EVERYTHING },")
    writeFileSync(join(root, RIGHTS_FILE), rights)
    changed.push(`${RIGHTS_FILE} (managers keep handing helpdesk tickets to colleagues: reassign)`)
  }
  for (const [T, e] of Object.entries(config.entities ?? {})) {
    if (!e.assign) continue
    const rel = `app/api/${T}.ts`
    let text = read(root, rel)
    if (!text || text.includes(`can(user, '${T}', 'reassign')`)) continue
    const deny = `throw new HTTPException(403, { message: 'your role may not hand rows to another person' })`
    const post = `    // Handed to someone on the team (a manager may give it to a colleague), or kept by whoever adds it.\n    const ownerId = data.ownerId ?? user.id\n    await assertTeamMember(user, ownerId)\n`
    const patch = `    if (data.ownerId !== undefined) await assertTeamMember(user, data.ownerId)\n`
    if (!text.includes(post) || !text.includes(patch) || !text.includes('const visibleRow = ')) {
      byHand.push(`${rel}: answer 403 unless can(user, '${T}', 'reassign') when POST or PATCH gives a row an ownerId other than its own (POST: the caller; PATCH: the row's)`)
      continue
    }
    text = text
      .replace(post, `    // Handed to someone on the team (with reassign in app/rights.ts), or kept by whoever adds it.\n    const ownerId = data.ownerId ?? user.id\n    if (ownerId !== user.id && !can(user, '${T}', 'reassign')) ${deny}\n    await assertTeamMember(user, ownerId)\n`)
      .replace(
        patch,
        `    if (data.ownerId !== undefined) {\n      await assertTeamMember(user, data.ownerId)\n      const [current] = await db.select({ ownerId: ${T}.ownerId }).from(${T}).where(visibleRow(user, id))\n      if (current && current.ownerId !== data.ownerId && !can(user, '${T}', 'reassign')) ${deny}\n    }\n`,
      )
    const ri = text.match(/^import \{ ([^}]*)\} from '\.\/_rights'$/m)
    if (ri && !/\bcan\b/.test(ri[1])) text = text.replace(ri[0], `import { ${ri[1].trim()}, can } from './_rights'`)
    if (!text.includes("from 'hono/http-exception'")) text = text.replace("import { Hono } from 'hono'\n", "import { Hono } from 'hono'\nimport { HTTPException } from 'hono/http-exception'\n")
    writeFileSync(join(root, rel), text)
    changed.push(`${rel} (handing a row to someone else needs reassign)`)
    const line = new RegExp(`(\\n {4}${esc(T)}: \\{ rows: 'own', can: )WORK( \\},)`)
    const managerAt = rights?.indexOf('// crmrails:rights-manager') ?? -1
    const m = rights && managerAt >= 0 ? rights.slice(0, managerAt).match(line) : null
    if (m) {
      rights = rights.slice(0, m.index) + m[0].replace(line, '$1EVERYTHING$2') + rights.slice(m.index + m[0].length)
      writeFileSync(join(root, RIGHTS_FILE), rights)
      changed.push(`${RIGHTS_FILE} (managers keep handing ${T} to colleagues: reassign)`)
    }
  }
  return { changed, byHand, migrate: migrate && hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit')) }
}

/** The allowAccount middleware of an account kind's guard (app/api/_<kind>.ts). */
export function allowAccountCode(k) {
  return `/** 403 unless app/rights.ts ACCOUNT_RIGHTS.${k} lets them do what this request does with \`table\`; drops the columns it hides. */
export const allowAccount = (table: string) =>
  createMiddleware<AccountEnv>(async (c, next) => {
    const right = ACCOUNT_RIGHTS['${k}']?.rights[table]
    if (!right || right.rows === 'none' || !right.can.includes(actionOf(c.req.method, c.req.path))) throw new HTTPException(403, { message: 'your role has no access to this' })
    await next()
    if (!right.hide?.length || !c.res.headers.get('content-type')?.includes('application/json')) return
    const headers = new Headers(c.res.headers)
    headers.delete('content-length')
    c.res = new Response(JSON.stringify(strip(await c.res.json(), right.hide)), { status: c.res.status, headers })
  })
`
}
