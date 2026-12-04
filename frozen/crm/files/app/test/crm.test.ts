// CRM business rules. `crmrails check` runs these; `bun test` runs them by hand.
import { describe, expect, test } from 'bun:test'
import { anon, as } from './harness'
import { findPage } from '../ui/kit'
import { pages } from '../ui/pages'
import { ContactCard } from '../ui/pages/ContactCard'
import { Contacts } from '../ui/pages/Contacts'

type Row = { id: number }

describe('crm', () => {
  test('a manager sees and changes only their own records', async () => {
    const a = await as('manager')
    const b = await as('manager')
    const admin = await as('admin')
    const contact = (await a.request('POST', '/contacts', { name: 'Ivan' })).body
    expect(contact.id).toBeGreaterThan(0)

    expect((await b.request('GET', `/contacts/${contact.id}`)).status).toBe(404)
    expect((await b.request('GET', '/contacts')).body.some((r: Row) => r.id === contact.id)).toBe(false)
    expect((await b.request('PATCH', `/contacts/${contact.id}`, { name: 'Taken over' })).status).toBe(404)
    expect((await b.request('DELETE', `/contacts/${contact.id}`)).status).toBe(404)
    expect((await a.request('GET', `/contacts/${contact.id}`)).body.name).toBe('Ivan')
    expect((await admin.request('GET', `/contacts/${contact.id}`)).status).toBe(200)
    expect((await anon().request('GET', '/contacts')).status).toBe(401)
  })

  test('nobody links a record to one they cannot see', async () => {
    const a = await as('manager')
    const b = await as('manager')
    const company = (await a.request('POST', '/companies', { name: 'A Corp' })).body
    const contact = (await a.request('POST', '/contacts', { name: 'Anna', companyId: company.id })).body
    expect(contact.companyId).toBe(company.id)

    expect((await b.request('POST', '/contacts', { name: 'Sneaky', companyId: company.id })).status).toBe(404)
    expect((await b.request('POST', '/deals', { title: 'Sneaky deal', contactId: contact.id })).status).toBe(404)
    expect((await a.request('POST', '/deals', { title: 'Real deal', contactId: contact.id })).status).toBe(200)
    const own = (await a.request('GET', `/deals?contactId=${contact.id}`)).body
    expect(own.map((d: { title: string }) => d.title)).toEqual(['Real deal'])
  })

  test('record pages resolve with their parameters', () => {
    expect(findPage(pages, '/contacts')?.page.component).toBe(Contacts)
    const card = findPage(pages, '/contacts/5')
    expect(card?.page.component).toBe(ContactCard)
    expect(card?.params).toEqual({ id: '5' })
  })
})
