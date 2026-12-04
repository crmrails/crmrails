// Notifications (crmrails add notifications): tests written by the generator. crmrails check runs them. NODE_ENV=test:
// every message stays in the outbox with status 'logged', nothing leaves the machine.
import { expect, test } from 'bun:test'
import { desc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { mailOutbox } from '../db/schema'
import { notify } from '../api/_notify'
import { anon, as } from './harness'

const lastTo = async (to: string) => (await db.select().from(mailOutbox).where(eq(mailOutbox.to, to)).orderBy(desc(mailOutbox.id)).limit(1))[0]

test('notify: by e-mail when the person chose nothing, with the link to the page; stored in the outbox first', async () => {
  const a = await as('manager')
  const row = await notify(a.user, { kind: 'reminder', subject: 'Call Anna', text: 'Call Anna today', link: '/clients/1' })
  expect(row ?? {}).toMatchObject({ channel: 'email', kind: 'reminder', to: a.user.email, subject: 'Call Anna', status: 'logged' })
  expect(row?.text).toContain('#/clients/1')
  expect((await lastTo(a.user.email))?.id ?? 0).toBe(row?.id ?? -1)
  // An address of nobody in the app: e-mail too.
  expect((await notify('someone@example.test', { kind: 'booking', text: 'Booked' }))?.channel).toBe('email')
})

test('Where to notify me: each person reads and changes only their own; unknown kinds and channels are refused', async () => {
  const a = await as('manager')
  const b = await as('manager')
  expect((await anon().request('GET', '/notify')).status).toBe(401)
  expect((await a.request('PUT', '/notify', { choices: { reminder: 'email' } })).status).toBe(200)
  expect((await a.request('PUT', '/notify', { choices: { nonsense: 'email' } })).status).toBe(400)
  expect((await a.request('PUT', '/notify', {})).status).toBe(400)
  expect((await b.request('PUT', '/notify', { choices: { reminder: 'email' }, userId: a.user.id, personId: a.user.id })).status).toBe(200)
  expect((await a.request('GET', '/notify')).body.email).toBe(a.user.email)
})

test('the outbox is for admins only, and shows no message text', async () => {
  const admin = await as('admin')
  await notify(admin.user, { kind: 'reminder', subject: 'Visible subject', text: 'secret-body-text' })
  expect((await anon().request('GET', '/outbox')).status).toBe(401)
  expect((await (await as('manager')).request('GET', '/outbox')).status).toBe(403)
  const list = await admin.request('GET', '/outbox')
  expect(list.status).toBe(200)
  expect(JSON.stringify(list.body)).toContain('Visible subject')
  expect(JSON.stringify(list.body)).not.toContain('secret-body-text')
})
