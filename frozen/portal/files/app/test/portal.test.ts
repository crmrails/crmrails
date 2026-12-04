// Portal rules: customers see only their own rows, and staff and portal sessions never mix.
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { api } from '../api'
import { db } from '../db/client'
import { portalAccounts } from '../db/schema'
import { as } from './harness'

/** A customer of `staff`, invited and signed in. Returns a request function with the portal cookie. */
async function customer(staff: Awaited<ReturnType<typeof as>>, name: string) {
  const contact = (await staff.request('POST', '/contacts', { name, email: `${crypto.randomUUID()}@example.test` })).body
  const { link } = (await staff.request('POST', '/portal-invites', { contactId: contact.id })).body
  const token = link.split('/').pop()
  const res = await api.request('/api/portal-auth/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, password: 'secret123' }) }, { ip: `t-${name}` })
  expect(res.status).toBe(200)
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  const request = async (method: string, path: string, json?: unknown) => {
    const r = await api.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: json === undefined ? undefined : JSON.stringify(json) }, { ip: `t-${name}` })
    return { status: r.status, body: await r.json().catch(() => null) }
  }
  return { contact, token, request }
}

describe('portal', () => {
  test('a customer sees only their own requests, and their contactId comes from the session', async () => {
    const staff = await as('manager')
    const a = await customer(staff, 'Customer A')
    const b = await customer(staff, 'Customer B')
    const created = (await a.request('POST', '/portal-requests', { title: 'Fix my car' })).body
    expect(created.status).toBe('new')
    expect((await b.request('GET', `/portal-requests/${created.id}`)).status).toBe(404)
    expect((await b.request('GET', '/portal-requests')).body).toEqual([])
    const forged = (await b.request('POST', '/portal-requests', { title: 'Forged', contactId: a.contact.id })).body
    expect((await staff.request('GET', `/requests/${forged.id}`)).body.contactId).toBe(b.contact.id)
  })

  test('staff and portal sessions never open each other', async () => {
    const staff = await as('manager')
    const a = await customer(staff, 'Customer C')
    expect((await a.request('GET', '/contacts')).status).toBe(401)
    expect((await staff.request('GET', '/portal-requests')).status).toBe(401)
  })

  test('an invite link works once', async () => {
    const staff = await as('manager')
    const a = await customer(staff, 'Customer D')
    const again = await api.request('/api/portal-auth/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: a.token, password: 'other1234' }) }, { ip: 't-again' })
    expect(again.status).toBe(410)
    expect((await db.select().from(portalAccounts).where(eq(portalAccounts.contactId, a.contact.id))).length).toBe(1)
  })
})
