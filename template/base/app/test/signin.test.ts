// Sign-in basics: password reset, password change, invites, two-factor sign-in. Each misuse has a test.
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { authTokens, invites, mailOutbox, sessions, users } from '../db/schema'
import { hashPassword } from '../api/_password'
import { totpCode, totpStep } from '../api/_signin'
import { anon, as } from './harness'

afterEach(() => setSystemTime())

const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000))

/** A signed-in user whose password is `password`. */
async function withPassword(role: 'admin' | 'manager' = 'manager', password = 'old-password-1') {
  const u = await as(role)
  await db.update(users).set({ passwordHash: await hashPassword(password) }).where(eq(users.id, u.user.id))
  return u
}

/** The token at the end of the link in the newest e-mail to `to` ('' when there is none). */
async function linkToken(to: string) {
  const [mail] = await db.select().from(mailOutbox).where(eq(mailOutbox.to, to)).orderBy(desc(mailOutbox.id)).limit(1)
  return mail?.text.match(/#\/[\w-]+\/([\w-]+)/)?.[1] ?? ''
}

const hashOf = async (id: number) => (await db.select({ h: users.passwordHash }).from(users).where(eq(users.id, id)))[0]?.h
const sessionsOf = async (id: number) => (await db.select().from(sessions).where(eq(sessions.userId, id))).length
const signIn = (email: string, password: string, code?: string) => anon().request('POST', '/auth/login', { email, password, code })
const forgot = (email: string) => anon().request('POST', '/auth/forgot', { email })
const reset = (json: Record<string, unknown>) => anon().request('POST', '/auth/reset', json)

test('forgot answers the same whether or not the e-mail has an account', async () => {
  const a = await withPassword()
  const known = await forgot(a.user.email)
  const unknown = await forgot('nobody-here@example.test')
  expect(known).toEqual(unknown)
  expect(await linkToken(a.user.email)).not.toBe('')
  expect(await linkToken('nobody-here@example.test')).toBe('')
})

test('a reset link sets the password once and signs the account out everywhere', async () => {
  const a = await withPassword()
  await forgot(a.user.email)
  const token = await linkToken(a.user.email)
  expect((await reset({ token, password: 'new-password-1' })).status).toBe(200)
  expect(await sessionsOf(a.user.id)).toBe(0)
  expect((await signIn(a.user.email, 'new-password-1')).status).toBe(200)
  const before = await hashOf(a.user.id)
  expect((await reset({ token, password: 'third-password-1' })).status).toBe(400)
  expect(await hashOf(a.user.id)).toBe(before)
})

test('a reset link is stored only as a hash', async () => {
  const a = await withPassword()
  await forgot(a.user.email)
  const token = await linkToken(a.user.email)
  const stored = JSON.stringify(await db.select().from(authTokens))
  expect(stored).not.toContain(token)
})

test('a reset link stops working after 30 minutes', async () => {
  const a = await withPassword()
  await forgot(a.user.email)
  const token = await linkToken(a.user.email)
  later(31)
  expect((await reset({ token, password: 'new-password-1' })).status).toBe(400)
  expect((await signIn(a.user.email, 'old-password-1')).status).toBe(200)
})

test("A's reset link cannot set B's password", async () => {
  const a = await withPassword()
  const b = await withPassword()
  const bHash = await hashOf(b.user.id)
  await forgot(a.user.email)
  await reset({ token: await linkToken(a.user.email), password: 'taken-over-1', email: b.user.email, userId: b.user.id, id: b.user.id })
  expect(await hashOf(b.user.id)).toBe(bHash)
  expect((await signIn(b.user.email, 'taken-over-1')).status).toBe(401)
})

test('changing your password needs the current one and signs out your other sessions', async () => {
  const a = await withPassword()
  const other = crypto.randomUUID()
  await db.insert(sessions).values({ id: other, userId: a.user.id, expiresAt: new Date(Date.now() + 3600_000) })
  const before = await hashOf(a.user.id)
  expect((await a.request('POST', '/account/password', { current: 'wrong-password', password: 'new-password-1' })).status).toBe(400)
  expect((await a.request('POST', '/account/password', { password: 'new-password-1' })).status).toBe(400)
  expect(await hashOf(a.user.id)).toBe(before)
  expect((await a.request('POST', '/account/password', { current: 'old-password-1', password: 'new-password-1' })).status).toBe(200)
  expect(await db.select().from(sessions).where(eq(sessions.id, other))).toEqual([])
  expect((await a.request('GET', '/account')).status).toBe(200)
  expect((await anon().request('POST', '/account/password', { current: 'x', password: 'new-password-1' })).status).toBe(401)
})

test('an invite link creates the account once; an expired one does not', async () => {
  const admin = await as('admin')
  const email = `invited-${crypto.randomUUID().slice(0, 8)}@example.test`
  const sent = await admin.request('POST', '/users/invites', { email, name: 'Invited', role: 'manager' })
  expect(sent.status).toBe(200)
  const token = await linkToken(email)
  expect(sent.body.link).toContain(token)
  expect(JSON.stringify(await db.select().from(invites))).not.toContain(token)
  expect((await anon().request('POST', '/auth/accept-invite', { token, password: 'my-password-1' })).status).toBe(200)
  expect((await signIn(email, 'my-password-1')).status).toBe(200)
  await db.delete(users).where(eq(users.email, email))
  expect((await anon().request('POST', '/auth/accept-invite', { token, password: 'again-password-1' })).status).toBe(400)

  const late = `late-${crypto.randomUUID().slice(0, 8)}@example.test`
  await admin.request('POST', '/users/invites', { email: late, name: 'Late', role: 'manager' })
  later(7 * 24 * 60 + 1)
  expect((await anon().request('POST', '/auth/accept-invite', { token: await linkToken(late), password: 'my-password-1' })).status).toBe(400)
  expect((await (await as('manager')).request('POST', '/users/invites', { email: late, name: 'Late', role: 'admin' })).status).toBe(403)
})

test('two-factor: sign-in needs a code; each code and each recovery code works once', async () => {
  const a = await withPassword()
  const { secret } = (await a.request('POST', '/account/two-factor/start')).body
  expect((await a.request('POST', '/account/two-factor/on', { code: '000000' === totpCode(secret, totpStep()) ? '111111' : '000000' })).status).toBe(400)
  const on = await a.request('POST', '/account/two-factor/on', { code: totpCode(secret, totpStep()) })
  expect(on.status).toBe(200)
  const recovery: string[] = on.body.recoveryCodes
  expect(recovery.length).toBe(10)

  const start = await sessionsOf(a.user.id)
  const noCode = await signIn(a.user.email, 'old-password-1')
  expect(noCode.body.needsCode).toBe(true)
  expect(await sessionsOf(a.user.id)).toBe(start)
  later(1)
  const code = totpCode(secret, totpStep())
  expect((await signIn(a.user.email, 'old-password-1', code)).status).toBe(200)
  expect((await signIn(a.user.email, 'old-password-1', code)).status).toBe(401)
  expect((await signIn(a.user.email, 'wrong-password', recovery[0])).status).toBe(401)
  expect((await signIn(a.user.email, 'old-password-1', recovery[0])).status).toBe(200)
  expect((await signIn(a.user.email, 'old-password-1', recovery[0])).status).toBe(401)
  expect(await sessionsOf(a.user.id)).toBe(start + 2)

  expect((await a.request('POST', '/account/two-factor/off', { current: 'wrong-password' })).status).toBe(400)
  expect((await a.request('POST', '/account/two-factor/off', { current: 'old-password-1' })).status).toBe(200)
  expect((await signIn(a.user.email, 'old-password-1')).body.needsCode).toBe(false)
})
