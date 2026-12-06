// The error log (app/api/_errors.ts): the same error is one problem with a count, nothing secret or personal is kept, the
// owner hears once and then at most once a day (never in quiet hours), and only admins read it.
import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { appErrors, mailOutbox } from '../db/schema'
import { recordError, tellOwner } from '../api/_errors'
import { anon, as } from './harness'

process.env.PROBLEMS_TO = 'owner@example.test'
process.env.PROBLEMS_QUIET = '22:00-08:00'
process.env.APP_TZ = 'UTC'

const told = async () => (await db.select().from(mailOutbox).where(eq(mailOutbox.to, 'owner@example.test'))).length

test('the same error three times is one problem counted three times, without e-mails, phones or secrets', async () => {
  process.env.ACME_API_KEY = 'acme-secret-value-123'
  for (let i = 1; i <= 3; i++) {
    await recordError({ kind: 'job', place: 'nightly', error: new Error(`row ${i} of ann@example.com failed: key acme-secret-value-123, phone +1 555 010 9999`) })
  }
  const rows = await db.select().from(appErrors).where(eq(appErrors.place, 'nightly'))
  expect(rows.length).toBe(1)
  expect(rows[0].count).toBe(3)
  const kept = JSON.stringify(rows[0])
  for (const secret of ['ann@example.com', 'acme-secret-value-123', '555 010 9999']) expect(kept).not.toContain(secret)
})

test('the owner is told once, then in one message a day later, never in quiet hours', async () => {
  const noon = new Date('2030-01-02T12:00:00Z')
  await recordError({ kind: 'reminder', place: 'deadlines', error: new Error('first') })
  expect(await tellOwner(noon)).toBeGreaterThan(0)
  const first = await told()
  expect(first).toBe(1)
  await recordError({ kind: 'job', place: 'sweep', error: new Error('second') })
  expect(await tellOwner(new Date('2030-01-02T13:00:00Z'))).toBe(0)
  expect(await tellOwner(new Date('2030-01-03T23:00:00Z'))).toBe(0)
  expect(await told()).toBe(first)
  expect(await tellOwner(new Date('2030-01-03T13:00:00Z'))).toBeGreaterThan(0)
  expect(await told()).toBe(first + 1)
})

test('only admins read the Problems page', async () => {
  expect((await (await as('admin')).request('GET', '/problems')).status).toBe(200)
  expect((await (await as('manager')).request('GET', '/problems')).status).toBe(403)
  expect((await anon().request('GET', '/problems')).status).toBe(401)
})
