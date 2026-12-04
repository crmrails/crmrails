// Sign-up e-mail verification: the link confirms the address once, for 24 hours, and is stored only as a hash.
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { authTokens, mailOutbox, users } from '../db/schema'
import { anon } from './harness'

afterEach(() => setSystemTime())

async function linkToken(to: string) {
  const [mail] = await db.select().from(mailOutbox).where(eq(mailOutbox.to, to)).orderBy(desc(mailOutbox.id)).limit(1)
  return mail?.text.match(/#\/verify\/([\w-]+)/)?.[1] ?? ''
}

async function signUp() {
  const email = `owner-${crypto.randomUUID().slice(0, 8)}@example.test`
  const res = await anon().request('POST', '/auth/signup', { organization: 'Verify Inc', name: 'Owner', email, password: 'secret-password-1' })
  expect(res.status).toBe(200)
  return email
}

const verifiedAt = async (email: string) => (await db.select({ at: users.emailVerifiedAt }).from(users).where(eq(users.email, email)))[0]?.at ?? null

test('the sign-up link confirms the e-mail once; it is stored only as a hash', async () => {
  const email = await signUp()
  expect(await verifiedAt(email)).toBeNull()
  const token = await linkToken(email)
  expect(JSON.stringify(await db.select().from(authTokens))).not.toContain(token)
  expect((await anon().request('POST', '/auth/verify', { token })).status).toBe(200)
  expect(await verifiedAt(email)).not.toBeNull()
  expect((await anon().request('POST', '/auth/verify', { token })).status).toBe(400)
})

test('the sign-up link stops working after 24 hours', async () => {
  const email = await signUp()
  setSystemTime(new Date(Date.now() + 25 * 3600_000))
  expect((await anon().request('POST', '/auth/verify', { token: await linkToken(email) })).status).toBe(400)
  expect(await verifiedAt(email)).toBeNull()
})
