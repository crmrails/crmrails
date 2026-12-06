// The invoices of __KIND__ accounts: tests written by `crmrails add invoices --accounts __KIND__`. crmrails check runs them.
import { expect, test } from 'bun:test'
import { db } from '../db/client'
import { __CUSTOMERS__, __KIND__Accounts, __KIND__Sessions } from '../db/schema'
import { api } from '../api'
import { COOKIE, hashToken } from '../api/___KIND__'
import { as, seed } from './harness'

/** An account of __CUSTOMER__ `id`, signed in. */
async function account(id: number) {
  const [row] = await db.insert(__KIND__Accounts).values({ __RECORD_KEY__: id, email: `__KIND__-${crypto.randomUUID()}@example.test`, name: 'Test __KIND__', passwordHash: 'x' }).returning()
  const sid = crypto.randomUUID()
  await db.insert(__KIND__Sessions).values({ id: hashToken(sid), accountId: row.id, expiresAt: new Date(Date.now() + 86400_000) })
  return async (method: string, path: string) => {
    const res = await api.request(`/api${path}`, { method, headers: { cookie: `${COOKIE}=${sid}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }, { ip: `test-__KIND__-${crypto.randomUUID()}` })
    return { status: res.status, type: res.headers.get('content-type') ?? '', body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() }
  }
}

test('a __KIND__ sees only the sent documents of their own __CUSTOMER__, and their PDF', async () => {
  const staff = await as('manager')
  const mine = await seed(__CUSTOMERS__, { ownerId: staff.user.id })
  const theirs = await seed(__CUSTOMERS__, { ownerId: staff.user.id })
  const make = async (customerId: number) => (await staff.request('POST', '/invoices', { customerId, lines: [{ description: `Lesson ${customerId}`, quantity: 1, unitCents: 4000 }] })).body
  const own = await make(mine.id)
  const draft = await make(mine.id)
  const other = await make(theirs.id)
  await staff.request('POST', `/invoices/${own.id}/send`)
  await staff.request('POST', `/invoices/${other.id}/send`)
  const a = await account(mine.id)
  const list = await a('GET', '/__KIND__-invoices')
  expect(list.body.rows.map((r: { id: number }) => r.id)).toEqual([own.id])
  expect((await a('GET', `/__KIND__-invoices/${draft.id}`)).status).toBe(404)
  expect((await a('GET', `/__KIND__-invoices/${other.id}`)).status).toBe(404)
  expect((await a('GET', `/__KIND__-invoices/${other.id}/pdf`)).status).toBe(404)
  expect((await a('POST', `/__KIND__-invoices/${other.id}/pay`)).status).toBe(404)
  const one = await a('GET', `/__KIND__-invoices/${own.id}`)
  expect(one.body).toMatchObject({ number: own.number, totalCents: 4000, owedCents: 4000 })
  expect(one.body.ownerId).toBeUndefined()
  const pdf = await a('GET', `/__KIND__-invoices/${own.id}/pdf`)
  expect(pdf.type).toBe('application/pdf')
  expect(String(pdf.body)).toContain(own.number)
  expect((await a('GET', '/invoices')).status).toBe(401)
})
