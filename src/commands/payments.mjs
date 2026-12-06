// crmrails add payments <table> [--amount <money field>] [--for owner|<account kind>] [--kind one-time|package|subscription]
//                              [--count <int field>] [--uses <table>]
// Paying for the rows of a table, with any provider: the first call copies template/payments (the ledger, the provider
// contract with Stripe and manual, the routes, a tab, the staff page, the public pay link page); each call adds the table
// to PAYABLE in app/api/_payable.ts and writes a test. --for <kind>: accounts of that kind pay their own rows from their
// cabinet. --kind package: a paid row adds its count to a ledger of credits (a class pack of 10) with a total that
// cannot go below 0; --uses <table>: each new row there takes one. --kind subscription: a monthly job adds a charge per row,
// and a card subscription at the provider pays them. What it made is recorded in crmrails.json ("payments").
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { findRoot, loadConfig, saveConfig, copyDir } from '../lib/project.mjs'
import { addTexts } from '../lib/i18n.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addTableRight } from '../lib/rights.mjs'
import { TEMPLATE_DIR } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { awaitHelpers } from '../lib/awaits.mjs'
import { addEntity, findTable, lit, localeKeys, tr } from './entity.mjs'
import { addTotal, ensureImport, handlerRange } from './total.mjs'
import { addJob } from './jobs.mjs'
import { addFollowerMoves } from './crm.mjs'

const USAGE = `usage: crmrails add payments <table> [--amount <money field>] [--for owner|<account kind>] [--kind one-time|package|subscription]
                             [--count <int field>] [--uses <table>]
  --amount fee      the money field the charge takes its amount from (the only money field when left out)
  --for parent      accounts of that kind (crmrails add accounts) pay the rows they see; owner (default): staff and pay links
  --kind one-time   an invoice: one charge per row (default)
  --kind package    a pass: when paid, --count (an int field) goes to the row's first required link as credits that
                    --uses <table> takes one by one (a class pack of 10 used by bookings)
  --kind subscription  a monthly charge per row, made by a job on the 1st; a card subscription where the provider has one
  example: crmrails add payments invoices --amount total`

const KINDS = ['one-time', 'package', 'subscription']
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')

/** Russian texts of the payment pages; the rest of the app's dictionary comes from add entity and add accounts. */
export const RU = {
  Payments: 'Платежи',
  'webhook not verified': 'Вебхук не прошёл проверку',
  Payment: 'Платёж',
  'No payments yet': 'Платежей пока нет',
  For: 'За что',
  Amount: 'Сумма',
  Status: 'Статус',
  Paid: 'Оплачено',
  Provider: 'Способ',
  'How paid': 'Как оплачено',
  'by hand': 'отмечено вручную',
  All: 'Все',
  due: 'к оплате',
  pending: 'ждёт подтверждения',
  paid: 'оплачен',
  failed: 'не прошёл',
  refunded: 'возвращён',
  'Pay online': 'Оплатить онлайн',
  'Pay link': 'Ссылка на оплату',
  'Mark paid': 'Отметить оплату',
  'Mark refunded': 'Отметить возврат',
  'New charge': 'Выставить счёт',
  'Charge this month': 'Счёт за этот месяц',
  'Card subscription': 'Подписка картой',
  'Send this link; whoever opens it can pay: {link}': 'Отправьте ссылку; оплатить может любой, кто её откроет: {link}',
  'Pay {amount}': 'Оплатить {amount}',
  Pay: 'Оплатить',
  'Check again': 'Проверить снова',
  'Waiting for the payment provider to confirm the payment.': 'Ждём подтверждения платежа от платёжной системы.',
  'Pay by bank transfer or in cash; reference: #{id}.': 'Оплатите переводом или наличными; номер платежа: #{id}.',
  'Due: {amount}': 'К оплате: {amount}',
  'Not billed yet': 'Ещё без счёта',
  'this is paid already': 'Это уже оплачено',
  'the amount owed changed; this charge is no longer used': 'Сумма к оплате изменилась; этот платёж больше не используется',
  'this pay link does not exist': 'Такой ссылки на оплату нет',
  'only a paid payment can be refunded': 'Вернуть можно только оплаченный платёж',
  'the row this charge was for is gone': 'Записи, за которую этот платёж, больше нет',
  'row deleted': 'запись удалена',
  'this is paid already; waiting for the provider to confirm it': 'Это уже оплачено; ждём подтверждения от платёжной системы',
  'a payment of this is under way; try again in a few minutes': 'Оплата уже идёт; попробуйте снова через несколько минут',
  'Payment recorded: {amount} for {what}': 'Оплата записана: {amount} за {what}',
  'Payment refunded: {amount} for {what}': 'Оплата возвращена: {amount} за {what}',
  'Payment recorded for {what}': 'Оплата записана: {what}',
  'Payment refunded for {what}': 'Оплата возвращена: {what}',
}

function parseArgs(argv) {
  const o = { table: null, amount: null, for: 'owner', kind: 'one-time', count: null, uses: null, title: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const m = a.match(/^--([a-z]+)(?:=(.*))?$/)
    if (!m) {
      if (o.table) throw new Error(`unexpected "${a}"\n${USAGE}`)
      o.table = a
      continue
    }
    if (!(m[1] in o) || m[1] === 'table') throw new Error(`unknown option ${a}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  if (!o.table) throw new Error(USAGE)
  if (!KINDS.includes(o.kind)) throw new Error(`--kind ${o.kind}: one of ${KINDS.join(', ')}`)
  if (o.kind !== 'package' && (o.count || o.uses)) throw new Error(`--count and --uses are for --kind package (a pass with a number of uses)`)
  return o
}

/** The fields of an entity made by add entity, from crmrails.json. */
function entity(config, table, flag) {
  const e = config.entities?.[table]
  if (!e) throw new Error(`${flag}${table}: no entity ${table} made by crmrails add entity; entities: ${Object.keys(config.entities ?? {}).join(', ') || 'none yet'}`)
  return e
}
const fieldOf = (e, name) => e.fields.find((f) => f.name === name || f.key === name)

/** The page title add entity wrote for /<table>/:id (the singular, maybe a --label). */
function titleOf(root, table, singular) {
  const pages = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  return pages.match(new RegExp(`path: '/${table}/:id', title: t\\('((?:\\\\.|[^'])*)'\\)`))?.[1]?.replace(/\\(.)/g, '$1') ?? pascal(words(singular))
}

/** template/payments into the app, once: the ledger, providers, routes, pages, the test helper. */
export function ensureBase(root, out) {
  if (existsSync(join(root, 'app', 'api', '_billing.ts'))) return false
  const { written, skipped } = copyDir(join(TEMPLATE_DIR, '..', 'payments'), root)
  addTableRight(root, 'payments', { rows: 'own', can: 'WORK' })
  if (skipped.length) out.push(`  kept   ${skipped.join(', ')} (exist already; not overwritten)`)
  const inserts = [
    { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './payments'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { paymentRoutes } from './payments'` },
    { file: 'app/api/index.ts', marker: 'imports', line: `import { payRoutes } from './pay'` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/payments', paymentRoutes)` },
    { file: 'app/api/index.ts', marker: 'routes', line: `.route('/pay', payRoutes)` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { Payments } from './pages/Payments'` },
    { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { PayLink } from './pages/PayLink'` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/payments', title: t('Payments'), component: Payments },` },
    { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/pay/:token', title: t('Payment'), component: PayLink, public: true },` },
  ]
  for (const ins of inserts) insertAtMarker(root, ins)
  const envFile = join(root, '.env.example')
  if (existsSync(envFile) && !readFileSync(envFile, 'utf8').includes('PAYMENTS_PROVIDER')) {
    appendFileSync(
      envFile,
      [
        '',
        '# Payments (crmrails help payments): manual (default: staff mark bank transfers and cash paid) or stripe',
        '# PAYMENTS_PROVIDER=stripe',
        '# PAYMENTS_CURRENCY=USD',
        '# STRIPE_SECRET_KEY=',
        '# STRIPE_WEBHOOK_SECRET=     # the webhook at <APP_URL>/api/pay/webhook/stripe',
        '',
      ].join('\n'),
    )
  }
  out.push(`  files  ${written.join(' ')}`)
  return true
}

/** The record page of `table` gets a Payments tab, when it still has the markers add entity wrote. */
function addTab(root, table, e, subscription) {
  const card = `app/ui/pages/${pascal(e.singular)}Card.tsx`
  const text = existsSync(join(root, card)) ? readFileSync(join(root, card), 'utf8') : ''
  if (!text.includes(`// crmrails:${e.singular}-tabs`) || !text.includes(`// crmrails:${e.singular}-imports`)) return `by hand: put <PaymentsTab table=${lit(table)} id={…} /> from '../PaymentsTab' on the page of a ${words(e.singular)}`
  insertAtMarker(root, { file: card, marker: `${e.singular}-imports`, line: `import { PaymentsTab } from '../PaymentsTab'` })
  insertAtMarker(root, { file: card, marker: `${e.singular}-tabs`, line: `{ key: 'payments', title: t('Payments'), content: <PaymentsTab table=${lit(table)} id={r.id}${subscription ? ' subscription' : ''} /> },` })
  return null
}

// ---------------------------------------------------------------------------- accounts that pay (--for <kind>)

function accountRoutes(k, recordKey) {
  return `// crmrails:account ${k}
// Payments of ${k} accounts (crmrails add payments ... --for ${k}): the charges of their own ${words(recordKey.replace(/Id$/, ''))}, paid online.
// Every query keeps mine(c.get('account'), payments.${recordKey}) and ofTheirRows: a charge is theirs while its row is.
// The amount comes from the row, never from the request. crmrails check calls these routes as another ${k} and fails on a leak.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { payments } from '../db/schema'
import { body } from './_validate'
import { notFound } from './_owned'
import { mine, requireAccount, type AccountEnv } from './_${k}'
import { activeProvider } from './_payments'
import { chargeFor, payableOf, payableRow, releasePending, returnUrl, startPayment } from './_billing'
import { PAYABLE, type Payment } from './_payable'

/** The tables ${k} accounts pay for (crmrails add payments <table> --for ${k}). */
const TABLES: string[] = [
  // crmrails:${k}-payables
]
const rowInput = z.object({ table: z.string().min(1).max(60), id: z.number().int() })

/** What ${an(k)} sees of a charge: no owner, no provider ids. */
const fields = {
  id: payments.id,
  paidTable: payments.paidTable,
  paidId: payments.paidId,
  period: payments.period,
  amountCents: payments.amountCents,
  currency: payments.currency,
  status: payments.status,
  refundedCents: payments.refundedCents,
  paidAt: payments.paidAt,
  createdAt: payments.createdAt,
}

/** A row of a table they pay for, if it is theirs; else 404. */
async function theirRow(account: AccountEnv['Variables']['account'], table: string, id: number) {
  const link = TABLES.includes(table) ? payableOf(table).payer?.link : undefined
  if (!link) notFound('row')
  return payableRow(table, id, mine(account, link))
}

/** Charges whose paid row is theirs now: a row moved to another ${k} takes its charges along. */
function ofTheirRows(account: AccountEnv['Variables']['account']) {
  const parts = TABLES.filter((table) => Object.hasOwn(PAYABLE, table) && PAYABLE[table].payer).map((table) => {
    const p = PAYABLE[table]
    return and(eq(payments.paidTable, table), inArray(payments.paidId, db.select({ id: p.id }).from(p.id.table).where(mine(account, p.payer!.link))))
  })
  return parts.length ? or(...parts) : sql\`1 = 0\`
}

async function theirPayment(account: AccountEnv['Variables']['account'], id: number) {
  const [row] = await db.select().from(payments).where(and(eq(payments.id, id), mine(account, payments.${recordKey}), ofTheirRows(account)))
  if (!row) notFound('payment')
  return row
}

/**
 * The charge of a row of theirs carries their ${words(recordKey.replace(/Id$/, ''))}: one made before the row came to them goes over while
 * due or failed. One the earlier ${words(recordKey.replace(/Id$/, ''))} started paying stays theirs until its checkout is closed (releasePending);
 * if it cannot be closed (paid meanwhile), 409.
 */
async function toThem(account: AccountEnv['Variables']['account'], payment: Payment) {
  if (payment.${recordKey} === account.${recordKey} || payment.status === 'paid' || payment.status === 'refunded') return payment
  const open = await releasePending(payment)
  if (!open) throw new HTTPException(409, { message: 'a payment of this is under way; try again in a few minutes' })
  const [moved] = await db
    .update(payments)
    .set({ ${recordKey}: account.${recordKey}, linkHash: null })
    .where(and(eq(payments.id, open.id), inArray(payments.status, ['due', 'failed'])))
    .returning()
  if (!moved) throw new HTTPException(409, { message: 'a payment of this is under way; try again in a few minutes' })
  return moved
}

export const ${k}PaymentRoutes = new Hono<AccountEnv>()
  .use('*', requireAccount)
  // Their charges (and those they paid of rows that went to someone else since), what is due, and rows they may pay that
  // have no charge yet (not the months of a subscription); a row paid by anyone has one.
  .get('/', async (c) => {
    const account = c.get('account')
    const rows = await db.select(fields).from(payments).where(and(mine(account, payments.${recordKey}), or(ofTheirRows(account), inArray(payments.status, ['paid', 'refunded'])))).orderBy(desc(payments.id)).limit(200)
    const dueCents = rows.filter((p) => p.status !== 'paid' && p.status !== 'refunded').reduce((s, p) => s + p.amountCents, 0)
    const unbilled: { table: string; id: number; amountCents: number }[] = []
    for (const table of TABLES) {
      const p = payableOf(table)
      if (p.kind === 'subscription' || !p.payer) continue
      const own = (await p.rows(mine(account, p.payer.link))).slice(0, 100)
      const billed = new Set(
        own.length
          ? (
              await db
                .select({ id: payments.paidId })
                .from(payments)
                .where(and(eq(payments.paidTable, table), inArray(payments.paidId, own.map((r) => r.id)), ne(payments.status, 'refunded'), or(mine(account, payments.${recordKey}), eq(payments.status, 'paid'))))
            ).map((r) => r.id)
          : [],
      )
      for (const r of own) if (!billed.has(r.id)) unbilled.push({ table, id: r.id, amountCents: r.amountCents })
    }
    return c.json({ rows, total: rows.length, dueCents, unbilled })
  })
  .get('/setup', (c) => {
    const p = activeProvider()
    return c.json({ online: p.name !== 'manual', subscriptions: !!p.createSubscription })
  })
  // Pay one of their rows: its charge (made with the row's amount if there is none), started with the provider.
  .post('/pay', body(rowInput), async (c) => {
    const { table, id } = c.req.valid('json')
    const payment = await toThem(c.get('account'), await chargeFor(table, await theirRow(c.get('account'), table, id)))
    return c.json(await startPayment(payment, returnUrl('/${k}/payments')))
  })
  .post('/subscribe', body(rowInput), async (c) => {
    const { table, id } = c.req.valid('json')
    const payment = await toThem(c.get('account'), await chargeFor(table, await theirRow(c.get('account'), table, id)))
    return c.json(await startPayment(payment, returnUrl('/${k}/payments'), { subscription: true }))
  })
  .post('/:id/pay', async (c) => {
    const payment = await theirPayment(c.get('account'), Number(c.req.param('id')))
    return c.json(await startPayment(payment, returnUrl('/${k}/payments')))
  })
`
}

function accountPage(k, K) {
  const api = `client.api['${k}-payments']`
  return `// What ${an(k)} owes and has paid (crmrails add payments ... --for ${k}): /#/${k}/payments. Pay sends them to the provider;
// a payment shows as paid once the provider confirmed it, not when they come back.
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Table, date, money, useAction, useQuery } from '../kit'
import { goPay, isOpen, statusTone } from '../PaymentsTab'
import { t } from '../../i18n'

export function ${K}Payments() {
  const list = useQuery(() => call(${api}.$get()))
  const setup = useQuery(() => call(${api}.setup.$get()))
  const payRow = useAction(async (table: string, id: number) => {
    goPay(await call(${api}.pay.$post({ json: { table, id } })))
    list.reload()
  })
  const pay = useAction(async (id: number) => {
    goPay(await call(${api}[':id'].pay.$post({ param: { id: String(id) } })))
    list.reload()
  })
  const subscribe = useAction(async (table: string, id: number) => goPay(await call(${api}.subscribe.$post({ json: { table, id } }))))
  const online = !!setup.data?.online
  const d = list.data
  return (
    <div className="cr-stack">
      <Card title={t('Payments')} actions={d && d.dueCents > 0 ? <strong>{t('Due: {amount}', { amount: money(d.dueCents) })}</strong> : null}>
        <ErrorText error={list.error ?? pay.error ?? payRow.error ?? subscribe.error} />
        <Table
          rows={d?.rows}
          empty={t('No payments yet')}
          columns={[
            { key: 'for', title: t('For'), render: (p) => \`#\${p.paidId}\${p.period ? ' · ' + p.period : ''}\` },
            { key: 'amount', title: t('Amount'), render: (p) => money(p.amountCents, p.currency) },
            { key: 'status', title: t('Status'), render: (p) => <Badge tone={statusTone(p.status)}>{t(p.status)}</Badge> },
            { key: 'paidAt', title: t('Paid'), render: (p) => (p.paidAt ? date(p.paidAt) : '') },
            {
              key: 'x',
              title: '',
              render: (p) =>
                isOpen(p.status) && online ? (
                  <div className="cr-row">
                    <Button disabled={pay.busy} onClick={() => pay.run(p.id)}>
                      {t('Pay')}
                    </Button>
                    {p.period && setup.data?.subscriptions && (
                      <Button variant="secondary" onClick={() => subscribe.run(p.paidTable, p.paidId)}>
                        {t('Card subscription')}
                      </Button>
                    )}
                  </div>
                ) : isOpen(p.status) ? (
                  t('Pay by bank transfer or in cash; reference: #{id}.', { id: p.id })
                ) : null,
            },
          ]}
        />
      </Card>
      {!!d?.unbilled.length && (
        <Card title={t('Not billed yet')}>
          <Table
            rows={d.unbilled.map((u) => ({ id: \`\${u.table}-\${u.id}\`, table: u.table, rowId: u.id, amountCents: u.amountCents }))}
            columns={[
              { key: 'for', title: t('For'), render: (u) => '#' + u.rowId },
              { key: 'amount', title: t('Amount'), render: (u) => money(u.amountCents) },
              { key: 'x', title: '', render: (u) => <Button onClick={() => payRow.run(u.table, u.rowId)}>{t('Pay')}</Button> },
            ]}
          />
        </Card>
      )}
    </div>
  )
}
`
}
const an = (w) => (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + words(w)

/** Accounts of kind k pay for `table`: a column of payments for their record, their routes and page (once per kind). */
function addPayer(root, config, k, table, written) {
  const acc = config.accounts?.[k]
  if (!acc) throw new Error(`--for ${k}: no accounts of kind ${k}; kinds: ${Object.keys(config.accounts ?? {}).join(', ') || 'none (crmrails add accounts)'}; or --for owner (staff and pay links)`)
  const sees = (acc.sees ?? []).find((s) => s.table === table)
  if (!sees) throw new Error(`--for ${k}: ${k} accounts do not see ${table}, so they could not see what they pay; give them --sees ${table} (crmrails add accounts) or pay by --for owner`)
  const K = pascal(k)
  const key = acc.recordKey
  const dbFile = join(root, 'app', 'db', 'payments.ts')
  if (!new RegExp(`\\b${key}:`).test(readFileSync(dbFile, 'utf8'))) {
    const rec = findTable(root, acc.record)
    if (!rec) throw new Error(`no table ${acc.record} in app/db`)
    insertAtMarker(root, { file: 'app/db/payments.ts', marker: 'payments-imports', line: `import { ${acc.record} } from './${rec.file}'` })
    insertAtMarker(root, { file: 'app/db/payments.ts', marker: 'payments-columns', line: `// The ${words(acc.record.replace(/s$/, ''))} whose ${k} accounts see and pay this charge.` })
    insertAtMarker(root, { file: 'app/db/payments.ts', marker: 'payments-columns', line: `${key}: integer('${snake(key)}').references(() => ${acc.record}.id, { onDelete: 'set null' }),` })
  }
  const routes = `app/api/${k}-payments.ts`
  if (!existsSync(join(root, routes))) {
    writeFileSync(join(root, routes), accountRoutes(k, key))
    writeFileSync(join(root, 'app', 'ui', 'pages', `${K}Payments.tsx`), accountPage(k, K))
    written.push(routes, `app/ui/pages/${K}Payments.tsx`)
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${k}PaymentRoutes } from './${k}-payments'` })
    insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${k}-payments', ${k}PaymentRoutes)` })
    insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${K}Payments } from './pages/${K}Payments'` })
    insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/payments', title: t('Payments'), component: ${K}Payments, portal: true },` })
  }
  insertAtMarker(root, { file: routes, marker: `${k}-payables`, line: `${lit(table)},` })
  return { kind: k, key, link: sees.by }
}

// ---------------------------------------------------------------------------- packages (--kind package)

/** The credits ledger and its total for a package table; with --uses, each new row of that table takes one. */
async function addPackage(root, config, o, e, out) {
  const holderField = e.fields.find((f) => f.type === 'ref' && f.required && f.ref !== o.table)
  if (!holderField) throw new Error(`--kind package: a pass belongs to someone; ${o.table} needs a required link (e.g. client:ref:clients:required) to hold its credits`)
  const holder = holderField.ref
  const ints = e.fields.filter((f) => f.type === 'int')
  const count = o.count ? fieldOf(e, o.count) : ints.length === 1 ? ints[0] : null
  if (!count || count.type !== 'int') throw new Error(o.count ? `--count ${o.count}: ${o.table} has no int field of that name` : `--kind package: name the int field with the number of uses: --count <field>${ints.length ? ` (${ints.map((f) => f.name).join(', ')})` : `; ${o.table} has none (add one, e.g. classes:int:required)`}`)
  const holderEnt = entity(config, holder, 'link ')
  const ledger = `${e.singular}Credits`
  const holderSingular = holderEnt.singular
  const pkgSingular = e.singular
  const total = `${count.name}Left`
  if (!config.entities?.[ledger]) {
    await addEntity([ledger, 'qty:int:required', `${holderSingular}:ref:${holder}:required`, `${pkgSingular}:ref:${o.table}`, 'note:text', '--ledger', '--kind', 'in,out'], { root, snapshot: false, migrate: false, quiet: true })
    await addTotal([`${holder}.${total}`, `sum:${ledger}.qty`, '--min', '0'], { root, snapshot: false, quiet: true })
  }
  const fresh = loadConfig(root)
  const t = fresh.totals?.[`${holder}.${total}`]
  if (!t) throw new Error(`the total ${holder}.${total} is missing from crmrails.json`)
  const ledgerEnt = fresh.entities[ledger]
  const holderKey = ledgerEnt.fields.find((f) => f.ref === holder).key
  const pkgKey = ledgerEnt.fields.find((f) => f.ref === o.table)?.key
  const take = `take${pascal(ledger.replace(/s$/, ''))}`
  const credit = `credit${pascal(pkgSingular)}`
  const rules = [
    `/** The ${words(count.name)} of ${an(pkgSingular)} go to its ${words(holderSingular)} when paid ('in') and back out when refunded ('out'): rows of ${ledger}. */`,
    `async function ${credit}(tx: Tx, payment: Payment, kind: 'in' | 'out') {`,
    `  const [row] = await tx.select({ holder: ${o.table}.${holderField.key}, qty: ${o.table}.${count.key} }).from(${o.table}).where(eq(${o.table}.id, payment.paidId))`,
    `  if (row) await tx.insert(${ledger}).values({ ${holderKey}: row.holder, ${pkgKey ? `${pkgKey}: payment.paidId, ` : ''}qty: row.qty, kind, note: \`payment #\${payment.id}\`, ownerId: payment.ownerId })`,
    `}`,
    ``,
    `/** One use (a visit, a booking): takes 1 from the ${words(holderSingular)}'s ${words(total)} in the caller's transaction; 409 when none is left. */`,
    `export async function ${take}(tx: Tx, ${holderKey}: number, ownerId: number, note: string) {`,
    `  await tx.insert(${ledger}).values({ ${holderKey}, qty: 1, kind: 'out', note, ownerId })`,
    `  const left = (await tx.select({ left: ${t.expr} }).from(${holder}).where(eq(${holder}.id, ${holderKey})))[0]?.left ?? 0`,
    `  if (left < 0) throw new HTTPException(409, { message: ${lit(`no ${words(count.name)} left: pay for ${an(pkgSingular)} first`)} })`,
    `}`,
  ]
  const file = join(root, 'app', 'api', '_payable.ts')
  let text = readFileSync(file, 'utf8')
  text = text.replace('// crmrails:payable-rules', rules.join('\n') + '\n\n// crmrails:payable-rules')
  text = ensureImport(text, ['eq'], 'drizzle-orm')
  text = ensureImport(text, ['HTTPException'], 'hono/http-exception')
  text = ensureImport(text, [ledger, holder, o.table], '../db/schema')
  text = ensureImport(text, [t.expr], '../db/totals')
  writeFileSync(file, text)
  out.push(`  credits ${ledger} (a ledger: in when ${an(pkgSingular)} is paid, out per use); ${holder}.${total} = what is left, never below 0`)
  let uses = null
  if (o.uses) uses = wireUses(root, fresh, o.uses, holder, ledger, holderKey, take, out)
  return { holder, count: count.key, ledger, total, expr: t.expr, take, uses, onPaid: `(tx, payment) => ${credit}(tx, payment, 'in')`, onRefunded: `(tx, payment) => ${credit}(tx, payment, 'out')` }
}

/** POST /api/<uses> takes one credit of the row's holder in the same transaction (409 and nothing saved when none is left). */
function wireUses(root, config, uses, holder, ledger, holderKey, take, out) {
  const ue = entity(config, uses, '--uses ')
  const link = ue.fields.find((f) => f.type === 'ref' && f.ref === holder && f.required)
  if (!link) throw new Error(`--uses ${uses}: it needs a required link to ${holder} (e.g. ${config.entities[holder].singular}:ref:${holder}:required), whose credits it takes`)
  const rel = `app/api/${uses}.ts`
  const path = join(root, rel)
  let text = readFileSync(path, 'utf8')
  const byHand = `by hand: in POST ${rel}, call await ${take}(tx, row.${link.key}, row.ownerId, \`${words(ue.singular)} #\${row.id}\`) from ./_payable inside a db.transaction with the insert`
  const r = handlerRange(text, 'post', '/')
  if (!r || ue.shared) {
    out.push(`  ${byHand}`)
    return null
  }
  let h = text.slice(r[0], r[1])
  const call = `${take}(tx, row.${link.key}, row.ownerId, \`${words(ue.singular)} #\${row.id}\`)`
  if (h.includes(call)) return uses
  const plain = new RegExp(`\\n    const \\[row\\] = await db\\n      \\.insert\\(${uses}\\)\\n      \\.values\\(([^\\n]*)\\)\\n      \\.returning\\(\\)\\n`)
  if (plain.test(h)) {
    h = h.replace(plain, (_, values) => `\n    // Each new ${words(ue.singular)} takes one of its ${words(config.entities[holder].singular)}'s credits (crmrails add payments --uses); none left: 409, nothing saved.\n    const row = await db.transaction(async (tx) => {\n      const [row] = await tx.insert(${uses}).values(${values}).returning()\n      await ${call}\n      return row\n    })\n`)
  } else if (/\n {6}return row\n/.test(h) && h.includes('db.transaction(')) {
    h = h.replace(/\n {6}return row\n/, `\n      await ${call}\n      return row\n`)
  } else {
    out.push(`  ${byHand}`)
    return null
  }
  text = ensureImport(text.slice(0, r[0]) + h + text.slice(r[1]), [take], './_payable')
  writeFileSync(path, text)
  creditsInTests(root, config, uses, holder, ledger, holderKey, out)
  out.push(`  uses   each POST /api/${uses} takes one; none left: 409 and nothing saved (${rel})`)
  return uses
}

/**
 * The generated tests of the --uses table add rows for seeded holders, which now need credits: each seed(<holder>, …)
 * there gets some first.
 */
function creditsInTests(root, config, uses, holder, ledger, holderKey, out) {
  const rel = `app/test/${uses}.test.ts`
  const path = join(root, rel)
  if (!existsSync(path)) return
  let text = readFileSync(path, 'utf8')
  const re = new RegExp(`(?<!withCredits\\()(?:await )?seed\\(${holder}, (\\{[^{}]*\\})\\)`, 'g')
  if (!re.test(text)) return
  text = text.replace(re, (_, values) => `await withCredits(seed(${holder}, ${values}))`)
  text = ensureImport(text, ['db'], '../db/client')
  text = ensureImport(text, [ledger], '../db/schema')
  const helper = [
    ``,
    `/** A ${words(config.entities[holder].singular)} with credits to use: each new ${words(config.entities[uses].singular)} takes one (crmrails add payments --uses ${uses}). */`,
    `async function withCredits<T extends { id: number; ownerId: number }>(pending: T | PromiseLike<T>) {`,
    `  const row = await pending`,
    `  await db.insert(${ledger}).values({ ${holderKey}: row.id, qty: 100, kind: 'in', note: 'test credits', ownerId: row.ownerId })`,
    `  return row`,
    `}`,
  ]
  const lines = text.split('\n')
  let last = -1
  lines.forEach((l, i) => {
    if (/^import\s/.test(l)) last = i
  })
  lines.splice(last + 1, 0, ...helper)
  writeFileSync(path, lines.join('\n'))
  out.push(`  tests  ${rel}: the ${holder} it seeds get credits first (withCredits)`)
}

// ---------------------------------------------------------------------------- subscriptions (--kind subscription)

async function addMonthly(root, table, out) {
  const name = `${table}Charges`
  if (existsSync(join(root, 'app', 'jobs', `${name}.ts`))) return name
  await addJob([name, '--every', '1mo', '--day', '1', '--at', '06:00'], { root, snapshot: false, migrate: false, quiet: true })
  const file = join(root, 'app', 'jobs', `${name}.ts`)
  let text = readFileSync(file, 'utf8')
  text = text.replace(/  async run\(\{ now, slot \}\) \{\n[\s\S]*?\n  \},\n/, `  async run({ slot }) {\n    // One due charge per ${words(table.replace(/s$/, ''))} and month (PAYABLE.${table}.active picks the rows); a second run adds nothing.\n    chargeMonth(${lit(table)}, monthOf(slot))\n  },\n`)
  text = text.replace(`import type { Job } from './_scheduler'`, `import type { Job } from './_scheduler'\nimport { chargeMonth, monthOf } from '../api/_billing'`)
  writeFileSync(file, text)
  out.push(`  monthly app/jobs/${name}.ts: a due charge per row on the 1st at 06:00 (APP_TZ); a card subscription at the provider pays them`)
  return name
}

// ---------------------------------------------------------------------------- the entry and the test

function entryText(o, e, amount, ownerKey, title, payer, pkg) {
  const T = o.table
  const cols = [`id: ${T}.id`, `ownerId: ${T}.${ownerKey}`, `amountCents: ${T}.${amount.key}`]
  if (payer) cols.push(`payerId: ${T}.${payer.link}`)
  const L = [`${T}: {`, `  kind: ${lit(o.kind)},`, `  title: ${tr(title)},`, `  id: ${T}.id,`, `  owner: ${T}.${ownerKey},`]
  L.push(`  rows: (where) => db.select({ ${cols.join(', ')} }).from(${T}).where(where),`)
  if (payer) L.push(`  payer: { kind: ${lit(payer.kind)}, key: ${lit(payer.key)}, link: ${T}.${payer.link} },`)
  if (o.kind === 'subscription') L.push(`  // active: eq(${T}.status, 'active'), — only these rows get a charge each month`)
  if (pkg) L.push(`  onPaid: ${pkg.onPaid},`, `  onRefunded: ${pkg.onRefunded},`)
  L.push(`},`)
  return L
}

function testText(o, e, amount, pkg) {
  const T = o.table
  const L = []
  L.push(`// Payments of ${T}: tests written by \`crmrails add payments\`. crmrails check runs them; the provider is a fake (no network).`)
  L.push(`import { expect, test } from 'bun:test'`)
  L.push(`import { and, count, eq } from 'drizzle-orm'`)
  L.push(`import { db } from '../db/client'`)
  L.push(`import { ${[T, 'payments', 'paymentEvents', ...(pkg ? [pkg.holder] : [])].join(', ')} } from '../db/schema'`)
  if (o.kind === 'subscription') L.push(`import { chargeMonth } from '../api/_billing'`)
  if (pkg) L.push(`import { ${pkg.take} } from '../api/_payable'`, `import { ${pkg.expr} } from '../db/totals'`)
  L.push(`import { as, seed } from './harness'`)
  L.push(`import { useFakeProvider } from './fake-pay'`)
  L.push(``)
  L.push(`const fake = useFakeProvider()`)
  L.push(`const paymentRow = async (id: number) => (await db.select().from(payments).where(eq(payments.id, id)))[0]`)
  L.push(``)
  L.push(`test('${T}: the amount comes from the row; only a verified webhook marks it paid, once; manager B sees nothing', async () => {`)
  L.push(`  const a = as('manager')`)
  L.push(`  const b = as('manager')`)
  L.push(`  const row = seed(${T}, { ${e.shared ? 'createdBy' : 'ownerId'}: a.user.id, ${amount.key}: 4321${pkg ? `, ${pkg.count}: 3` : ''} })`)
  L.push(`  const charge = await a.request('POST', '/payments/charge', { table: '${T}', id: row.id, amountCents: 1 })`)
  L.push(`  expect(charge.status).toBe(200)`)
  L.push(`  expect(charge.body.amountCents).toBe(4321)`)
  L.push(`  const started = await a.request('POST', \`/payments/\${charge.body.id}/pay\`, { amountCents: 1 })`)
  L.push(`  expect(started.status).toBe(200)`)
  L.push(`  expect(fake.charges.at(-1)?.amountCents).toBe(4321)`)
  L.push(`  // The payer coming back (redirectUrl) changes nothing: it stays pending until the provider's webhook.`)
  L.push(`  expect(paymentRow(charge.body.id).status).toBe('pending')`)
  L.push(`  const paid = { ref: String(charge.body.id), paymentId: 'pay_${T}_1', status: 'paid', amountCents: 4321, currency: charge.body.currency, eventId: 'evt_${T}_1' } as const`)
  L.push(`  expect((await fake.deliver(paid, { signature: 'forged' })).status).toBe(400)`)
  L.push(`  expect((await fake.deliver({ ...paid, eventId: 'evt_${T}_cheap', amountCents: 1 })).status).toBe(200)`)
  L.push(`  expect(paymentRow(charge.body.id).status).toBe('pending')`)
  L.push(`  expect((await fake.deliver(paid)).status).toBe(200)`)
  L.push(`  expect((await fake.deliver(paid)).status).toBe(200)`)
  L.push(`  expect(paymentRow(charge.body.id).status).toBe('paid')`)
  L.push(`  expect((await db.select({ n: count() }).from(paymentEvents).where(and(eq(paymentEvents.provider, 'fake'), eq(paymentEvents.key, 'evt_${T}_1'))))[0]?.n).toBe(1)`)
  if (pkg) {
    L.push(`  // Paid once, credited once: the second delivery added nothing.`)
    L.push(`  expect((await db.select({ left: ${pkg.expr} }).from(${pkg.holder}).where(eq(${pkg.holder}.id, row.${pkg.holderKey})))[0]?.left).toBe(3)`)
  }
  L.push(`  expect((await a.request('POST', \`/payments/\${charge.body.id}/pay\`)).status).toBe(409)`)
  L.push(`  expect((await b.request('GET', \`/payments/\${charge.body.id}\`)).status).toBe(404)`)
  L.push(`  expect((await b.request('GET', '/payments')).body.rows).toHaveLength(0)`)
  L.push(`  expect((await b.request('POST', \`/payments/\${charge.body.id}/mark-paid\`)).status).toBe(404)`)
  L.push(`})`)
  if (pkg) {
    L.push(``)
    L.push(`test('${T}: each use takes one credit; with none left it is refused and nothing is saved', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const holder = seed(${pkg.holder})`)
    L.push(`  await expect(db.transaction((tx) => ${pkg.take}(tx, holder.id, a.user.id, 'test'))).rejects.toThrow()`)
    L.push(`})`)
  }
  if (o.kind === 'subscription') {
    L.push(``)
    L.push(`test('${T}: one charge per row and month, however often the job runs; a subscription webhook pays the open month', async () => {`)
    L.push(`  const a = as('manager')`)
    L.push(`  const row = seed(${T}, { ${e.shared ? 'createdBy' : 'ownerId'}: a.user.id, ${amount.key}: 2500 })`)
    L.push(`  await chargeMonth('${T}', '2031-01')`)
    L.push(`  await chargeMonth('${T}', '2031-01')`)
    L.push(`  const months = await db.select().from(payments).where(and(eq(payments.paidTable, '${T}'), eq(payments.paidId, row.id)))`)
    L.push(`  expect(months).toHaveLength(1)`)
    L.push(`  expect(months[0]).toMatchObject({ period: '2031-01', status: 'due', amountCents: 2500 })`)
    L.push(`  await fake.deliver({ ref: \`${T}:\${row.id}\`, paymentId: 'inv_${T}_1', status: 'paid', amountCents: 2500, currency: months[0].currency, eventId: 'evt_${T}_sub' })`)
    L.push(`  expect(paymentRow(months[0].id).status).toBe('paid')`)
    L.push(`})`)
  }
  return awaitHelpers(L.join('\n'), ['as', 'seed', 'newOrg', 'paymentRow']) + '\n'
}

/** Everything that can be refused, before anything is written. */
function preflight(root, config, o, e) {
  // The places in _payable.ts the entry (and a package's rules) go: never guessed in a file changed by hand.
  const payable = join(root, 'app', 'api', '_payable.ts')
  const text = existsSync(payable) ? readFileSync(payable, 'utf8') : null
  if (text !== null && !/^\s*\/\/ crmrails:payable$/m.test(text)) throw new Error(`app/api/_payable.ts has no // crmrails:payable line in PAYABLE (changed by hand), so add payments cannot add ${o.table}: put the line back as the last line of PAYABLE, or write the entry by hand (crmrails help payments)`)
  if (text !== null && o.kind === 'package' && !text.includes('// crmrails:payable-rules')) throw new Error(`app/api/_payable.ts has no // crmrails:payable-rules line (changed by hand), so add payments cannot add the rules of a package: put the line back above PAYABLE, or write them by hand (crmrails help payments)`)
  if (o.for !== 'owner') {
    const acc = config.accounts?.[o.for]
    if (!acc) throw new Error(`--for ${o.for}: no accounts of kind ${o.for}; kinds: ${Object.keys(config.accounts ?? {}).join(', ') || 'none (crmrails add accounts)'}; or --for owner (staff and pay links)`)
    if (!(acc.sees ?? []).some((s) => s.table === o.table)) throw new Error(`--for ${o.for}: ${o.for} accounts do not see ${o.table}, so they could not see what they pay; give them --sees ${o.table} (crmrails add accounts) or pay by --for owner`)
    if (!findTable(root, acc.record)) throw new Error(`no table ${acc.record} in app/db`)
  }
  if (o.kind !== 'package') return
  const holderField = e.fields.find((f) => f.type === 'ref' && f.required && f.ref !== o.table)
  if (!holderField) throw new Error(`--kind package: a pass belongs to someone; ${o.table} needs a required link (e.g. client:ref:clients:required) to hold its credits`)
  const holderEnt = entity(config, holderField.ref, 'link ')
  if (holderEnt.shared) throw new Error(`--kind package: ${holderField.ref} is --shared (no owner), so its credits would have none; link the pass to an owned table`)
  const ints = e.fields.filter((f) => f.type === 'int')
  const count = o.count ? fieldOf(e, o.count) : ints.length === 1 ? ints[0] : null
  if (!count || count.type !== 'int') throw new Error(o.count ? `--count ${o.count}: ${o.table} has no int field of that name` : `--kind package: name the int field with the number of uses: --count <field>${ints.length ? ` (${ints.map((f) => f.name).join(', ')})` : `; ${o.table} has none (add one, e.g. classes:int:required)`}`)
  if (config.entities?.[`${e.singular}Credits`] && !config.totals?.[`${holderField.ref}.${count.name}Left`]) throw new Error(`${e.singular}Credits exists already and is not the ledger add payments makes; rename it, or write the package by hand (crmrails help payments)`)
  if (o.uses) {
    const ue = entity(config, o.uses, '--uses ')
    if (!ue.fields.some((f) => f.type === 'ref' && f.ref === holderField.ref && f.required)) throw new Error(`--uses ${o.uses}: it needs a required link to ${holderField.ref} (e.g. ${holderEnt.singular}:ref:${holderField.ref}:required), whose credits it takes`)
  }
}

// ---------------------------------------------------------------------------- a charge goes with its row

/** Each [from, to] in turn; null when a `from` is not in the text exactly (a file changed by hand is left as it is). */
function spliceAll(text, pairs) {
  for (const [from, to] of pairs) {
    if (!text.includes(from)) return null
    text = text.replace(from, () => to)
  }
  return text
}

const OPEN_SQL = "inArray(payments.status, ['due', 'pending', 'failed'])"
// The charges a new payer takes over: not one the earlier payer is paying (pending), whose checkout stays theirs.
const WAITING_SQL = "inArray(payments.status, ['due', 'failed'])"

/** ofVisibleRows as crmrails 0.9.1 wrote it; apps of 0.9.0 get it first, then the 0.9.2 changes below. */
const OF_VISIBLE_091 = "/** Charges whose paid row this user may see (whatever the row's status: a paid invoice too). */\nfunction ofVisibleRows(user: SessionUser) {\n  const parts = Object.entries(PAYABLE).map(([table, p]) => and(eq(payments.paidTable, table), inArray(payments.paidId, db.select({ id: p.id }).from(p.id.table).where(visibleTo(user, p.owner)))))\n  return parts.length ? or(...parts) : sql`1 = 0`\n}\n\n"

/**
 * app/api/payments.ts of an older app, where it is as crmrails wrote it: a charge is reached only by whoever sees its row
 * (0.9.0 apps), and a role that sees every payment (admins) also finds those whose row is gone, to refund them (0.9.1).
 */
function staffRoutesUp(root, out) {
  const rel = 'app/api/payments.ts'
  const path = join(root, rel)
  let text = readFileSync(path, 'utf8')
  if (text.includes('function rowGone(')) return
  const fresh = readFileSync(join(TEMPLATE_DIR, '..', 'payments', 'app', 'api', 'payments.ts'), 'utf8')
  const was090 = !text.includes('function ofVisibleRows(')
  if (was090) {
    const doc = '/** Charge `id`, if this user may see it; else 404. */\n'
    const oldOne = 'async function visiblePayment(user: SessionUser, id: number) {\n  const [row] = await db.select().from(payments).where(and(eq(payments.id, id), visibleTo(user, payments.ownerId)))\n'
    const oldList = "    const where = and(\n      visibleTo(c.get('user'), payments.ownerId),\n"
    text = spliceAll(text, [
      [doc + oldOne, OF_VISIBLE_091 + doc + oldOne.replace('visibleTo(user, payments.ownerId))', 'visibleTo(user, payments.ownerId), ofVisibleRows(user))')],
      [oldList, `${oldList}      ofVisibleRows(c.get('user')),\n`],
    ])
    if (text) text = ensureImport(ensureImport(text, ['inArray', 'or', 'sql'], 'drizzle-orm'), ['PAYABLE'], './_payable')
  }
  const fnAt = fresh.lastIndexOf('/**', fresh.indexOf('function ofVisibleRows('))
  const liveAt = fresh.lastIndexOf('/**', fresh.indexOf('async function livePayment('))
  const live = fresh.slice(liveAt, fresh.indexOf('\n}\n', liveAt) + 3)
  text =
    text &&
    spliceAll(text, [
      [OF_VISIBLE_091, fresh.slice(fnAt, fresh.indexOf('/** Charge `id`'))],
      ["  if (!row) notFound('payment')\n  return row\n}\n", `  if (!row) notFound('payment')\n  return (await markGone([row]))[0]!\n}\n\n${live}`],
      ['    return c.json({ rows, total })\n', '    return c.json({ rows: await markGone(rows), total })\n'],
      ["const payment = await visiblePayment(c.get('user'), Number(c.req.param('id')))\n    return c.json(await startPayment(", "const payment = await livePayment(c.get('user'), Number(c.req.param('id')))\n    return c.json(await startPayment("],
      ["const payment = await visiblePayment(c.get('user'), Number(c.req.param('id')))\n    if (payment.status === 'paid'", "const payment = await livePayment(c.get('user'), Number(c.req.param('id')))\n    if (payment.status === 'paid'"],
      ["const payment = await visiblePayment(user, Number(c.req.param('id')))\n    const done = await markPaid(", "const payment = await livePayment(user, Number(c.req.param('id')))\n    const done = await markPaid("],
    ])
  if (!text) {
    out.byHand.push(
      `${rel}: ${was090 ? 'find a charge only if the caller also sees its row (ofVisibleRows: payments.paidId in the ids of PAYABLE[paidTable] filtered by visibleTo(user, PAYABLE[paidTable].owner)) on the list and on /:id, /:id/pay, /:id/link, /:id/mark-paid, /:id/mark-refunded; ' : ''}let a role with rows: 'all' on payments (admins) also find the charges whose row is gone (paidTable not in PAYABLE, or paidId not among the ids of its table), with rowGone: true on the list and on GET /:id, and answer 409 for them on /:id/pay, /:id/link and /:id/mark-paid, as app/api/payments.ts of a new app does`,
    )
    return
  }
  text = ensureImport(ensureImport(text, ['notInArray'], 'drizzle-orm'), ['rightOf'], './_rights')
  writeFileSync(path, text)
  addTexts(root, { known: { 'the row this charge was for is gone': RU['the row this charge was for is gone'], 'row deleted': RU['row deleted'] } })
  out.changed.push(`${rel}: ${was090 ? 'a charge is reached only by whoever sees its row; ' : ''}admins also find the charges whose row is gone (rowGone), to refund them`)
}

/** app/api/_billing.ts: a charge whose table left PAYABLE can still be refunded (and a late webhook recorded). */
function billingUp(root, out) {
  const rel = 'app/api/_billing.ts'
  const path = join(root, rel)
  const text = readFileSync(path, 'utf8')
  if (text.includes('export const entryOf')) return
  const pairs = [
    ['/** Row `id` of a payable table,', '/** The PAYABLE entry of a table, or undefined once it is gone from PAYABLE: its old charges can still be refunded. */\nexport const entryOf = (table: string): Payable | undefined => (Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined)\n\n/** Row `id` of a payable table,'],
    ['  if (done) await payableOf(done.paidTable).onPaid?.(tx, done)\n', '  if (done) await entryOf(done.paidTable)?.onPaid?.(tx, done)\n'],
    ['  if (done && full) await payableOf(done.paidTable).onRefunded?.(tx, done)\n', '  if (done && full) await entryOf(done.paidTable)?.onRefunded?.(tx, done)\n'],
  ]
  // Only where the ledger has the kind balance (invoices): the paid webhook asks whether the row was overpaid.
  const note = "        const note = payableOf(payment.paidTable).kind === 'balance' ? await overpaid(payment, provider) : {}\n"
  if (text.includes(note)) pairs.push([note, note.replace('payableOf(payment.paidTable).kind', 'entryOf(payment.paidTable)?.kind')])
  const done = spliceAll(text, pairs)
  if (!done) {
    out.byHand.push(`${rel}: when a charge's table is no longer in PAYABLE, setPaid and setRefunded skip its onPaid/onRefunded instead of failing (entryOf(table)?.onRefunded?.(tx, done), with entryOf = Object.hasOwn(PAYABLE, table) ? PAYABLE[table] : undefined), so admins can refund it`)
    return
  }
  writeFileSync(path, ensureImport(done, ['type Payable'], './_payable'))
  out.changed.push(`${rel}: a charge whose table is no longer payable can still be refunded`)
}

/** SHA-256 of app/test/fake-pay.ts as crmrails 0.9.0-0.9.2 copied it. */
const FAKE_PAY_092 = 'bbbb2065f578fb03a9813ad21f03e6c020a1f530c1e2d8587a124edce50571dd'

/**
 * 0.10 in app/api/_billing.ts and app/api/_payments.ts: one open checkout per charge (Pay again gives the open one, or
 * closes it first), a charge paid already and paid again at the provider is noted for a refund, a pay link of a deleted
 * row opens nothing; app/test/fake-pay.ts gets checkouts. Where the files are as crmrails 0.9.2 wrote them.
 */
function checkoutsUp(root, out) {
  const dir = join(TEMPLATE_DIR, '..', 'payments', 'app')
  const fresh = readFileSync(join(dir, 'api', '_billing.ts'), 'utf8')
  const rel = 'app/api/_billing.ts'
  const path = join(root, rel)
  const text = readFileSync(path, 'utf8')
  if (!text.includes('async function earlierCheckout(') && text.includes('export const entryOf')) {
    const startAt = fresh.indexOf('  // One open checkout per charge')
    const twiceAt = fresh.lastIndexOf('/**', fresh.indexOf('function paidTwice('))
    const paidOld = "      if (payment.status === 'paid' || payment.status === 'refunded') outcome = 'paid already'\n"
    const paidAt = fresh.indexOf("      if ((payment.status === 'paid'")
    const refused = "  if (payment.status === 'paid' || payment.status === 'refunded') throw new HTTPException(409, { message: 'this is paid already' })\n"
    const done = spliceAll(text, [
      ["import { activeProvider, type WebhookResult } from './_payments'\n", "import { activeProvider, providers, type PaymentProvider, type WebhookResult } from './_payments'\n"],
      [refused, refused + "  if (!(await rowExists(payment))) throw new HTTPException(409, { message: 'the row this charge was for is gone' })\n"],
      [
        "  const started = subscription ? await provider.createSubscription!(charge, returnUrl) : await provider.createPayment(charge, returnUrl)\n  if (provider.name !== 'manual') {\n    await db\n      .update(payments)\n      .set({ status: 'pending', provider: provider.name, providerId: started.paymentId, problem: null })\n      .where(and(eq(payments.id, payment.id), inArray(payments.status, [...OPEN])))\n  }\n  return { provider: provider.name, redirectUrl: started.redirectUrl }\n}\n\n",
        fresh.slice(startAt, fresh.indexOf('export const hashToken')),
      ],
      ["export async function paymentByLink(token: string) {\n  const [row] = token.length >= 20 ? await db.select().from(payments).where(eq(payments.linkHash, hashToken(token))) : []\n  if (!row) throw", "/** The charge of a pay link; 404 also once the row it is for is deleted. */\nexport async function paymentByLink(token: string) {\n  const [row] = token.length >= 20 ? await db.select().from(payments).where(eq(payments.linkHash, hashToken(token))) : []\n  if (!row || !(await rowExists(row))) throw"],
      ['/**\n * Record a verified webhook.', fresh.slice(twiceAt, fresh.indexOf('/**\n * Record a verified webhook.')) + '/**\n * Record a verified webhook.'],
      [`${paidOld}      else if (r.amountCents`, fresh.slice(paidAt, fresh.indexOf('      } else if (r.amountCents', paidAt) + 30)],
    ])
    if (done) {
      writeFileSync(path, ensureImport(done, ['isNull'], 'drizzle-orm'))
      out.changed.push(`${rel}: Pay pressed again gives the checkout that is open; a charge paid already and paid again at the provider is noted for a refund; a pay link of a deleted row opens nothing`)
    } else out.byHand.push(`${rel}: in startPayment, give the open checkout of a pending charge again (provider.checkout) or close it first (provider.closeCheckout), refuse a charge whose row is deleted; in paymentByLink, 404 when the row is deleted; in applyWebhook, a paid event of a charge paid already by another payment notes the overpayment in problem; as app/api/_billing.ts of a new app does`)
  }
  const prov = 'app/api/_payments.ts'
  const ptext = readFileSync(join(root, prov), 'utf8')
  const pfresh = readFileSync(join(dir, 'api', '_payments.ts'), 'utf8')
  if (!ptext.includes('checkout?(paymentId: string)')) {
    const slice = (from, to) => pfresh.slice(pfresh.indexOf(from), pfresh.indexOf(to))
    const stripeAt = pfresh.indexOf('  async checkout(paymentId) {')
    const done = spliceAll(ptext, [
      ['export interface PaymentProvider {', slice('/** What became of a checkout', 'export interface PaymentProvider {') + 'export interface PaymentProvider {'],
      ['  createSubscription?(charge: Charge, returnUrl: string): Promise<{ paymentId: string; redirectUrl: string | null }>\n', slice('  createSubscription?(charge', '  /**\n   * Check the request really comes')],
      [
        "async function stripeCall(path: string, form: URLSearchParams) {\n  // STRIPE_API_URL: another address of the same API (stripe-mock, a test double); unset in production.\n  const res = await payHttp.fetch(`${process.env.STRIPE_API_URL ?? 'https://api.stripe.com'}/v1/${path}`, {\n    method: 'POST',\n    headers: { authorization: `Bearer ${env('STRIPE_SECRET_KEY')}`, 'content-type': 'application/x-www-form-urlencoded' },\n    body: form,\n  })\n  const body = (await res.json()) as { id?: string; url?: string; error?: { message?: string } }\n  if (!res.ok || !body.id) throw new Error(`stripe: ${body.error?.message ?? res.status}`)\n  return { paymentId: body.id, redirectUrl: body.url ?? null }\n}\n",
        slice('/** A request to the Stripe API', 'function checkoutForm(').slice(0, -1),
      ],
      ["  createSubscription: (charge, returnUrl) => stripeCall('checkout/sessions', checkoutForm(charge, returnUrl, 'subscription')),\n", "  createSubscription: (charge, returnUrl) => stripeCall('checkout/sessions', checkoutForm(charge, returnUrl, 'subscription')),\n" + pfresh.slice(stripeAt, pfresh.indexOf('  async verifyWebhook(req, rawBody) {'))],
    ])
    if (done) {
      writeFileSync(join(root, prov), done)
      out.changed.push(`${prov}: providers may give an open checkout again (checkout, closeCheckout); Stripe does`)
    } else out.byHand.push(`${prov}: add checkout(paymentId) and closeCheckout(paymentId) to PaymentProvider and to stripe (GET /v1/checkout/sessions/:id, POST …/expire), as app/api/_payments.ts of a new app does; without them every Pay opens a new checkout`)
  }
  // The test helper: replaced only while it is word for word the one 0.9.2 copied.
  const fake = join(root, 'app', 'test', 'fake-pay.ts')
  if (existsSync(fake) && createHash('sha256').update(readFileSync(fake, 'utf8')).digest('hex') === FAKE_PAY_092) {
    writeFileSync(fake, readFileSync(join(dir, 'test', 'fake-pay.ts'), 'utf8'))
    out.changed.push('app/test/fake-pay.ts: the fake provider keeps its checkouts (fake.checkouts)')
  }
  addTexts(root, { known: { 'this is paid already; waiting for the provider to confirm it': RU['this is paid already; waiting for the provider to confirm it'], 'a payment of this is under way; try again in a few minutes': RU['a payment of this is under way; try again in a few minutes'] } })
}

/** toThem of app/api/<kind>-payments.ts as crmrails 0.9.2 wrote it: a charge being paid went over to the new payer too. */
const toThem092 = (key) =>
  `/** The charge of a row of theirs carries their ${words(key.replace(/Id$/, ''))}: one made before the row came to them goes over, while open. */\nasync function toThem(account: AccountEnv['Variables']['account'], payment: Payment) {\n  if (payment.${key} === account.${key} || payment.status === 'paid' || payment.status === 'refunded') return payment\n  const [moved] = await db\n    .update(payments)\n    .set({ ${key}: account.${key}, linkHash: null })\n    .where(and(eq(payments.id, payment.id), inArray(payments.status, ['due', 'pending', 'failed'])))\n    .returning()\n  return moved ?? payment\n}\n`
const toThemNow = (fresh) => fresh.slice(fresh.lastIndexOf('/**', fresh.indexOf('async function toThem(')), fresh.indexOf('\n}\n', fresh.indexOf('async function toThem(')) + 3)

/** The routes of accounts that pay (--for <kind>): a charge is theirs while its row is; one of their row comes over to them. */
function accountRoutesUp(root, config, out) {
  const kinds = [...new Set(Object.values(config.payments ?? {}).filter((p) => p.for && p.for !== 'owner').map((p) => p.for))]
  for (const k of kinds) {
    const rel = `app/api/${k}-payments.ts`
    const path = join(root, rel)
    const key = config.accounts?.[k]?.recordKey
    if (!key || !existsSync(path)) continue
    const text = readFileSync(path, 'utf8')
    if (text.includes('function ofTheirRows(')) {
      accountRoutes010Up(root, rel, k, key, out)
      continue
    }
    const fresh = accountRoutes(k, key)
    // As 0.9.2 wrote it; accountRoutes010Up then brings it to this version.
    const block = fresh.slice(fresh.indexOf('/** Charges whose paid row is theirs now'), fresh.indexOf(`export const ${k}PaymentRoutes`)).replace(toThemNow(fresh), () => toThem092(key))
    const oldTheir = `async function theirPayment(account: AccountEnv['Variables']['account'], id: number) {\n  const [row] = await db.select().from(payments).where(and(eq(payments.id, id), mine(account, payments.${key})))\n  if (!row) notFound('payment')\n  return row\n}\n\n`
    const pay = "    const payment = await chargeFor(table, await theirRow(c.get('account'), table, id))\n"
    const toThem = "    const payment = await toThem(c.get('account'), await chargeFor(table, await theirRow(c.get('account'), table, id)))\n"
    const done = spliceAll(text, [
      [`// Every query keeps mine(c.get('account'), payments.${key}); the amount comes from the row, never from the request.\n// crmrails check calls these routes as another ${k} and fails on a leak.\n`, fresh.slice(fresh.indexOf('// Every query keeps'), fresh.indexOf('import { Hono }'))],
      ["import { and, desc, eq, inArray, ne } from 'drizzle-orm'\n", "import { and, desc, eq, inArray, ne, or, sql } from 'drizzle-orm'\n"],
      ["import { chargeFor, payableOf, payableRow, returnUrl, startPayment } from './_billing'\n", "import { chargeFor, payableOf, payableRow, returnUrl, startPayment } from './_billing'\nimport { PAYABLE, type Payment } from './_payable'\n"],
      [oldTheir, block],
      [`.from(payments).where(mine(account, payments.${key})).orderBy(desc(payments.id))`, `.from(payments).where(and(mine(account, payments.${key}), ofTheirRows(account))).orderBy(desc(payments.id))`],
      [".where(and(eq(payments.paidTable, table), inArray(payments.paidId, own.map((r) => r.id)), ne(payments.status, 'refunded')))", `.where(and(eq(payments.paidTable, table), inArray(payments.paidId, own.map((r) => r.id)), ne(payments.status, 'refunded'), mine(account, payments.${key})))`],
      [pay, toThem],
      [pay, toThem],
    ])
    if (!done) {
      out.byHand.push(`${rel}: find a charge of a ${k} only while its row is still theirs (payments.paidId among the ids of PAYABLE[paidTable] where mine(account, PAYABLE[paidTable].payer.link)), on the list and on /:id/pay; on /pay and /subscribe set payments.${key} of the row's open charge to the account's, as app/api/${k}-payments.ts of a new app does`)
      continue
    }
    writeFileSync(path, done)
    out.changed.push(`${rel}: a ${words(k)} reaches a charge only while its row is theirs; a row moved to them brings its open charges`)
    accountRoutes010Up(root, rel, k, key, out)
  }
}

/**
 * 0.10: a charge the earlier payer is paying stays theirs until its checkout is closed; a payer keeps seeing the charges
 * they paid of a row that went to someone else, and a row paid by anyone is not listed as not billed.
 */
function accountRoutes010Up(root, rel, k, key, out) {
  const path = join(root, rel)
  const text = readFileSync(path, 'utf8')
  const fresh = accountRoutes(k, key)
  if (text.includes(toThemNow(fresh))) return
  const listOld = `  // Their charges, what is due, and rows they may pay that have no charge yet (not the months of a subscription).\n  .get('/', async (c) => {\n    const account = c.get('account')\n    const rows = await db.select(fields).from(payments).where(and(mine(account, payments.${key}), ofTheirRows(account))).orderBy(desc(payments.id)).limit(200)\n`
  const listAt = fresh.indexOf("  // Their charges (and those they paid")
  const billed = `ne(payments.status, 'refunded'), mine(account, payments.${key})))`
  const done = spliceAll(text, [
    ["import { Hono } from 'hono'\nimport { z } from 'zod'\n", "import { Hono } from 'hono'\nimport { HTTPException } from 'hono/http-exception'\nimport { z } from 'zod'\n"],
    ["import { chargeFor, payableOf, payableRow, returnUrl, startPayment } from './_billing'\n", "import { chargeFor, payableOf, payableRow, releasePending, returnUrl, startPayment } from './_billing'\n"],
    [toThem092(key), toThemNow(fresh)],
    [listOld, fresh.slice(listAt, fresh.indexOf('.limit(200)\n', listAt) + 12)],
    [billed, `ne(payments.status, 'refunded'), or(mine(account, payments.${key}), eq(payments.status, 'paid'))))`],
  ])
  if (!done) {
    out.byHand.push(`${rel}: in toThem move a charge to the new ${words(key.replace(/Id$/, ''))} only while due or failed, and one being paid (pending) only after releasePending(payment) from ./_billing closed its checkout (else 409); list the charges a ${words(k)} paid (paid, refunded) even after the row went to someone else; count a row as billed when any charge of it is paid; as app/api/${k}-payments.ts of a new app does`)
    return
  }
  writeFileSync(path, done)
  addTexts(root, { known: { 'a payment of this is under way; try again in a few minutes': RU['a payment of this is under way; try again in a few minutes'] } })
  out.changed.push(`${rel}: a charge being paid stays with whoever started it until its checkout is closed; a ${words(k)} keeps seeing what they paid`)
}

/** The PATCH line that takes a row's charges not started yet to its new payer (--for <kind>), and the line 0.9.2 wrote. */
function payerMove(T, p) {
  const line = `if (data.${p.link} !== undefined) await db.update(payments).set({ ${p.payerKey}: row.${p.link}, linkHash: null }).where(and(eq(payments.paidTable, '${T}'), eq(payments.paidId, row.id), ${WAITING_SQL}))`
  const what = words(p.link.replace(/Id$/, ''))
  const comment = `    // Linked to another ${what}: its charges not started yet are now theirs to pay; one being paid stays with whoever started it (crmrails add payments --for ${p.for}).\n`
  const old = line.replace(WAITING_SQL, OPEN_SQL)
  return { line, comment, old, was: `    // Linked to another ${what}: its open charges are now theirs to pay (crmrails add payments --for ${p.for}).\n    ${old}\n` }
}

/**
 * The charges of a row go with it: to a new owner (bulk, --assign, a PATCH that moves it to another parent) and to a new
 * payer (a PATCH that links it to another account's record); staff reach a charge only while they see its row, admins
 * also those whose row is gone; accounts only while the row is theirs. For apps whose payments came before (crmrails
 * 0.9.0 and 0.9.1), where the files are as crmrails wrote them; else a line of what to do by hand. Returns { changed, byHand }.
 */
export function ensureChargesFollowRows(root) {
  const out = { changed: [], byHand: [] }
  if (!existsSync(join(root, 'app', 'api', 'payments.ts')) || !existsSync(join(root, 'app', 'api', '_billing.ts'))) return out
  staffRoutesUp(root, out)
  billingUp(root, out)
  checkoutsUp(root, out)
  const config = loadConfig(root)
  accountRoutesUp(root, config, out)
  // Only the charges of row moves already in a file: a move taken out by hand (OWNER_STAYS) is not written back.
  for (const { file, tables } of addFollowerMoves(root)) out.changed.push(`${file}: an owner change now also moves the ${tables.map((t) => t.replace(/^payments of /, 'charges of ')).join(', ')}`)
  for (const T of Object.keys(config.payments ?? {})) {
    const e = config.entities?.[T]
    const p = config.payments[T]
    const api = `app/api/${T}.ts`
    if (!e || e.shared || !existsSync(join(root, api))) continue
    let routes = readFileSync(join(root, api), 'utf8')
    const payer = p.payerKey && p.link ? payerMove(T, p) : null
    // 0.9.2 moved a charge being paid (pending) too, so its payment was recorded under the new payer.
    const upgradedPayer = payer && routes.includes(payer.was)
    if (upgradedPayer) {
      routes = routes.replace(payer.was, () => `${payer.comment}    ${payer.line}\n`)
      writeFileSync(join(root, api), routes)
    }
    const r = handlerRange(routes, 'patch', '/:id')
    const patch = r ? routes.slice(r[0], r[1]) : ''
    const lines = []
    // A row moved to another parent takes that parent's owner: its charges go along.
    const key = e.ownerFrom
    if (key && key !== 'creator') {
      const line = `if ('ownerId' in owner) await db.update(payments).set({ ownerId: row.ownerId }).where(and(eq(payments.paidTable, '${T}'), eq(payments.paidId, row.id)))`
      if (!routes.includes(line)) lines.push({ needs: `    const owner = data.${key} === undefined ? {} : { ownerId: await `, line: `    // Its charges (crmrails add payments) go with it to the new owner.\n    ${line}`, what: `a row moved to another ${key.replace(/Id$/, '')} takes its charges along`, hand: `when PATCH moves a row to another ${key.replace(/Id$/, '')} (a new owner), move its charges too: db.update(payments).set({ ownerId: row.ownerId }) where paidTable '${T}' and paidId row.id` })
    }
    // A row linked to another account's record (--for <kind>): its charges not started yet are now that account's to pay.
    if (payer) {
      if (upgradedPayer) out.changed.push(`${api}: a row linked to another ${words(p.link.replace(/Id$/, ''))} leaves a charge being paid with whoever started it`)
      else if (routes.includes(payer.old)) out.byHand.push(`${api}: when PATCH changes ${p.link}, move only the row's charges with status due or failed (not pending: the earlier ${words(p.for)} is paying it), as app/api/${T}.ts of a new app does`)
      else if (!routes.includes(payer.line)) lines.push({ needs: "    const data = c.req.valid('json')\n", line: `${payer.comment}    ${payer.line}`, what: `a row linked to another ${words(p.link.replace(/Id$/, ''))} takes its charges not started yet to that ${words(p.for)}`, hand: `when PATCH changes ${p.link}, set payments.${p.payerKey} = row.${p.link} (and linkHash null) on the row's charges not started yet (paidTable '${T}', paidId row.id, status due or failed)` })
    }
    if (!lines.length) continue
    // Right after the PATCH handler's own "if (!row) notFound(" line, and nowhere else; only where it has what the line reads.
    const at = patch.indexOf('\n    if (!row) notFound(')
    let end = at < 0 ? -1 : patch.indexOf('\n', at + 1)
    // After the owner move when it is there already: the lines keep the order a new app has.
    const ownerMove = key ? `\n    // Its charges (crmrails add payments) go with it to the new owner.\n    if ('ownerId' in owner) await db.update(payments).set({ ownerId: row.ownerId })` : null
    if (end >= 0 && ownerMove && patch.startsWith(ownerMove, end)) end = patch.indexOf('\n', patch.indexOf('\n', end + 1) + 1)
    const fit = end < 0 ? [] : lines.filter((l) => patch.indexOf(l.needs) >= 0 && patch.indexOf(l.needs) < at)
    for (const l of lines) if (!fit.includes(l)) out.byHand.push(`${api}: ${l.hand}`)
    if (!fit.length) continue
    routes = routes.slice(0, r[0] + end) + fit.map((l) => `\n${l.line}`).join('') + routes.slice(r[0] + end)
    routes = ensureImport(ensureImport(routes, ['and', 'eq', ...(fit.some((l) => l.line.includes('inArray(')) ? ['inArray'] : [])], 'drizzle-orm'), ['payments'], '../db/schema')
    writeFileSync(join(root, api), routes)
    for (const l of fit) out.changed.push(`${api}: ${l.what}`)
  }
  return out
}

// ---------------------------------------------------------------------------- the command

export async function addPayments(argv, { root = findRoot() } = {}) {
  const o = parseArgs(argv)
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add payments does not support apps with organizations (--tenants) yet: the ledger would need orgId and a check of its own')
  const e = entity(config, o.table, '')
  if (e.ledger) throw new Error(`${o.table} is a ledger (rows are moves, only added); pay for the row they belong to instead`)
  if (config.payments?.[o.table]) throw new Error(`${o.table} can be paid for already; change PAYABLE.${o.table} in app/api/_payable.ts by hand`)
  const monies = e.fields.filter((f) => f.type === 'money')
  const amount = o.amount ? fieldOf(e, o.amount) : monies.length === 1 ? monies[0] : null
  if (!amount || amount.type !== 'money') {
    throw new Error(o.amount ? `--amount ${o.amount}: ${o.table} has no money field of that name${monies.length ? ` (${monies.map((f) => f.name).join(', ')})` : ''}` : `name the money field to charge: --amount <field>${monies.length ? ` (${monies.map((f) => f.name).join(', ')})` : `; ${o.table} has none (add one, e.g. amount:money:required)`}`)
  }
  if (!amount.required) throw new Error(`--amount ${amount.name}: it is optional, so a row may have no amount to charge; make it required (${amount.name}:money:required)`)
  const ownerKey = e.shared ? 'createdBy' : 'ownerId'
  const title = o.title ?? titleOf(root, o.table, e.singular)

  preflight(root, config, o, e)
  const snap = takeSnapshot(root, `before add payments ${o.table}`)
  const out = []
  const first = ensureBase(root, out)
  const written = []
  const payer = o.for === 'owner' ? null : addPayer(root, config, o.for, o.table, written)
  const pkg = o.kind === 'package' ? await addPackage(root, config, o, e, out) : null
  if (pkg) pkg.holderKey = e.fields.find((f) => f.ref === pkg.holder && f.required).key
  const job = o.kind === 'subscription' ? await addMonthly(root, o.table, out) : null

  const payable = join(root, 'app', 'api', '_payable.ts')
  let text = readFileSync(payable, 'utf8')
  text = ensureImport(text, [o.table], '../db/schema')
  text = ensureImport(text, ['t'], '../i18n')
  const lines = entryText(o, e, amount, ownerKey, title, payer, pkg)
  text = text.replace(/^(\s*)\/\/ crmrails:payable$/m, (m, pad) => lines.map((l) => pad + l).join('\n') + '\n' + m)
  writeFileSync(payable, text)
  const tab = addTab(root, o.table, e, o.kind === 'subscription')
  const test = `app/test/payments-${o.table}.test.ts`
  writeFileSync(join(root, test), testText(o, e, amount, pkg))
  written.push(test)

  addTexts(root, { known: RU })
  const fresh = loadConfig(root)
  fresh.payments = {
    ...(fresh.payments ?? {}),
    [o.table]: { amount: amount.key, kind: o.kind, for: o.for, ...(payer ? { payerKey: payer.key, link: payer.link } : {}), ...(pkg ? { holder: pkg.holder, count: pkg.count, ledger: pkg.ledger, total: `${pkg.holder}.${pkg.total}`, ...(pkg.uses ? { uses: pkg.uses } : {}) } : {}), ...(job ? { job } : {}) },
  }
  saveConfig(root, fresh)
  // Charges go with their rows to a new owner (bulk hand-over, --assign, a move to another parent).
  const follow = ensureChargesFollowRows(root)
  for (const h of follow.byHand) out.push(`  by hand: ${h}`)

  const head = [`added payments for ${o.table}: ${o.kind === 'subscription' ? 'a monthly charge per row' : o.kind === 'package' ? `a pass whose ${words(pkg.count)} go to its ${words(pkg.holder.replace(/s$/, ''))}` : 'one charge per row'} of its ${amount.name}, paid ${payer ? `by ${o.for} accounts from /#/${o.for}/payments, ` : ''}by staff and by pay link`]
  head.push(`  status changes only from a verified webhook (POST /api/pay/webhook/<provider>) or "Mark paid"; never from the page the payer comes back to`)
  head.push(`  api    /api/payments (staff: list, charge, pay, link, mark-paid, mark-refunded${o.kind === 'subscription' ? ', subscribe' : ''}) · /api/pay (pay links, webhooks)${payer ? ` · /api/${o.for}-payments` : ''}`)
  head.push(`  pages  /#/payments, a Payments tab on /#/${o.table}/:id, /#/pay/<token>${payer ? `, /#/${o.for}/payments` : ''}`)
  if (written.length) head.push(`  files  ${written.join(' ')}`)
  head.push(`  rules  PAYABLE.${o.table} in app/api/_payable.ts (amount, who pays, onPaid); providers in app/api/_payments.ts (PAYMENTS_PROVIDER=manual|stripe)`)
  if (tab) head.push(`  ${tab}`)
  const done = [...head, ...out, `snapshot: ${snap}`]
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) done.push(`migration: ${generateMigration(root).message}`)
  else done.push('next: bunx crmrails db')
  done.push(first ? 'next: bunx crmrails check; read bunx crmrails help payments before writing an adapter' : 'next: bunx crmrails check')
  console.log(done.join('\n'))
  return 0
}
