// crmrails add invoices --customer <table> [--accounts <kind>] [--prefix INV]
//                       [--from <table> [--qty <int field>] [--per <n>] [--price <money field>] [--date <date field>]]
//                       [--monthly <table> [--price <money field>] [--when <field>=<value>]]
// Invoices, quotes and credit notes with lines and taxes. The first call copies template/invoices with the names of the
// app (the customer table, the account kind): the tables (app/db/invoices.ts), the rules (app/api/_invoices.ts: numbers per
// kind and year, the sums in app/api/_invoice-math.ts, statuses, sending by notify() with a pay link, credit notes, quotes to
// invoices, a PDF in app/api/_pdf.ts), staff routes and pages, tax rates as data, a tab on the customer's page; payments
// through the ledger of crmrails add payments (PAYABLE.invoices, paid in parts). --accounts: accounts of that kind see and
// pay their own invoices. Later calls add sources: --from <table> (invoice a customer's records: hours × rate) and
// --monthly <table> (a job that invoices each customer's fees on the 1st, once per month). Recorded in crmrails.json
// ("invoices") for the route probe.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { findRoot, loadConfig, saveConfig, listFiles } from '../lib/project.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { addHomeCard } from '../lib/home.mjs'
import { addTableRight, addGlobalUnique, RIGHTS_FILE } from '../lib/rights.mjs'
import { addTexts, todoLine } from '../lib/i18n.mjs'
import { FRAMEWORK_ROOT } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { findTable, lit, singularOf } from './entity.mjs'
import { ensureImport } from './total.mjs'
import { addJob } from './jobs.mjs'
import { ensureBase as ensurePayments, RU as PAYMENTS_RU } from './payments.mjs'
import { addFollowerMoves } from './crm.mjs'

const USAGE = `usage: crmrails add invoices --customer <table> [--accounts <kind>] [--prefix INV]
       crmrails add invoices --from <table> [--qty <int field>] [--per 60] [--price <money field>] [--date <date field>]
       crmrails add invoices --monthly <table> [--price <money field>] [--when <field>=<value>]
  --customer clients  who invoices and quotes are for (an entity with an owner): a document belongs to its customer's owner
  --accounts client   accounts of this kind (crmrails add accounts, --record <customer table>) see and pay their own invoices
  --prefix INV        before the number of an invoice: INV-2026-0001 (quotes Q-, credit notes CN-; change PREFIX later)
  --from visits       invoices made from a customer's records not invoiced yet: one line each, --qty (an int field; 1 when
                      left out; --per 60 when it counts minutes) × --price (a money field of the record or of the customer)
  --monthly memberships  a job on the 1st invoices each customer's rows of the table (dues, tuition, rent) once per month
                      and e-mails the invoice; --when status=active picks the rows
  example: crmrails add invoices --customer clients --accounts client`

const TEMPLATE = join(FRAMEWORK_ROOT, 'template', 'invoices')
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const words = (s) => snake(s).replace(/_/g, ' ')

/** Texts of the invoice pages, PDF, e-mails and server messages in Russian (es, de, pt, fr: src/locales). */
export const INVOICES_RU = {
  Invoices: 'Счета',
  Invoice: 'Счёт',
  Quote: 'Коммерческое предложение',
  'Credit note': 'Кредит-нота',
  'Tax rates': 'Ставки налога',
  'New document': 'Новый документ',
  'New invoice': 'Новый счёт',
  'New quote': 'Новое предложение',
  'Invoice from {what}': 'Счёт из: {what}',
  'No documents yet': 'Документов пока нет',
  Number: 'Номер',
  Kind: 'Вид',
  Date: 'Дата',
  Due: 'Срок',
  'Valid until': 'Действует до',
  'Bill to': 'Плательщик',
  Total: 'Итого',
  Owed: 'К оплате',
  Overdue: 'Просрочено',
  'Owed on {n} open invoices: {amount}; overdue: {late}': 'К оплате по открытым счетам ({n}): {amount}; просрочено: {late}',
  Create: 'Создать',
  draft: 'черновик',
  sent: 'отправлено',
  'partly paid': 'оплачен частично',
  paid: 'оплачен',
  void: 'аннулирован',
  accepted: 'принято',
  declined: 'отклонено',
  Print: 'Печать',
  'Download PDF': 'Скачать PDF',
  Send: 'Отправить',
  'Send again': 'Отправить снова',
  'Sent to {n} people': 'Отправлено адресатам: {n}',
  Accepted: 'Принято',
  Declined: 'Отклонено',
  'Make an invoice': 'Выставить счёт',
  'Credit the whole invoice?': 'Сторнировать весь счёт?',
  'A credit note is issued for every line; it lowers what is owed.': 'По каждой строке выпускается кредит-нота; сумма к оплате уменьшается.',
  'Void this document?': 'Аннулировать документ?',
  'It keeps its number and stays in the list as void.': 'Номер сохраняется, документ остаётся в списке как аннулированный.',
  Void: 'Аннулировать',
  Details: 'Подробности',
  'Credit note for': 'Кредит-нота к счёту',
  'From the quote': 'По предложению',
  Note: 'Заметка',
  Lines: 'Строки',
  'No lines yet': 'Строк пока нет',
  Description: 'Описание',
  Qty: 'Кол-во',
  'Unit price': 'Цена',
  Discount: 'Скидка',
  'Discount, %': 'Скидка, %',
  Tax: 'Налог',
  'No tax': 'Без налога',
  included: 'включён',
  Amount: 'Сумма',
  Discounts: 'Скидки',
  Subtotal: 'Без налога',
  Paid: 'Оплачено',
  Credited: 'Сторнировано',
  'Amount due': 'Осталось оплатить',
  'Add a line': 'Добавить строку',
  Payments: 'Платежи',
  'Paid outside the app (bank transfer, cash)': 'Оплачено вне приложения (перевод, наличные)',
  'Record payment': 'Записать оплату',
  'Pay link': 'Ссылка на оплату',
  'Send this link; whoever opens it can pay: {link}': 'Отправьте ссылку; оплатить может любой, кто её откроет: {link}',
  'Pay {amount}': 'Оплатить {amount}',
  'No tax rates yet': 'Ставок налога пока нет',
  'Tax rate': 'Ставка налога',
  'Rate, %': 'Ставка, %',
  'Included in prices': 'Включён в цены',
  default: 'по умолчанию',
  off: 'выключен',
  'Make default': 'Сделать основной',
  'Switch off': 'Выключить',
  'Switch on': 'Включить',
  'New tax rate': 'Новая ставка налога',
  VAT: 'НДС',
  'Default for new lines': 'Основная для новых строк',
  'Pay online: {link}': 'Оплатить онлайн: {link}',
  'Your company name': 'Название вашей компании',
  'Address · tax number · bank details': 'Адрес · ИНН · банковские реквизиты',
  'this document cannot move to that status': 'Этот документ нельзя перевести в такой статус',
  'only a draft can be changed; void it and make a new one': 'Изменить можно только черновик; аннулируйте его и создайте новый',
  'no such tax rate': 'Такой ставки налога нет',
  'line not found': 'Строка не найдена',
  'a document with payments or credit notes cannot be voided; credit it instead': 'Документ с оплатами или кредит-нотами нельзя аннулировать; выпустите кредит-ноту',
  'only a quote can become an invoice': 'Счёт можно выставить только по предложению',
  'send the quote first': 'Сначала отправьте предложение',
  'this quote has an invoice already': 'По этому предложению счёт уже выставлен',
  'another document has this number already': 'Этот номер уже занят другим документом',
  'a credit note is for a sent invoice': 'Кредит-нота выпускается к отправленному счёту',
  'credit at most the quantity of the line': 'Сторнировать можно не больше количества в строке',
  'add a line first': 'Сначала добавьте строку',
  'credit notes would come to more than the invoice': 'Кредит-ноты превысили бы сумму счёта',
  'only a sent invoice can be paid': 'Оплатить можно только отправленный счёт',
  'that is more than is owed': 'Это больше, чем осталось оплатить',
  'a payment of this invoice is in progress; void it once it is paid or has failed': 'Оплата этого счёта ещё идёт; аннулируйте его, когда она пройдёт или не удастся',
  'this is paid already': 'Это уже оплачено',
  'no such source': 'Такого источника нет',
  'nothing to invoice': 'Выставлять нечего',
  'nothing is owed on this': 'По этому документу ничего не причитается',
  'nothing to change: send at least one field': 'Нечего сохранять: не передано ни одного поля',
  'your role may not add this': 'Ваша роль не может добавлять это',
  'your role has no access to this': 'У вашей роли нет доступа к этому',
  'only the person who added it or an admin can change this': 'Изменить это может только тот, кто добавил, или администратор',
  invoice: 'счёт',
  'tax rate': 'ставка налога',
  'Price changed on {what}: {line}, {from} → {to}': 'Цена изменена в {what}: {line}, {from} → {to}',
  'Price changed on {what}: {line}': 'Цена изменена в {what}: {line}',
}

/** The prefixes of quotes and credit notes (PREFIX in template/invoices app/api/_invoices.ts). */
const OTHER_PREFIXES = ['Q', 'CN']

function parseArgs(argv) {
  const o = { customer: null, accounts: null, prefix: null, from: null, qty: null, per: null, price: null, date: null, monthly: null, when: null }
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([a-z]+)(?:=(.*))?$/)
    if (!m) throw new Error(`unexpected "${argv[i]}"\n${USAGE}`)
    if (!(m[1] in o)) throw new Error(`unknown option ${argv[i]}\n${USAGE}`)
    const v = m[2] ?? argv[++i]
    if (v === undefined || v === '' || v.startsWith('--')) throw new Error(`--${m[1]} needs a value\n${USAGE}`)
    o[m[1]] = v
  }
  if (!o.customer && !o.from && !o.monthly && !o.accounts) throw new Error(USAGE)
  if (o.from && o.monthly) throw new Error('--from and --monthly: one source per call')
  if ((o.qty || o.per || o.date) && !o.from) throw new Error('--qty, --per and --date go with --from <table>')
  if (o.when && !o.monthly) throw new Error('--when goes with --monthly <table>')
  if (o.price && !o.from && !o.monthly) throw new Error('--price goes with --from or --monthly')
  if (o.prefix !== null && !/^[A-Z][A-Z0-9]{0,7}$/.test(o.prefix)) throw new Error(`--prefix ${o.prefix}: 1 to 8 capital letters and digits, e.g. INV`)
  // Quotes are numbered Q-<year>-…, credit notes CN-<year>-…: an invoice prefix like theirs would give two documents one number.
  if (o.prefix !== null && OTHER_PREFIXES.includes(o.prefix.toUpperCase())) throw new Error(`--prefix ${o.prefix}: quotes are numbered ${OTHER_PREFIXES[0]}-<year>-… and credit notes ${OTHER_PREFIXES[1]}-<year>-…; pick another prefix for invoices, e.g. INV`)
  if (o.per !== null && !(/^\d+$/.test(o.per) && Number(o.per) >= 1 && Number(o.per) <= 10000)) throw new Error(`--per ${o.per}: a whole number, e.g. 60 when the field counts minutes`)
  if (o.when !== null && !/^[A-Za-z]\w*=[^=]+$/.test(o.when)) throw new Error(`--when ${o.when}: <field>=<value>, e.g. status=active`)
  return o
}

/** An entity made by add entity, with its links: { key, ref, required } of each ref field and of --parent. */
function entityOf(config, table, flag) {
  const e = config.entities?.[table]
  if (!e) throw new Error(`${flag} ${table}: no entity ${table} made by crmrails add entity; entities: ${Object.keys(config.entities ?? {}).join(', ') || 'none yet'}`)
  const links = e.fields.filter((f) => f.type === 'ref').map((f) => ({ key: f.key, ref: f.ref, required: !!f.required }))
  if (e.parent) links.push({ key: `${config.entities?.[e.parent]?.singular ?? singularOf(e.parent)}Id`, ref: e.parent, required: true })
  return { ...e, table, links }
}
const fieldOf = (e, name) => e.fields.find((f) => f.name === name || f.key === name)

/** The title a page of the app shows for a path ('/clients/:id' → 'Client'), else the words of the fallback. */
function pageTitle(root, path, fallback) {
  const pages = readFileSync(join(root, 'app', 'ui', 'pages.ts'), 'utf8')
  const esc = path.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  return pages.match(new RegExp(`path: '${esc}', title: t\\('((?:\\\\.|[^'])*)'\\)`))?.[1]?.replace(/\\(.)/g, '$1') ?? pascal(words(fallback))
}

/** The link of `e` to the customer table, or an error naming what to add. */
function customerLink(e, customer, flag) {
  const links = e.links.filter((l) => l.ref === customer)
  if (!links.length) throw new Error(`${flag} ${e.table}: it has no link to ${customer}; add one (${singularOf(customer)}:ref:${customer}:required) so each row names whom to invoice`)
  return links.find((l) => l.required) ?? links[0]
}

/** A money field: the one named, or the only one of the entity. */
function moneyOf(e, name, flag) {
  const monies = e.fields.filter((f) => f.type === 'money')
  if (name) return fieldOf(e, name)?.type === 'money' ? fieldOf(e, name) : null
  if (monies.length === 1) return monies[0]
  throw new Error(`${flag} ${e.table}: name the price with --price <money field>${monies.length ? ` (${monies.map((f) => f.name).join(', ')})` : ''}`)
}

/** template/invoices into the app with its names; returns the files written. */
function copyTemplate(root, N, only) {
  const written = []
  for (const rel of listFiles(TEMPLATE)) {
    if (!only(rel)) continue
    const target = rel.replace(/__KIND__/g, N.k ?? '').replace(/__Kind__/g, N.K ?? '')
    const text = readFileSync(join(TEMPLATE, rel), 'utf8')
    mkdirSync(dirname(join(root, target)), { recursive: true })
    writeFileSync(join(root, target), fill(text, N))
    written.push(target)
  }
  return written
}

function fill(text, N) {
  return text
    .replace(/__CUSTOMERS__/g, N.C)
    .replace(/__CUSTOMER_FILE__/g, N.cFile)
    .replace(/__CUSTOMER_TITLE__/g, N.cTitle.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))
    .replace(/__CUSTOMER_WORD__/g, N.cWord)
    .replace(/__CUSTOMER__/g, N.cWord)
    .replace(/__NAME__/g, N.cName)
    .replace(/__PREFIX__/g, N.prefix)
    .replace(/__RECORD_KEY__/g, N.recordKey ?? '')
    .replace(/__KIND__/g, N.k ?? '')
    .replace(/__Kind__/g, N.K ?? '')
}

/** One line in the record of an account kind in app/rights.ts: kind: { record: '…', rights: { …, <table>: {…} } }. */
function addAccountTableRight(root, kind, table, right) {
  const path = join(root, RIGHTS_FILE)
  if (!existsSync(path)) return false
  const text = readFileSync(path, 'utf8')
  const m = new RegExp(`(\\n\\s*${kind}\\s*:\\s*\\{ record: '[^']*', rights: \\{)([^\\n]*)( \\} \\},)`).exec(text)
  if (!m || new RegExp(`\\b${table}\\s*:`).test(m[2])) return false
  writeFileSync(path, text.slice(0, m.index) + m[1] + m[2] + `, ${table}: ${right}` + m[3] + text.slice(m.index + m[0].length))
  return true
}

/**
 * Apps whose payments came before invoices: their ledger has no 'balance' kind (an invoice paid in parts). Add it to
 * _payable.ts and _billing.ts where they are as crmrails wrote them; else say what to add.
 */
function ensureBalance(root, out) {
  const payable = join(root, 'app', 'api', '_payable.ts')
  const billing = join(root, 'app', 'api', '_billing.ts')
  let p = readFileSync(payable, 'utf8')
  let b = readFileSync(billing, 'utf8')
  if (b.includes('balanceCharge')) return
  const fresh = readFileSync(join(FRAMEWORK_ROOT, 'template', 'payments', 'app', 'api', '_billing.ts'), 'utf8')
  const fn = fresh.slice(fresh.indexOf('/**\n * A row paid in parts'), fresh.indexOf('/** A due charge for every active row'))
  const call = "  if (p.kind === 'balance') return balanceCharge(table, row)\n"
  const head = "export async function chargeFor(table: string, row: PayableRow): Promise<Payment> {\n  const p = payableOf(table)\n"
  const kindOld = "  kind: 'one-time' | 'package' | 'subscription'\n"
  // Where the ledger asks the balance rules: starting a payment, staff "Mark paid", a provider's paid webhook.
  const hooks = [[head, head + call], ['/** A due charge for every active row', fn + '/** A due charge for every active row'], ...balanceHooks()]
  if (hooks.some(([from]) => !b.includes(from)) || !p.includes(kindOld)) {
    throw new Error("app/api/_billing.ts or _payable.ts was changed by hand: add the kind 'balance' (an invoice paid in parts) as template/payments of crmrails does (balanceCharge, followOwed and their calls in _billing.ts), then run this again")
  }
  for (const [from, to] of hooks) b = b.replace(from, to)
  b = ensureImport(b, ['isNull', 'or'], 'drizzle-orm')
  p = p.replace(kindOld, "  kind: 'one-time' | 'package' | 'subscription' | 'balance'\n")
  writeFileSync(billing, b)
  writeFileSync(payable, p)
  out.push('  pay    app/api/_billing.ts and _payable.ts: the kind balance (paid in parts) added to the ledger')
}

/**
 * 0.9.1 for apps whose invoices came before it, in app/api/_invoices.ts where those lines are as crmrails wrote them: a
 * quote made into an invoice by two requests at once gives one invoice (the other answers 409), and a document number
 * that is taken answers 409 instead of an error. Returns { changed, byHand }.
 */
export function ensureInvoiceFixes(root) {
  const out = { changed: [], byHand: [] }
  const rel = 'app/api/_invoices.ts'
  const path = join(root, rel)
  if (!existsSync(path)) return out
  let text = readFileSync(path, 'utf8')
  const fixes = [
    {
      old: '    if (!made) return null\n    let position = 0\n',
      now: "    // Only a monthly run's document of a period that has one already is skipped (null); any other clash is a 409.\n    if (!made && d.period) return null\n    if (!made) throw new HTTPException(409, { message: 'another document has this number already' })\n    let position = 0\n",
      done: "if (!made) throw new HTTPException(409, { message: 'another document has this number already' })",
      what: 'a document number that is taken answers 409',
      hand: "in createDocument, return null only when the insert made nothing and d.period is set (a monthly run); otherwise throw new HTTPException(409, { message: 'another document has this number already' })",
    },
    {
      old: "  return createDocument({ kind: 'invoice', customerId: quote.customerId, ownerId: quote.ownerId, quoteId: quote.id, note: quote.note }, lines.map((l) => copyOf(l)))\n",
      now: "  // Asked again inside the write: of two requests at once, the second finds the first one's invoice and keeps nothing.\n  return createDocument({ kind: 'invoice', customerId: quote.customerId, ownerId: quote.ownerId, quoteId: quote.id, note: quote.note }, lines.map((l) => copyOf(l)), async (tx, doc) => {\n    const [other] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.quoteId, quote.id), ne(invoices.status, 'void'), ne(invoices.id, doc.id)))\n    if (other) throw new HTTPException(409, { message: 'this quote has an invoice already' })\n  })\n",
      done: "ne(invoices.status, 'void'), ne(invoices.id, doc.id)))",
      what: 'a quote made into an invoice by two requests at once gives one invoice',
      hand: "in invoiceFromQuote, pass createDocument a check (tx, doc) that looks for another invoice of the quote (quoteId, not void, id not doc.id) inside the transaction and throws 409 'this quote has an invoice already'",
    },
  ]
  for (const f of fixes) {
    if (text.includes(f.done)) continue
    if (text.includes(f.old)) {
      text = text.replace(f.old, () => f.now)
      out.changed.push(`${rel}: ${f.what}`)
    } else out.byHand.push(`${rel}: ${f.hand}`)
  }
  if (!out.changed.length) return out
  writeFileSync(path, ensureImport(ensureImport(text, ['and', 'eq', 'ne'], 'drizzle-orm'), ['HTTPException'], 'hono/http-exception'))
  addTexts(root, { known: { 'another document has this number already': INVOICES_RU['another document has this number already'] } })
  return out
}

/** The lines of _billing.ts that call the balance rules, as [before, after] (after: as template/payments has them). */
function balanceHooks() {
  return [
    ["  const provider = activeProvider()\n", "  if (payableOf(payment.paidTable).kind === 'balance') payment = await currentCharge(payment)\n  const provider = activeProvider()\n"],
    [
      "  return db.transaction((tx) => setPaid(tx, payment, { provider: 'manual', markedBy: userId }))\n",
      "  const amount = payableOf(payment.paidTable).kind === 'balance' && payment.status !== 'paid' && payment.status !== 'refunded' ? await markedAmount(payment) : {}\n  return db.transaction((tx) => setPaid(tx, payment, { provider: 'manual', markedBy: userId, ...amount }))\n",
    ],
    [
      "      } else outcome = (await setPaid(tx, payment, { provider, providerId: r.paymentId })) ? 'paid' : 'not open'\n",
      "      } else {\n        const note = payableOf(payment.paidTable).kind === 'balance' ? await overpaid(payment, provider) : {}\n        const done = await setPaid(tx, payment, { provider, providerId: r.paymentId })\n        if (done && 'problem' in note) await tx.update(payments).set(note).where(eq(payments.id, done.id))\n        outcome = done ? ('problem' in note ? 'paid, more than owed' : 'paid') : 'not open'\n      }\n",
    ],
  ]
}

/** PAYABLE.invoices: what an invoice still owes, paid in parts; a payment or refund settles it. */
function payableEntry(root) {
  const path = join(root, 'app', 'api', '_payable.ts')
  let text = readFileSync(path, 'utf8')
  if (/\n\s*invoices: \{/.test(text)) return
  text = ensureImport(text, ['invoices'], '../db/schema')
  text = ensureImport(text, ['t'], '../i18n')
  text = ensureImport(text, ['and', 'eq', 'inArray', 'sql'], 'drizzle-orm')
  text = ensureImport(text, ['settle'], './_invoices')
  const lines = [
    `// An invoice (crmrails add invoices): paid in parts, each charge for what is still owed; a payment settles it.`,
    `invoices: {`,
    `  kind: 'balance',`,
    `  title: t('Invoice'),`,
    `  id: invoices.id,`,
    `  owner: invoices.ownerId,`,
    `  rows: (where) =>`,
    `    db`,
    `      .select({ id: invoices.id, ownerId: invoices.ownerId, amountCents: sql<number>\`\${invoices.totalCents} - \${invoices.paidCents} - \${invoices.creditedCents}\`.mapWith(Number) })`,
    `      .from(invoices)`,
    `      .where(and(eq(invoices.kind, 'invoice'), inArray(invoices.status, ['sent', 'partly_paid']), where)),`,
    `  onPaid: (tx, payment) => settle(tx, payment.paidId),`,
    `  onRefunded: (tx, payment) => settle(tx, payment.paidId),`,
    `},`,
  ]
  // The SQL import of drizzle-orm in _payable.ts is `import type { SQL }`; values come from a second import.
  text = text.replace(/^(\s*)\/\/ crmrails:payable$/m, (m, pad) => lines.map((l) => pad + l).join('\n') + '\n' + m)
  writeFileSync(path, text)
}

/** The code of one --from source in SOURCES (app/api/_invoices.ts). */
function sourceEntry(config, root, N, o) {
  const e = entityOf(config, o.from, '--from')
  if (e.table === N.C) throw new Error(`--from ${o.from}: that is the customer table; name the table of their records (visits, hours, jobs)`)
  const link = customerLink(e, N.C, '--from')
  const qty = o.qty ? fieldOf(e, o.qty) : null
  if (o.qty && qty?.type !== 'int') throw new Error(`--qty ${o.qty}: ${o.from} has no int field of that name (${e.fields.filter((f) => f.type === 'int').map((f) => f.name).join(', ') || 'none'})`)
  const C = config.entities[N.C]
  let price = null
  let priceTable = o.from
  if (o.price) {
    price = fieldOf(e, o.price)
    if (!price) (price = fieldOf(C, o.price)), (priceTable = N.C)
    if (price?.type !== 'money') throw new Error(`--price ${o.price}: neither ${o.from} nor ${N.C} has a money field of that name`)
  } else {
    const own = e.fields.filter((f) => f.type === 'money')
    const theirs = C.fields.filter((f) => f.type === 'money')
    if (own.length === 1) price = own[0]
    else if (!own.length && theirs.length === 1) (price = theirs[0]), (priceTable = N.C)
  }
  if (price?.type !== 'money') throw new Error(`--from ${o.from}: name the price with --price <money field> of ${o.from} or of ${N.C} (hours × rate: --qty hours --price rate)`)
  const dates = e.fields.filter((f) => f.type === 'date' || f.type === 'datetime')
  const date = o.date ? fieldOf(e, o.date) : dates[0] ?? null
  if (o.date && !(date && (date.type === 'date' || date.type === 'datetime'))) throw new Error(`--date ${o.date}: ${o.from} has no date field of that name`)
  const label = e.label ? fieldOf(e, e.label) : null
  const per = Number(o.per ?? 1)
  const T = o.from
  const cols = [`id: ${T}.id`, ...(label ? [`label: ${T}.${label.key}`] : []), ...(date ? [`day: ${T}.${date.key}`] : []), ...(qty ? [`qty: ${T}.${qty.key}`] : []), `price: ${priceTable}.${price.key}`]
  const where = [`eq(${T}.${link.key}, customerId)`, ...(date ? [`lte(${T}.${date.key}, until)`] : []), ...(e.shared ? [] : [`visible(${T}.ownerId)`])]
  const title = pageTitle(root, `/${T}/:id`, e.singular ?? singularOf(T))
  const L = [
    `// ${T}: ${qty ? `${qty.name}${per > 1 ? ` / ${per}` : ''}` : '1'} × ${priceTable}.${price.name} (crmrails add invoices --from ${T})`,
    `${T}: async (customerId, ${date ? 'until' : '_until'}, visible) =>`,
    `  (`,
    `    await db`,
    `      .select({ ${cols.join(', ')} })`,
    `      .from(${T})`,
    ...(priceTable === N.C ? [`      .innerJoin(${N.C}, eq(${N.C}.id, ${T}.${link.key}))`] : []),
    `      .where(and(${where.join(', ')}))`,
    `      .orderBy(${date ? `asc(${T}.${date.key}), ` : ''}asc(${T}.id))`,
    `  ).map((r) => ({`,
    `    id: r.id,`,
    `    description: [${[`t(${lit(title)})`, ...(date ? [`r.day ? printDate(r.day) : ''`] : []), ...(label ? [`r.label ?? ''`] : [])].join(', ')}].filter(Boolean).join(' · '),`,
    `    qtyMilli: ${qty ? (per > 1 ? `Math.round(((r.qty ?? 0) * 1000) / ${per})` : `(r.qty ?? 0) * 1000`) : '1000'},`,
    `    unitCents: r.price ?? 0,`,
    `  })),`,
  ]
  return { lines: L, imports: [T, ...(priceTable === N.C ? [N.C] : [])], orm: ['and', 'asc', 'eq', ...(date ? ['lte'] : [])], title: pageTitle(root, `/${T}`, T), texts: [title], link: link.key }
}

/** The code of one --monthly source in MONTHLY (app/api/_invoices.ts). */
function monthlyEntry(config, root, N, o) {
  const e = entityOf(config, o.monthly, '--monthly')
  const link = customerLink(e, N.C, '--monthly')
  const price = moneyOf(e, o.price, '--monthly')
  if (!price) throw new Error(`--price ${o.price}: ${o.monthly} has no money field of that name`)
  let when = null
  if (o.when) {
    const [k, v] = o.when.split('=')
    const f = fieldOf(e, k)
    if (!f) throw new Error(`--when ${o.when}: ${o.monthly} has no field ${k}`)
    if ((f.type === 'enum' || f.type === 'status') && !f.values?.includes(v)) throw new Error(`--when ${o.when}: ${k} is one of ${f.values?.join(', ')}`)
    const value = f.type === 'bool' ? v === 'true' || v === 'yes' : f.type === 'int' || f.type === 'money' ? Number(v) : v
    when = { code: `eq(${o.monthly}.${f.key}, ${typeof value === 'string' ? lit(value) : value})`, plant: { [f.key]: value } }
  }
  const T = o.monthly
  const label = e.label ? fieldOf(e, e.label) : null
  const title = pageTitle(root, `/${T}/:id`, e.singular ?? singularOf(T))
  const L = [
    `// ${T}: one line per row, its ${price.name}, each month (crmrails add invoices --monthly ${T}; the job app/jobs/${T}Invoices.ts)`,
    `${T}: async () =>`,
    `  (`,
    `    await db`,
    `      .select({ customerId: ${T}.${link.key}, ${label ? `label: ${T}.${label.key}, ` : ''}price: ${T}.${price.key} })`,
    `      .from(${T})`,
    `      .where(and(isNotNull(${T}.${link.key})${when ? `, ${when.code}` : ''}))`,
    `      .orderBy(asc(${T}.id))`,
    `  ).map((r) => ({ customerId: r.customerId!, description: ${label ? `r.label ? String(r.label) : t(${lit(title)})` : `t(${lit(title)})`}, unitCents: r.price ?? 0 })),`,
  ]
  return { lines: L, imports: [T], orm: ['and', 'asc', 'eq', 'isNotNull'], texts: [title], link: link.key, plant: when?.plant ?? {} }
}

/** Lines at a marker of app/api/_invoices.ts, with the imports they need. */
function addToCore(root, marker, entry) {
  const rel = 'app/api/_invoices.ts'
  const path = join(root, rel)
  let text = readFileSync(path, 'utf8')
  const m = new RegExp(`^(\\s*)// crmrails:${marker}$`, 'm').exec(text)
  if (!m) throw new Error(`${rel}: the marker // crmrails:${marker} is gone; put it back, then run this again`)
  text = text.slice(0, m.index) + entry.lines.map((l) => m[1] + l).join('\n') + '\n' + text.slice(m.index)
  text = ensureImport(text, entry.imports, '../db/schema')
  text = ensureImport(text, entry.orm, 'drizzle-orm')
  writeFileSync(path, text)
}

async function addMonthlyJob(root, table, out) {
  const name = `${table}Invoices`
  if (existsSync(join(root, 'app', 'jobs', `${name}.ts`))) throw new Error(`app/jobs/${name}.ts exists already`)
  await addJob([name, '--every', '1mo', '--day', '1', '--at', '06:00'], { root, snapshot: false, migrate: false, quiet: true })
  const file = join(root, 'app', 'jobs', `${name}.ts`)
  let text = readFileSync(file, 'utf8')
  text = text.replace(/  async run\(\{ now, slot \}\) \{\n[\s\S]*?\n  \},\n/, `  async run({ slot }) {\n    // One invoice per customer with ${words(table)} for the month, sent by e-mail; a second run of the month makes none.\n    await monthlyRun(${lit(table)}, monthOf(slot), slot)\n  },\n`)
  text = text.replace(`import type { Job } from './_scheduler'`, `import type { Job } from './_scheduler'\nimport { monthlyRun, monthOf } from '../api/_invoices'`)
  writeFileSync(file, text)
  out.push(`  job    app/jobs/${name}.ts: on the 1st at 06:00 (APP_TZ) an invoice per customer of their ${words(table)}, e-mailed; once per month`)
  return name
}

export async function addInvoices(argv, { root = findRoot() } = {}) {
  const o = parseArgs(argv)
  const config = loadConfig(root)
  if (config.tenants) throw new Error('add invoices does not support apps with organizations (--tenants) yet: its tables have no orgId')
  const have = config.invoices
  if (have && o.customer && o.customer !== have.customer) throw new Error(`invoices are for ${have.customer} already; one customer table per app`)
  if (!have && !o.customer) throw new Error(`name who the invoices are for first: crmrails add invoices --customer <table>\n${USAGE}`)
  if (have && o.prefix) throw new Error(`the prefix is set; change PREFIX in app/api/_invoices.ts`)
  const C = have?.customer ?? o.customer
  const cust = entityOf(config, C, '--customer')
  if (cust.shared) throw new Error(`--customer ${C}: it is --shared (no owner); invoices belong to the owner of their customer, so the customer table needs one`)
  if (cust.ledger) throw new Error(`--customer ${C}: a ledger; name the table of the people or companies you invoice`)
  if (!cust.label || !fieldOf(cust, cust.label)) throw new Error(`--customer ${C}: it has no text field to name a customer; add one (name:text:required)`)
  const kind = o.accounts ?? null
  if (kind) {
    const a = config.accounts?.[kind]
    if (!a) throw new Error(`--accounts ${kind}: no accounts of that kind; make them first (crmrails add accounts ${kind} --record ${C} --sees <table>), kinds: ${Object.keys(config.accounts ?? {}).join(', ') || 'none'}`)
    if (a.record !== C) throw new Error(`--accounts ${kind}: ${kind} accounts belong to ${a.record}, not to ${C}; their invoices are those of their own record`)
    if (have?.accounts) throw new Error(`${have.accounts} accounts see their invoices already; one account kind per app`)
  }
  const fresh = !have
  if (fresh) {
    for (const t of ['invoices', 'invoiceLines', 'taxRates']) if (findTable(root, t)) throw new Error(`a table named ${t} already exists in app/db; add invoices to an app without it (crmrails add invoices makes its own)`)
    for (const f of ['app/api/invoices.ts', 'app/api/tax-rates.ts', 'app/api/_invoices.ts', 'app/ui/pages/Invoices.tsx', 'app/db/invoices.ts']) if (existsSync(join(root, f))) throw new Error(`${f} already exists; add invoices to an app without it`)
    const index = readFileSync(join(root, 'app', 'api', 'index.ts'), 'utf8')
    for (const p of ['/invoices', '/tax-rates']) if (index.includes(`'${p}'`)) throw new Error(`${p} is already mounted in app/api/index.ts`)
    if (config.payments?.invoices) throw new Error('payments are set up for a table named invoices already')
  }
  if (kind && existsSync(join(root, 'app', 'api', `${kind}-invoices.ts`))) throw new Error(`app/api/${kind}-invoices.ts already exists`)
  const N = {
    C,
    cFile: findTable(root, C)?.file ?? C,
    cWord: words(cust.singular ?? singularOf(C)),
    cTitle: pageTitle(root, `/${C}/:id`, cust.singular ?? singularOf(C)),
    cName: fieldOf(cust, cust.label).key,
    cEmail: cust.fields.find((f) => f.type === 'email')?.key ?? null,
    prefix: o.prefix ?? have?.prefix ?? 'INV',
    k: kind,
    K: kind ? pascal(kind) : null,
    recordKey: kind ? config.accounts[kind].recordKey : null,
  }
  // Sources are checked before anything is written.
  const source = o.from ? sourceEntry(config, root, N, o) : null
  const monthly = o.monthly ? monthlyEntry(config, root, N, o) : null
  if (o.from && have?.sources?.[o.from]) throw new Error(`invoices are made from ${o.from} already; change SOURCES.${o.from} in app/api/_invoices.ts`)
  if (o.monthly && have?.monthly?.[o.monthly]) throw new Error(`${o.monthly} is invoiced monthly already (app/jobs/${o.monthly}Invoices.ts)`)

  const snap = takeSnapshot(root, `before add invoices ${argv.join(' ')}`)
  const out = []
  const files = []
  if (fresh) {
    if (ensurePayments(root, out)) files.push('the payments ledger (crmrails help payments)')
    ensureBalance(root, out)
    files.push(...copyTemplate(root, N, (rel) => !rel.includes('__KIND__') && !rel.includes('__Kind__')))
    const ins = [
      { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './invoices'` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { invoiceRoutes } from './invoices'` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { taxRateRoutes } from './tax-rates'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/invoices', invoiceRoutes)` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/tax-rates', taxRateRoutes)` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { Invoices } from './pages/Invoices'` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { InvoiceCard } from './pages/InvoiceCard'` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { TaxRates } from './pages/TaxRates'` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/invoices', title: t('Invoices'), component: Invoices, icon: 'receipt' },` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/invoices/:id', title: t('Invoice'), component: InvoiceCard },` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/tax-rates', title: t('Tax rates'), component: TaxRates, hidden: true },` },
    ]
    for (const x of ins) insertAtMarker(root, x)
    // The customer's page gets a tab with its documents.
    const card = `app/ui/pages/${pascal(cust.singular ?? singularOf(C))}Card.tsx`
    const cardText = existsSync(join(root, card)) ? readFileSync(join(root, card), 'utf8') : ''
    const s = cust.singular ?? singularOf(C)
    if (cardText.includes(`// crmrails:${s}-tabs`) && cardText.includes(`// crmrails:${s}-imports`)) {
      insertAtMarker(root, { file: card, marker: `${s}-imports`, line: `import { InvoicesOfCustomer } from './Invoices'` })
      insertAtMarker(root, { file: card, marker: `${s}-tabs`, line: `{ key: 'invoices', title: t('Invoices'), content: <InvoicesOfCustomer customerId={r.id} /> },` })
    } else out.push(`  by hand: put <InvoicesOfCustomer customerId={…} /> from './Invoices' on the page of a ${N.cWord}`)
    // The home page: what is owed and overdue, for roles that read invoices.
    const home = addHomeCard(root, { component: 'InvoicesHome', from: './Invoices', table: 'invoices' })
    if (home) out.push(`  by hand: ${home}`)
    // Who may do what: managers their own documents and lines, everyone reads the tax rates; one sequence of numbers.
    addTableRight(root, 'invoices', { rows: 'own', can: 'WORK' })
    addTableRight(root, 'invoiceLines', { rows: 'own', can: 'WORK' })
    addTableRight(root, 'taxRates', { rows: 'all', can: 'LOOK' })
    addGlobalUnique(root, 'invoices.number')
    // E-mail goes to the customer's own address, if the table has one.
    if (N.cEmail) {
      addToCore(root, 'invoice-recipients', {
        lines: [`// The ${N.cWord}'s own address (${C}.${N.cEmail}).`, `const [own] = await db.select({ email: ${C}.${N.cEmail} }).from(${C}).where(eq(${C}.id, customerId))`, `if (own?.email) out.push(own.email)`],
        imports: [C],
        orm: ['eq'],
      })
    }
    payableEntry(root)
  }
  if (kind) {
    files.push(...copyTemplate(root, N, (rel) => rel.includes('__KIND__') || rel.includes('__Kind__')))
    for (const x of [
      { file: 'app/api/index.ts', marker: 'imports', line: `import { ${kind}InvoiceRoutes } from './${kind}-invoices'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${kind}-invoices', ${kind}InvoiceRoutes)` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${N.K}Invoices, ${N.K}Invoice } from './pages/${N.K}Invoices'` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${kind}/invoices', title: t('Invoices'), component: ${N.K}Invoices, portal: true },` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${kind}/invoices/:id', title: t('Invoice'), component: ${N.K}Invoice, portal: true },` },
    ])
      insertAtMarker(root, x)
    addAccountTableRight(root, kind, 'invoices', "{ rows: 'customerId', can: LOOK }")
    addAccountTableRight(root, kind, 'invoiceLines', "{ rows: 'customerId', can: LOOK }")
    // Their accounts get each document by e-mail too.
    addToCore(root, 'invoice-recipients', {
      lines: [
        `// Every ${kind} account of the ${N.cWord} (crmrails add invoices --accounts ${kind}).`,
        `for (const a of await db.select({ id: ${kind}Accounts.id, email: ${kind}Accounts.email }).from(${kind}Accounts).where(eq(${kind}Accounts.${N.recordKey}, customerId)))`,
        `  if (!out.some((x) => (typeof x === 'string' ? x : 'email' in x ? x.email : null) === a.email)) out.push({ account: ${lit(kind)}, id: a.id, email: a.email })`,
      ],
      imports: [`${kind}Accounts`],
      orm: ['eq'],
    })
  }
  if (source) {
    addToCore(root, 'invoice-sources', source)
    insertAtMarker(root, { file: 'app/ui/pages/Invoices.tsx', marker: 'invoice-sources-ui', line: `{ source: ${lit(o.from)}, what: ${lit(source.title)} },` })
    out.push(`  from   POST /api/invoices/from/${o.from} { customerId, until? }: a draft of the ${N.cWord}'s ${words(o.from)} not invoiced yet (a button on the ${N.cWord}'s Invoices tab); a void invoice lets them go`)
  }
  let job = null
  if (monthly) {
    addToCore(root, 'invoice-monthly', monthly)
    job = await addMonthlyJob(root, o.monthly, out)
  }

  // The payments ledger knows invoices (paid in parts); the probe plants a sent invoice to pay.
  const next = loadConfig(root)
  if (fresh || kind) {
    next.payments = {
      ...(next.payments ?? {}),
      invoices: { amount: 'totalCents', kind: 'balance', for: kind ?? next.payments?.invoices?.for ?? 'owner', ...(kind ? { link: 'customerId' } : {}), plant: { kind: 'invoice', status: 'sent', paidCents: 0, creditedCents: 0 } },
    }
  }
  next.invoices = {
    customer: C,
    prefix: N.prefix,
    ...(next.invoices ?? {}),
    ...(kind ? { accounts: kind } : {}),
    ...(source ? { sources: { ...(next.invoices?.sources ?? {}), [o.from]: { link: source.link, qty: o.qty, per: Number(o.per ?? 1), price: o.price } } } : {}),
    ...(monthly ? { monthly: { ...(next.invoices?.monthly ?? {}), [o.monthly]: { link: monthly.link, job, when: o.when, plant: monthly.plant } } } : {}),
  }
  saveConfig(root, next)
  // Accounts read their invoices, whose lines name the records and fees they were made from: those rows are theirs to see.
  const accountsKind = next.invoices.accounts
  if (accountsKind) {
    const fromRows = [...Object.entries(next.invoices.sources ?? {}), ...Object.entries(next.invoices.monthly ?? {})]
    for (const [table, x] of fromRows) if (addAccountTableRight(root, accountsKind, table, `{ rows: '${x.link}', can: LOOK }`)) out.push(`  rights ACCOUNT_RIGHTS.${accountsKind}.${table}: ${accountsKind} accounts see the ${words(table)} of their own ${N.cWord} (named on their invoices)`)
  }
  // Rows that take their owner from a customer move with it to a new owner (bulk hand-over, --assign).
  const follow = addFollowerMoves(root, { adds: ['invoices', 'invoiceLines'] })
  const moved = follow.map((m) => m.file)
  for (const h of follow.byHand) out.push(`  by hand: ${h}`)

  const todo = addTexts(root, { known: { ...PAYMENTS_RU, ...INVOICES_RU }, names: [N.cTitle, ...(source?.texts ?? []), ...(source ? [source.title] : []), ...(monthly?.texts ?? [])] })

  const head = []
  if (fresh) {
    head.push(`added invoices, quotes and credit notes for ${C}: lines with quantities, prices, discounts and tax rates, numbered ${N.prefix}-<year>-0001 (Q-, CN-), a PDF and a printable page, sent by e-mail with a pay link`)
    head.push(`  api    /api/invoices (list, summary, POST, /:id, /:id/lines, /:id/send, /:id/void, /:id/accept, /:id/decline, /:id/invoice, /:id/credit, /:id/mark-paid, /:id/link, /:id/pdf, /:id/print) · /api/tax-rates`)
    head.push(`  pages  /#/invoices, /#/invoices/<id>, /#/tax-rates, an Invoices tab on /#/${C}/<id>`)
    head.push(`  rules  app/api/_invoices.ts (PREFIX, DUE_DAYS, ISSUER, MOVES), app/api/_invoice-math.ts (the sums; ROUNDING per line or per document); payments: PAYABLE.invoices in app/api/_payable.ts`)
    head.push(`  rights app/rights.ts: managers their own invoices and lines, everyone reads tax rates (admins change them); 'invoices.number' in GLOBAL_UNIQUE: one sequence for the app`)
    if (!N.cEmail && !kind) head.push(`  mail   ${C} has no email field: documents are marked sent but e-mailed to nobody (add email:email, or --accounts)`)
  }
  if (kind) head.push(`${fresh ? '  ' : 'added '}${kind} accounts see and pay their own invoices: /api/${kind}-invoices, /#/${kind}/invoices; app/rights.ts ACCOUNT_RIGHTS.${kind}`)
  if (!fresh && source) head.push(`added invoices from ${o.from}`)
  if (!fresh && monthly) head.push(`added monthly invoices of ${o.monthly}`)
  if (files.length) head.push(`  files  ${files.join(' ')}`)
  if (moved.length) head.push(`  owner  ${moved.join(', ')}: invoices move with their ${N.cWord} to a new owner`)
  const done = [...head, ...out, `snapshot: ${snap}`]
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) done.push(`migration: ${generateMigration(root).message}`)
  else done.push('next: bunx crmrails db')
  if (todo.length) done.push(todoLine(root, todo))
  done.push(`next: bunx crmrails check; tax rates at /#/tax-rates; bunx crmrails help invoices`)
  console.log(done.join('\n'))
  return 0
}
