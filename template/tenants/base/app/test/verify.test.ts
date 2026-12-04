// Sign-up e-mail verification: the link confirms the address once, for 24 hours, and is stored only as a hash.
import { afterEach, expect, setSystemTime, test } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { mailOutbox, users } from '../db/schema'
import { anon } from './harness'

afterEach(() => setSystemTime())

function linkToken(to: string) {
  const mail = db.select().from(mailOutbox).where(eq(mailOutbox.to, to)).orderBy(desc(mailOutbox.id)).get()
  return mail?.text.match(/#\/verify\/([\w-]+)/)?.[1] ?? ''
}

async function signUp() {
  const email = `owner-${crypto.randomUUID().slice(0, 8)}@example.test`
  const res = await anon().request('POST', '/auth/signup', { organization: 'Verify Inc', name: 'Owner', email, password: 'secret-password-1' })
  expect(res.status).toBe(200)
  return email
}

const verifiedAt = (email: string) => db.select({ at: users.emailVerifiedAt }).from(users).where(eq(users.email, email)).get()?.at ?? null

test('the sign-up link confirms the e-mail once; it is stored only as a hash', async () => {
  const email = await signUp()
  expect(verifiedAt(email)).toBeNull()
  const token = linkToken(email)
  expect(JSON.stringify(db.$client.query('select * from auth_tokens').all())).not.toContain(token)
  expect((await anon().request('POST', '/auth/verify', { token })).status).toBe(200)
  expect(verifiedAt(email)).not.toBeNull()
  expect((await anon().request('POST', '/auth/verify', { token })).status).toBe(400)
})

test('the sign-up link stops working after 24 hours', async () => {
  const email = await signUp()
  setSystemTime(new Date(Date.now() + 25 * 3600_000))
  expect((await anon().request('POST', '/auth/verify', { token: linkToken(email) })).status).toBe(400)
  expect(verifiedAt(email)).toBeNull()
})
