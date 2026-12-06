// Notifications to people, whatever the channel (crmrails add notifications):
//   await notify(user, { kind: 'assignment', subject: t('A task for you: {title}', { title }), text, link: `/tasks/${id}` })
//   await notify('client@example.com', { kind: 'booking', subject, text })
// to: a user (a row of users, c.get('user'), or { userId }), an outside account ({ account: 'client', id }), or an e-mail
// address (a user or an account with that address gets it their way; anyone else by e-mail).
// The channel: what the person chose for that kind on "Where to notify me" (/#/account/notifications, the cabinet page of
// an account) when it works for them now: Telegram connected; SMS from a verified number, not stopped, under the daily
// limits (SMS_DAILY_PER_PERSON, default 10; SMS_DAILY_MAX for the whole app, default 200). Otherwise e-mail.
// Every message goes through the outbox (app/api/_mail.ts): stored first, delivered after the response, tried again.
// Sign-in links (invites, password resets) stay e-mail: they call sendMail, not notify.
import { and, count, desc, eq, gt, gte, isNotNull, isNull, ne } from 'drizzle-orm'
import { HTTPException } from 'hono/http-exception'
import { randomBytes, randomInt } from 'node:crypto'
import { db } from '../db/client'
import { mailOutbox, notifyCodes, notifyContacts, users, type NotifyChannel } from '../db/schema'
import { t } from '../i18n'
import { CHANNELS, queueMessage } from './_mail'
import { appLink, hashToken } from './_signin'
// crmrails:notify-imports

export type Recipient = string | { userId: number } | { id: number; email?: string | null; account?: undefined } | { account: string; id: number; email?: string | null }
export type Notice = { kind: string; subject?: string; text: string; link?: string; html?: string; replyTo?: string; headers?: Record<string, string> }
/** Whose settings: 'user' (staff) or the kind of an outside account ('client'), and the id in that table. */
export type Person = { person: string; personId: number; email: string }

/** What people get notified about; each person picks a channel for each. Add a kind here and pass it to notify(). */
export const KINDS = () => [
  { key: 'reminder', label: t('Reminders') },
  { key: 'booking', label: t('Bookings') },
  { key: 'assignment', label: t('Assigned to me') },
]
/** Kinds only admins get, so only admins choose a channel for them: problems in the app (app/api/_errors.ts). */
export const ADMIN_KINDS = () => [{ key: 'problems', label: t('Problems in the app') }]

/** The kinds this person picks a channel for: KINDS, and ADMIN_KINDS for a staff admin. */
async function kindsOf(p: Omit<Person, 'email'>) {
  if (p.person !== 'user') return KINDS()
  const [row] = await db.select({ role: users.role }).from(users).where(eq(users.id, p.personId))
  return row?.role === 'admin' ? [...KINDS(), ...ADMIN_KINDS()] : KINDS()
}

/** Outside accounts (crmrails add accounts) by kind: how to find one by id or e-mail. */
const ACCOUNTS: Record<string, (by: { id?: number; email?: string }) => Promise<{ id: number; email: string } | undefined>> = {
  // crmrails:notify-accounts
}

export const smsLimits = () => ({ perPerson: Number(process.env.SMS_DAILY_PER_PERSON) || 10, perApp: Number(process.env.SMS_DAILY_MAX) || 200 })
/** Codes to confirm a phone number one person may ask for in a day. */
const PHONE_CODES_PER_DAY = 5
const CODE_TRIES = 5
const TELEGRAM_CODE_MS = 15 * 60_000
const PHONE_CODE_MS = 10 * 60_000
/** Longer texts are cut: every 160 Latin (70 Cyrillic) characters is one more paid SMS. */
const SMS_MAX = 320

/** The text with the link to the page at the end. */
export const withLink = (notice: Notice) => (notice.link ? `${notice.text}\n\n${appLink(notice.link)}` : notice.text)
const bodyOf = (notice: Notice) => (notice.subject && !notice.text.startsWith(notice.subject) ? `${notice.subject}\n\n${withLink(notice)}` : withLink(notice))
const smsText = (notice: Notice) => bodyOf(notice).replace(/\s+/g, ' ').trim().slice(0, SMS_MAX)

/** The person behind a recipient and their e-mail. */
async function personOf(to: Recipient): Promise<{ who: Omit<Person, 'email'> | null; email: string | null }> {
  if (typeof to !== 'string' && 'account' in to && to.account) {
    const row = await ACCOUNTS[to.account]?.({ id: to.id })
    return { who: row ? { person: to.account, personId: row.id } : null, email: row?.email ?? to.email ?? null }
  }
  if (typeof to !== 'string') {
    const id = 'userId' in to ? to.userId : to.id
    const [row] = await db.select({ id: users.id, email: users.email }).from(users).where(eq(users.id, id))
    return { who: row ? { person: 'user', personId: row.id } : null, email: row?.email ?? ('email' in to ? (to.email ?? null) : null) }
  }
  if (!to) return { who: null, email: null }
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, to))
  if (user) return { who: { person: 'user', personId: user.id }, email: to }
  for (const [kind, find] of Object.entries(ACCOUNTS)) {
    const row = await find({ email: to })
    if (row) return { who: { person: kind, personId: row.id }, email: to }
  }
  return { who: null, email: to }
}

const contactOf = async (who: Omit<Person, 'email'>) =>
  (await db.select().from(notifyContacts).where(and(eq(notifyContacts.person, who.person), eq(notifyContacts.personId, who.personId))))[0]

async function upsertContact(who: Omit<Person, 'email'>, set: Partial<typeof notifyContacts.$inferInsert>) {
  await db
    .insert(notifyContacts)
    .values({ person: who.person, personId: who.personId, ...set })
    .onConflictDoUpdate({ target: [notifyContacts.person, notifyContacts.personId], set: { ...set, updatedAt: new Date() } })
}

/** Why an SMS to this number may not go now (a daily limit), or null. Every SMS of the outbox counts, also 'logged' ones. */
async function smsBlocked(phone: string) {
  const since = new Date(Date.now() - 24 * 3600_000)
  const sent = and(eq(mailOutbox.channel, 'sms'), ne(mailOutbox.status, 'limited'), gte(mailOutbox.createdAt, since))
  const { perPerson, perApp } = smsLimits()
  const [mine] = await db.select({ n: count() }).from(mailOutbox).where(and(sent, eq(mailOutbox.to, phone)))
  if (mine.n >= perPerson) return `the daily SMS limit for one number (${perPerson}) is reached`
  const [all] = await db.select({ n: count() }).from(mailOutbox).where(sent)
  if (all.n >= perApp) return `the daily SMS limit of the app (${perApp}) is reached`
  return null
}

/** The channel exists in this app and its provider is set (in tests: exists), so a message on it can arrive. */
const usable = (name: string) => !!CHANNELS[name] && (process.env.NODE_ENV === 'test' || CHANNELS[name].ready())

/** Store the notification and send it after the response, by the person's channel. Returns the outbox row, or null without any address. */
export async function notify(to: Recipient, notice: Notice) {
  const { who, email } = await personOf(to)
  const contact = who ? await contactOf(who) : undefined
  const choice = contact?.choices?.[notice.kind] ?? 'email'
  const subject = notice.subject ?? notice.text.split('\n')[0].slice(0, 120)
  if (choice === 'telegram' && usable('telegram') && contact?.telegramChatId) {
    return queueMessage({ channel: 'telegram', kind: notice.kind, to: contact.telegramChatId, subject, text: bodyOf(notice) })
  }
  if (choice === 'sms' && usable('sms') && contact?.phone && contact.phoneVerifiedAt && !contact.smsStoppedAt) {
    const blocked = await smsBlocked(contact.phone)
    const sms = { channel: 'sms', kind: notice.kind, to: contact.phone, subject, text: smsText(notice) }
    if (!blocked) return queueMessage(sms)
    // Kept on the Outbox page as 'limited'; the message itself goes by e-mail.
    await queueMessage({ ...sms, text: `${blocked}; sent by e-mail instead` }, { status: 'limited' })
  }
  if (!email) return null
  return queueMessage({ channel: 'email', kind: notice.kind, to: email, subject, text: withLink(notice), html: notice.html, replyTo: notice.replyTo, headers: notice.headers })
}

// ---- the person's own settings: GET/PUT /api/notify (staff), /api/<kind>-notify (accounts) -------------------------

/** What the "Where to notify me" page shows. */
export async function settingsOf(p: Person) {
  const c = await contactOf(p)
  return {
    email: p.email,
    kinds: await kindsOf(p),
    channels: Object.keys(CHANNELS) as NotifyChannel[],
    choices: c?.choices ?? {},
    telegram: { connected: !!c?.telegramChatId },
    phone: c?.phone ? { number: c.phone, verified: !!c.phoneVerifiedAt, stopped: !!c.smsStoppedAt } : null,
    smsLimits: smsLimits(),
  }
}

/** A channel per kind; Telegram only once connected, SMS only from a verified number that did not reply STOP. */
export async function saveChoices(p: Person, choices: Record<string, NotifyChannel>) {
  const c = await contactOf(p)
  const kinds = new Set((await kindsOf(p)).map((k) => k.key))
  for (const [kind, channel] of Object.entries(choices)) {
    if (!kinds.has(kind)) throw new HTTPException(400, { message: `no such kind: ${kind}` })
    if (!CHANNELS[channel]) throw new HTTPException(400, { message: `this app does not send by ${channel}` })
    if (channel === 'telegram' && !c?.telegramChatId) throw new HTTPException(400, { message: 'connect Telegram first' })
    if (channel === 'sms' && (!c?.phoneVerifiedAt || c.smsStoppedAt)) throw new HTTPException(400, { message: 'confirm your phone number first' })
  }
  await upsertContact(p, { choices })
  return settingsOf(p)
}

/** The "Connect Telegram" link: t.me/<bot>?start=<a one-time code for this person>, valid 15 minutes. */
export async function telegramLink(p: Person) {
  if (!CHANNELS.telegram) throw new HTTPException(409, { message: 'this app does not send by Telegram' })
  const bot = process.env.TELEGRAM_BOT_USERNAME || (process.env.NODE_ENV === 'test' ? 'test_bot' : '')
  if (!bot) throw new HTTPException(409, { message: 'Telegram is not set up on the server yet (TELEGRAM_BOT_USERNAME)' })
  const code = randomBytes(18).toString('base64url')
  await db.delete(notifyCodes).where(and(eq(notifyCodes.person, p.person), eq(notifyCodes.personId, p.personId), eq(notifyCodes.purpose, 'telegram'), isNull(notifyCodes.usedAt)))
  await db.insert(notifyCodes).values({ person: p.person, personId: p.personId, purpose: 'telegram', codeHash: hashToken(code), expiresAt: new Date(Date.now() + TELEGRAM_CODE_MS) })
  return { url: `https://t.me/${bot}?start=${code}` }
}

/** The bot got "/start <code>" (app/api/telegram.ts): the chat now belongs to the person the code was made for. Once. */
export async function bindTelegram(code: string, chatId: string) {
  const now = new Date()
  const [row] = await db
    .update(notifyCodes)
    .set({ usedAt: now })
    .where(and(eq(notifyCodes.codeHash, hashToken(code)), eq(notifyCodes.purpose, 'telegram'), isNull(notifyCodes.usedAt), gt(notifyCodes.expiresAt, now)))
    .returning()
  if (!row) return null
  await upsertContact({ person: row.person, personId: row.personId }, { telegramChatId: chatId })
  return row
}

/** "/stop" in the bot, a blocked bot, or Disconnect: no more Telegram for that chat (e-mail instead). */
export async function unbindChat(chatId: string) {
  await db.update(notifyContacts).set({ telegramChatId: null, updatedAt: new Date() }).where(eq(notifyContacts.telegramChatId, chatId))
}

export async function disconnectTelegram(p: Person) {
  await upsertContact(p, { telegramChatId: null })
  return settingsOf(p)
}

/** +49 170 1234567 → +491701234567; null when it is not an international number. */
export function phoneOf(input: string) {
  const digits = input.replace(/[\s().-]/g, '')
  return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null
}

/** A code by SMS to confirm the number; SMS goes there only after the code came back. Counts against the SMS limits. */
export async function sendPhoneCode(p: Person, input: string) {
  if (!CHANNELS.sms) throw new HTTPException(409, { message: 'this app does not send SMS' })
  const phone = phoneOf(input)
  if (!phone) throw new HTTPException(400, { message: 'write the number with the country code, e.g. +49 170 1234567' })
  const since = new Date(Date.now() - 24 * 3600_000)
  const [asked] = await db.select({ n: count() }).from(notifyCodes).where(and(eq(notifyCodes.person, p.person), eq(notifyCodes.personId, p.personId), eq(notifyCodes.purpose, 'phone'), gte(notifyCodes.createdAt, since)))
  if (asked.n >= PHONE_CODES_PER_DAY) throw new HTTPException(429, { message: 'too many codes today; try again tomorrow' })
  const blocked = await smsBlocked(phone)
  if (blocked) throw new HTTPException(429, { message: `${blocked}; try again tomorrow` })
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
  await db.insert(notifyCodes).values({ person: p.person, personId: p.personId, purpose: 'phone', phone, codeHash: hashToken(code), expiresAt: new Date(Date.now() + PHONE_CODE_MS) })
  await queueMessage({ channel: 'sms', kind: 'verify', to: phone, subject: '', text: t('Your code: {code}', { code }) })
  return { sentTo: phone }
}

/** The code from the SMS: the number is confirmed (5 tries per code, 10 minutes). */
export async function confirmPhone(p: Person, code: string) {
  const [row] = await db
    .select()
    .from(notifyCodes)
    .where(and(eq(notifyCodes.person, p.person), eq(notifyCodes.personId, p.personId), eq(notifyCodes.purpose, 'phone'), isNull(notifyCodes.usedAt), gt(notifyCodes.expiresAt, new Date())))
    .orderBy(desc(notifyCodes.id))
    .limit(1)
  if (!row?.phone || row.tries >= CODE_TRIES) throw new HTTPException(400, { message: 'ask for a new code' })
  if (row.codeHash !== hashToken(code.trim())) {
    await db.update(notifyCodes).set({ tries: row.tries + 1 }).where(eq(notifyCodes.id, row.id))
    throw new HTTPException(400, { message: 'wrong code' })
  }
  await db.update(notifyCodes).set({ usedAt: new Date() }).where(eq(notifyCodes.id, row.id))
  // A number that replied STOP stays stopped, whoever confirms it.
  const [stopped] = await db.select({ id: notifyContacts.id }).from(notifyContacts).where(and(eq(notifyContacts.phone, row.phone), isNotNull(notifyContacts.smsStoppedAt)))
  await upsertContact(p, { phone: row.phone, phoneVerifiedAt: new Date(), smsStoppedAt: stopped ? new Date() : null })
  return settingsOf(p)
}

export async function forgetPhone(p: Person) {
  const c = await contactOf(p)
  const choices = Object.fromEntries(Object.entries(c?.choices ?? {}).filter(([, ch]) => ch !== 'sms'))
  await upsertContact(p, { phone: null, phoneVerifiedAt: null, smsStoppedAt: null, choices })
  return settingsOf(p)
}

/** STOP (stopped = true) or START from a number (app/api/sms.ts), or the provider says it opted out. */
export async function stopSms(phone: string, stopped: boolean) {
  await db
    .update(notifyContacts)
    .set({ smsStoppedAt: stopped ? new Date() : null, updatedAt: new Date() })
    .where(eq(notifyContacts.phone, phone))
}
