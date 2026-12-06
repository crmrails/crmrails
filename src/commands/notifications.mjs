// crmrails add notifications --channels telegram,sms
// Notifications beyond e-mail: the first call copies template/notifications (the outbox for every channel in place of the
// stock app/api/_mail.ts and app/db/mail.ts, notify() with each person's choice in place of the stock app/api/_notify.ts,
// "Where to notify me", the Outbox page for admins, tests); each channel adds its adapter, its webhook and a test. Outside
// accounts (crmrails add accounts) get the same page in their cabinet. Running it again adds only channels not there yet.
// What it made is recorded in crmrails.json ("notifications").
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { findRoot, loadConfig, saveConfig } from '../lib/project.mjs'
import { addTexts } from '../lib/i18n.mjs'
import { insertAtMarker } from '../lib/packs.mjs'
import { TEMPLATE_DIR } from '../lib/paths.mjs'
import { hasBun } from '../lib/run.mjs'
import { toPostgres } from '../lib/dialect.mjs'
import { takeSnapshot } from './snapshot.mjs'
import { generateMigration } from './db.mjs'
import { lit, localeKeys } from './entity.mjs'

const NOTIFY_DIR = join(TEMPLATE_DIR, '..', 'notifications')
export const NOTIFY_CHANNELS = ['telegram', 'sms']

const USAGE = `usage: crmrails add notifications --channels telegram,sms
  --channels  telegram: a bot people connect from "Where to notify me" (Bot API, TELEGRAM_BOT_TOKEN in .env)
              sms: Twilio (SMS_PROVIDER=twilio), only to a number confirmed by a code, with daily limits and STOP
  e-mail is always on and stays the fallback. Run it again to add a channel. Browser push and incoming replies are not built.
  example: crmrails add notifications --channels telegram,sms`

/** Files of template/base that the first call replaces, when they are as crmrails wrote them. */
const REPLACED = ['app/db/mail.ts', 'app/api/_mail.ts', 'app/api/_notify.ts']
const COMMON = ['app/db/notify.ts', 'app/api/notify.ts', 'app/api/outbox.ts', 'app/ui/pages/NotifySettings.tsx', 'app/ui/pages/Outbox.tsx', 'app/test/notify.test.ts']
const PER_CHANNEL = {
  telegram: {
    files: ['app/api/_telegram.ts', 'app/api/telegram.ts', 'app/test/notify-telegram.test.ts'],
    wire: [
      { file: 'app/api/_mail.ts', marker: 'channel-imports', line: `import { telegram } from './_telegram'` },
      { file: 'app/api/_mail.ts', marker: 'channels', line: `telegram, // app/api/_telegram.ts` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { telegramRoutes } from './telegram'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/telegram', telegramRoutes)` },
    ],
    env: [
      '# Telegram (crmrails help notifications): a bot from @BotFather. After deploy run once: bun app/api/_telegram.ts',
      '# TELEGRAM_BOT_TOKEN=',
      '# TELEGRAM_BOT_USERNAME=my_crm_bot',
      '# TELEGRAM_WEBHOOK_SECRET=            # 16+ random letters and digits',
    ],
  },
  sms: {
    files: ['app/api/_sms.ts', 'app/api/sms.ts', 'app/test/notify-sms.test.ts'],
    wire: [
      { file: 'app/api/_mail.ts', marker: 'channel-imports', line: `import { sms } from './_sms'` },
      { file: 'app/api/_mail.ts', marker: 'channels', line: `sms, // app/api/_sms.ts` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { smsRoutes } from './sms'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/sms', smsRoutes)` },
    ],
    env: [
      '# SMS (crmrails help notifications): Twilio. Replies (STOP) to <APP_URL>/api/sms/inbound/<SMS_WEBHOOK_SECRET>',
      '# SMS_PROVIDER=twilio',
      '# TWILIO_ACCOUNT_SID=',
      '# TWILIO_AUTH_TOKEN=',
      '# TWILIO_FROM=+15551234567          # or a Messaging Service SID MG…',
      '# SMS_WEBHOOK_SECRET=                 # 16+ random letters and digits',
      '# SMS_DAILY_PER_PERSON=10             # SMS to one number in 24 hours; then e-mail',
      '# SMS_DAILY_MAX=200                   # SMS of the whole app in 24 hours; then e-mail',
    ],
  },
}

/** Russian texts of the notification pages and messages. */
export const RU = {
  'Where to notify me': 'Куда присылать уведомления',
  'connect Telegram first': 'Сначала подключите Telegram',
  'confirm your phone number first': 'Сначала подтвердите номер телефона',
  'this app does not send by Telegram': 'Это приложение не отправляет через Telegram',
  'Telegram is not set up on the server yet (TELEGRAM_BOT_USERNAME)': 'Telegram ещё не настроен на сервере (TELEGRAM_BOT_USERNAME)',
  'this app does not send SMS': 'Это приложение не отправляет SMS',
  'write the number with the country code, e.g. +49 170 1234567': 'Укажите номер с кодом страны, например +49 170 1234567',
  'too many codes today; try again tomorrow': 'Сегодня слишком много кодов; попробуйте завтра',
  'ask for a new code': 'Запросите новый код',
  'E-mail goes to {email}. Pick another channel for each kind; when it does not work, e-mail is used.': 'Письма уходят на {email}. Для каждого вида можно выбрать другой канал; если он не сработает, придёт письмо.',
  'What goes where': 'Что куда',
  About: 'О чём',
  Channel: 'Канал',
  'E-mail': 'Эл. почта',
  Telegram: 'Telegram',
  SMS: 'SMS',
  Reminders: 'Напоминания',
  Bookings: 'Записи',
  'Assigned to me': 'Поручено мне',
  'Problems in the app': 'Проблемы в приложении',
  Saved: 'Сохранено',
  connected: 'подключён',
  'Disconnect Telegram': 'Отключить Telegram',
  'Connect Telegram': 'Подключить Telegram',
  'Opens the bot in Telegram; press Start there.': 'Откроется бот в Telegram; нажмите там «Запустить».',
  'Press Start in the bot; this page updates by itself.': 'Нажмите «Запустить» в боте; страница обновится сама.',
  stopped: 'остановлены',
  confirmed: 'подтверждён',
  'You replied STOP: no SMS until you send START to the same number.': 'Вы ответили STOP: SMS не придут, пока вы не отправите START на тот же номер.',
  'Remove the number': 'Удалить номер',
  'Phone number': 'Номер телефона',
  'With the country code, e.g. +49 170 1234567. We send a code to confirm it.': 'С кодом страны, например +7 912 345-67-89. Мы пришлём код для подтверждения.',
  'The code from the SMS to {phone}': 'Код из SMS на {phone}',
  Confirm: 'Подтвердить',
  'Send a code': 'Прислать код',
  Notifications: 'Уведомления',
  Outbox: 'Исходящие',
  '{n} not delivered: see the error, fix the setting, then Send again.': 'Не доставлено: {n}. Посмотрите ошибку, исправьте настройку и отправьте снова.',
  'Every e-mail, Telegram message and SMS the app sent.': 'Все письма, сообщения Telegram и SMS, которые отправило приложение.',
  'Nothing sent yet': 'Пока ничего не отправлено',
  When: 'Когда',
  Recipient: 'Кому',
  Subject: 'Тема',
  Error: 'Ошибка',
  'Send again': 'Отправить снова',
  queued: 'в очереди',
  sending: 'отправляется',
  sent: 'отправлено',
  logged: 'не отправлялось',
  limited: 'лимит SMS',
  'Your code: {code}': 'Ваш код: {code}',
  'Connected: notifications you choose will come here. To stop, send /stop.': 'Подключено: выбранные уведомления будут приходить сюда. Чтобы отключить, отправьте /stop.',
  'This link is used or expired. Open "Connect Telegram" in the app again.': 'Ссылка уже использована или устарела. Нажмите «Подключить Telegram» в приложении ещё раз.',
  'Disconnected: notifications go by e-mail now.': 'Отключено: уведомления теперь приходят на почту.',
}

function parseArgs(argv) {
  let channels = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--channels' || a.startsWith('--channels=')) {
      channels = a.includes('=') ? a.slice('--channels='.length) : argv[++i]
      continue
    }
    throw new Error(`unknown ${a.startsWith('--') ? 'option' : 'argument'} ${a}\n${USAGE}`)
  }
  if (!channels) throw new Error(USAGE)
  const list = [...new Set(channels.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean))]
  if (!list.length) throw new Error(USAGE)
  for (const c of list) {
    if (c === 'email' || c === 'e-mail') throw new Error(`--channels ${c}: e-mail is always on; choose from ${NOTIFY_CHANNELS.join(', ')}`)
    if (!NOTIFY_CHANNELS.includes(c)) throw new Error(`--channels ${c}: unknown channel; choose from ${NOTIFY_CHANNELS.join(', ')} (browser push and WhatsApp are not built)`)
  }
  return list
}

const read = (root, rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : null)
const pascal = (s) => s.charAt(0).toUpperCase() + s.slice(1)

/** The stock text of a base file as this app has it (SQLite or Postgres). */
function stock(root, rel, postgres) {
  const text = readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
  return postgres ? toPostgres(text) : text
}

function copy(root, rel, written) {
  const to = join(root, rel)
  mkdirSync(dirname(to), { recursive: true })
  copyFileSync(join(NOTIFY_DIR, rel), to)
  written.push(rel)
}

/** Everything that can be refused, before anything is written. */
function preflight(root, config, first, adding) {
  if (config.tenants) throw new Error('add notifications does not support apps with organizations (--tenants) yet: its tables would need orgId and a check of their own')
  if (!first) return
  const postgres = config.db === 'postgres'
  for (const rel of ['app/api/_signin.ts', 'app/api/_mail.ts', 'app/db/mail.ts', 'app/ui/pages/Account.tsx']) if (!existsSync(join(root, rel))) throw new Error(`${rel} is missing; this app predates it. Copy it from a new app (crmrails create)`)
  const changed = REPLACED.filter((rel) => {
    const text = read(root, rel)
    return text !== null && text !== stock(root, rel, postgres) && text !== readFileSync(join(TEMPLATE_DIR, rel), 'utf8')
  })
  if (changed.length) throw new Error(`${changed.join(', ')} ${changed.length > 1 ? 'were' : 'was'} changed by hand, and add notifications replaces ${changed.length > 1 ? 'them' : 'it'} (the outbox for every channel, notify() with each person's choice). Move your change out (crmrails snapshot first), run it again, then put the change back into the new file`)
  const taken = [...COMMON, ...adding.flatMap((c) => PER_CHANNEL[c].files)].filter((rel) => existsSync(join(root, rel)))
  if (taken.length) throw new Error(`${taken.join(', ')} exist already; rename them first`)
  const index = read(root, 'app/api/index.ts') ?? ''
  for (const p of ['notify', 'outbox', 'telegram', 'sms']) if (index.includes(`'/${p}'`)) throw new Error(`/api/${p} is mounted already in app/api/index.ts; add notifications needs it`)
}

/** "Where to notify me" for outside accounts of kind k: their route file, the page in their cabinet, notify() finds them. */
export function notifyAccount(root, k, written = []) {
  const K = pascal(k)
  const routes = `app/api/${k}-notify.ts`
  if (existsSync(join(root, routes))) return written
  writeFileSync(
    join(root, routes),
    `// crmrails:account ${k}
// "Where to notify me" for ${k} accounts (crmrails add notifications): as app/api/notify.ts for staff, on the account of
// the session only (c.get('account')). The rules are in app/api/_notify.ts.
import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { NOTIFY_CHANNELS } from '../db/schema'
import { body } from './_validate'
import { rateLimit } from './_guard'
import { requireAccount, type AccountEnv } from './_${k}'
import { confirmPhone, disconnectTelegram, forgetPhone, saveChoices, sendPhoneCode, settingsOf, telegramLink, type Person } from './_notify'

const me = (c: Context<AccountEnv>): Person => ({ person: '${k}', personId: c.get('account').id, email: c.get('account').email })

export const ${k}NotifyRoutes = new Hono<AccountEnv>()
  .use('*', requireAccount)
  .get('/', async (c) => c.json(await settingsOf(me(c))))
  .put('/', body(z.object({ choices: z.record(z.string().max(40), z.enum(NOTIFY_CHANNELS)) })), async (c) => c.json(await saveChoices(me(c), c.req.valid('json').choices)))
  .post('/telegram', rateLimit({ max: 10, windowSec: 600 }), async (c) => c.json(await telegramLink(me(c))))
  .delete('/telegram', async (c) => c.json(await disconnectTelegram(me(c))))
  .post('/phone', rateLimit({ max: 5, windowSec: 3600 }), body(z.object({ phone: z.string().trim().min(8).max(30) })), async (c) => c.json(await sendPhoneCode(me(c), c.req.valid('json').phone)))
  .post('/phone/confirm', rateLimit({ max: 10, windowSec: 600 }), body(z.object({ code: z.string().trim().min(4).max(10) })), async (c) => c.json(await confirmPhone(me(c), c.req.valid('json').code)))
  .delete('/phone', async (c) => c.json(await forgetPhone(me(c))))
`,
  )
  writeFileSync(
    join(root, 'app', 'ui', 'pages', `${K}Notify.tsx`),
    `// "Where to notify me" in the ${k} cabinet (crmrails add notifications): the staff panel on the ${k} API.
import { client } from '../api'
import { NotifyPanel } from './NotifySettings'

export function ${K}Notify() {
  return <NotifyPanel api={client.api['${k}-notify']} />
}
`,
  )
  written.push(routes, `app/ui/pages/${K}Notify.tsx`)
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'imports', line: `import { ${k}NotifyRoutes } from './${k}-notify'` })
  insertAtMarker(root, { file: 'app/api/index.ts', marker: 'routes', line: `.route('/${k}-notify', ${k}NotifyRoutes)` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { ${K}Notify } from './pages/${K}Notify'` })
  insertAtMarker(root, { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/${k}/notifications', title: t('Where to notify me'), component: ${K}Notify, portal: true, icon: 'bell' },` })
  insertAtMarker(root, { file: 'app/api/_notify.ts', marker: 'notify-imports', line: `import { ${k}Accounts } from '../db/schema'` })
  insertAtMarker(root, {
    file: 'app/api/_notify.ts',
    marker: 'notify-accounts',
    line: `${k}: async ({ id, email }) => (await db.select({ id: ${k}Accounts.id, email: ${k}Accounts.email }).from(${k}Accounts).where(id !== undefined ? eq(${k}Accounts.id, id) : eq(${k}Accounts.email, email ?? '')))[0],`,
  })
  return written
}

/** An app made before 0.7 sends reminders with sendMail in app/jobs/_scheduler.ts: there they go through notify() too. */
function schedulerToNotify(root, out) {
  const rel = 'app/jobs/_scheduler.ts'
  let text = read(root, rel)
  if (text === null || text.includes("from '../api/_notify'")) return
  const send = '        const row = await sendMail(mail)\n        await tx.update(remindersSent).set({ mailId: row.id }).where(eq(remindersSent.id, claimed.id))\n'
  const imp = "import { sendMail, type Mail } from '../api/_mail'\n"
  if (!text.includes(send) || !text.includes(imp)) {
    out.push(`  by hand: in ${rel}, send reminders with notify(mail.to, { kind: 'reminder', ...mail }) from ../api/_notify instead of sendMail(mail)`)
    return
  }
  text = text.replace(send, "        const row = await notify(mail.to, { kind: 'reminder', ...mail })\n        if (row) await tx.update(remindersSent).set({ mailId: row.id }).where(eq(remindersSent.id, claimed.id))\n")
  text = text.replace(imp, "import type { Mail } from '../api/_mail'\nimport { notify } from '../api/_notify'\n")
  writeFileSync(join(root, rel), text)
  out.push(`  reminders ${rel} sends them with notify() now (they were e-mail only)`)
}

/** My account gets a link to "Where to notify me". */
function accountLink(root, out) {
  const rel = 'app/ui/pages/Account.tsx'
  const text = read(root, rel)
  if (text.includes('#/account/notifications')) return
  const at = '      <ChangePassword />\n'
  if (!text.includes(at)) {
    out.push(`  by hand: link /#/account/notifications ("Where to notify me") from ${rel}`)
    return
  }
  const card = [
    `      <Card title={t('Notifications')}>`,
    `        <a href="#/account/notifications">{t('Where to notify me')}</a>`,
    `      </Card>`,
  ].join('\n')
  writeFileSync(join(root, rel), text.replace(at, card + '\n' + at))
}

export async function addNotifications(argv, { root = findRoot() } = {}) {
  const wanted = parseArgs(argv)
  const config = loadConfig(root)
  const have = config.notifications?.channels ?? []
  const first = !config.notifications
  const adding = wanted.filter((c) => !have.includes(c))
  preflight(root, config, first, adding)
  if (!adding.length) {
    console.log(`notifications are in already with ${have.join(', ')}; nothing to add (channels: ${NOTIFY_CHANNELS.join(', ')})`)
    return 0
  }
  for (const c of adding) {
    const taken = PER_CHANNEL[c].files.filter((rel) => existsSync(join(root, rel)))
    if (taken.length) throw new Error(`${taken.join(', ')} exist already; rename them first`)
  }
  const snap = takeSnapshot(root, `before add notifications --channels ${adding.join(',')}`)
  const written = []
  const out = []
  if (first) {
    for (const rel of [...REPLACED, ...COMMON]) copy(root, rel, written)
    const inserts = [
      { file: 'app/db/schema.ts', marker: 'schema', line: `export * from './notify'` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { notifyRoutes } from './notify'` },
      { file: 'app/api/index.ts', marker: 'imports', line: `import { outboxRoutes } from './outbox'` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/notify', notifyRoutes)` },
      { file: 'app/api/index.ts', marker: 'routes', line: `.route('/outbox', outboxRoutes)` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { NotifySettings } from './pages/NotifySettings'` },
      { file: 'app/ui/pages.ts', marker: 'page-imports', line: `import { Outbox } from './pages/Outbox'` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/account/notifications', title: t('Where to notify me'), component: NotifySettings, hidden: true },` },
      { file: 'app/ui/pages.ts', marker: 'pages', line: `{ path: '/outbox', title: t('Outbox'), component: Outbox, role: 'admin', icon: 'mail' },` },
    ]
    for (const ins of inserts) insertAtMarker(root, ins)
    accountLink(root, out)
    schedulerToNotify(root, out)
    for (const k of Object.keys(config.accounts ?? {})) notifyAccount(root, k, written)
  }
  const env = join(root, '.env.example')
  for (const c of adding) {
    for (const rel of PER_CHANNEL[c].files) copy(root, rel, written)
    for (const ins of PER_CHANNEL[c].wire) insertAtMarker(root, ins)
    if (existsSync(env) && !readFileSync(env, 'utf8').includes(PER_CHANNEL[c].env[1])) appendFileSync(env, ['', ...PER_CHANNEL[c].env, ''].join('\n'))
  }
  addTexts(root, { known: RU })
  const fresh = loadConfig(root)
  const channels = NOTIFY_CHANNELS.filter((c) => have.includes(c) || adding.includes(c))
  fresh.notifications = { channels }
  saveConfig(root, fresh)

  const accounts = Object.keys(config.accounts ?? {})
  const lines = [`added notifications by ${adding.join(' and ')}${have.length ? ` (with ${have.join(', ')} already)` : ''}: each person picks e-mail${channels.map((c) => `, ${c === 'sms' ? 'SMS' : 'Telegram'}`).join('')} per kind on "Where to notify me"; e-mail stays the fallback`]
  if (first) {
    lines.push(`  notify notify(person, { kind, subject, text, link }) in app/api/_notify.ts; reminders, booking confirmations, task and lead assignments use it already. Sign-in links stay e-mail (sendMail)`)
    lines.push(`  outbox one table for every channel (mail_outbox: channel, kind, next try): stored first, sent after the response, 5 tries 1-2-4-8 min apart; admins see it on /#/outbox`)
    lines.push(`  pages  /#/account/notifications (linked from My account), /#/outbox (admins)${accounts.map((k) => `, /#/${k}/notifications`).join('')}`)
  }
  if (adding.includes('telegram')) lines.push(`  telegram  Connect Telegram opens t.me/<TELEGRAM_BOT_USERNAME>?start=<one-time code>; the bot's webhook POST /api/telegram/webhook/<secret> binds the chat; after deploy: bun app/api/_telegram.ts`)
  if (adding.includes('sms')) lines.push(`  sms    Twilio (app/api/_sms.ts), only to a number confirmed by a code; at most SMS_DAILY_PER_PERSON (10) per number and SMS_DAILY_MAX (200) per app a day, then e-mail; STOP at POST /api/sms/inbound/<secret>`)
  lines.push(`  files  ${written.join(' ')}`)
  lines.push(...out)
  lines.push(`  env    .env.example lists the settings; without them messages stay in the outbox as 'logged' (nothing leaves the machine)`)
  lines.push(`snapshot: ${snap}`)
  if (hasBun() && existsSync(join(root, 'node_modules', '.bin', 'drizzle-kit'))) lines.push(`migration: ${generateMigration(root).message}`)
  else lines.push('next: bunx crmrails db')
  lines.push('next: bunx crmrails check; read bunx crmrails help notifications')
  console.log(lines.join('\n'))
  return 0
}
