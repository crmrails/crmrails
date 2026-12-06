// Helpdesk rules: who sees a ticket, assignment, SLA, internal notes, e-mail out and in, files.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { and, asc, eq, notInArray } from 'drizzle-orm'
import { api } from '../api'
import { db } from '../db/client'
import { contacts, deals, mailOutbox, sessions, tickets, users } from '../db/schema'
import { SESSION_COOKIE, type SessionUser } from '../api/_guard'
import { hashToken } from '../api/_signin'
import { pickAssignee } from '../api/_assign'
import { sendStored } from '../api/_files'
import { clock, openTickets } from '../api/_helpdesk'
import { as, anon } from './harness'

// Nothing may leave the machine during tests: any fetch fails the test that caused it.
const realFetch = globalThis.fetch
beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error('network call during tests')
  }) as unknown as typeof fetch
})
afterAll(() => {
  globalThis.fetch = realFetch
})

type Res = { status: number; body: any } // eslint-disable-line @typescript-eslint/no-explicit-any

async function send(cookie: string, method: string, path: string, body?: unknown, ip = 'test-helpdesk'): Promise<Res> {
  const isForm = body instanceof FormData
  const headers: Record<string, string> = { cookie }
  if (!isForm && body !== undefined) headers['content-type'] = 'application/json'
  const r = await api.request(`/api${path}`, { method, headers, body: isForm ? body : body === undefined ? undefined : JSON.stringify(body) }, { ip })
  const text = await r.text()
  let parsed: unknown = text
  try {
    parsed = JSON.parse(text)
  } catch {}
  return { status: r.status, body: parsed }
}

/** A staff user who can also send multipart forms. */
async function staff(role: 'admin' | 'manager') {
  const s = await as(role)
  const sid = crypto.randomUUID()
  await db.insert(sessions).values({ id: hashToken(sid), userId: s.user.id, expiresAt: new Date(Date.now() + 86400_000) })
  return { ...s, send: (method: string, path: string, body?: unknown) => send(`${SESSION_COOKIE}=${sid}`, method, path, body) }
}

/** A customer of `owner`, invited and signed in to the portal. */
async function customer(owner: Awaited<ReturnType<typeof staff>>, name: string) {
  const email = `${crypto.randomUUID()}@example.test`
  const contact = (await owner.request('POST', '/contacts', { name, email })).body
  const { link } = (await owner.request('POST', '/portal-invites', { contactId: contact.id })).body
  const res = await api.request('/api/portal-auth/join', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: link.split('/').pop(), password: 'secret123' }) }, { ip: `t-${name}` })
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  return { contact, email, send: (method: string, path: string, body?: unknown) => send(cookie, method, path, body, `t-${name}-${crypto.randomUUID()}`) }
}

const png = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], 'shot.png')

describe('helpdesk', () => {
  test('the assignee sees a ticket, another manager gets 404, an admin sees all', async () => {
    const a = await staff('manager')
    const b = await staff('manager')
    const admin = await staff('admin')
    const contact = (await a.request('POST', '/contacts', { name: 'Olga', email: 'olga@example.test' })).body
    const t = (await a.request('POST', '/tickets', { contactId: contact.id, subject: 'Printer', body: 'It jams' })).body
    expect(t.ownerId).toBe(a.user.id)
    expect((await b.request('GET', `/tickets/${t.id}`)).status).toBe(404)
    expect((await b.request('PATCH', `/tickets/${t.id}`, { status: 'solved' })).status).toBe(404)
    expect((await b.request('GET', '/tickets')).body.some((x: { id: number }) => x.id === t.id)).toBe(false)
    expect((await admin.request('GET', `/tickets/${t.id}`)).status).toBe(200)
    expect((await anon().request('GET', '/tickets')).status).toBe(401)
    // An admin creating a ticket for a manager's contact: it goes to the contact's owner (contact-owner).
    const byAdmin = (await admin.request('POST', '/tickets', { contactId: contact.id, subject: 'Second', body: 'x' })).body
    expect(byAdmin.ownerId).toBe(a.user.id)
    // Reassigning needs an existing user.
    expect((await a.request('PATCH', `/tickets/${t.id}`, { ownerId: 999999 })).status).toBe(400)
    expect((await a.request('PATCH', `/tickets/${t.id}`, { ownerId: b.user.id })).body.ownerId).toBe(b.user.id)
    expect((await b.request('GET', `/tickets/${t.id}`)).status).toBe(200)
    expect((await a.request('GET', `/tickets/${t.id}`)).status).toBe(404)
  })

  test('round-robin gives the next ticket to whoever has the fewest open ones', async () => {
    const m1 = (await as('manager')).user
    const m2 = (await as('manager')).user
    const admin = await staff('admin')
    const counts = new Map<number, number>()
    for (let i = 0; i < 4; i++) {
      const who: SessionUser = await pickAssignee('round-robin', { ownerColumn: tickets.ownerId, openWhere: openTickets, candidates: [m1, m2] })
      counts.set(who.id, (counts.get(who.id) ?? 0) + 1)
      await db.insert(tickets)
        .values({ contactId: await insertContact(admin.user.id), ownerId: who.id, subject: `rr ${i}`, firstResponseDueAt: new Date(), resolveDueAt: new Date() })
    }
    expect([counts.get(m1.id), counts.get(m2.id)]).toEqual([2, 2])
  })

  test('LEAD_ASSIGN=round-robin gives a web-form lead to a manager with the fewest open deals; default stays first admin', async () => {
    const before = process.env.LEAD_ASSIGN
    try {
      process.env.LEAD_ASSIGN = 'round-robin'
      const managers = (await db.select({ id: users.id }).from(users).where(eq(users.role, 'manager'))).map((u) => u.id)
      const open = async (id: number) => (await db.select().from(deals).where(and(eq(deals.ownerId, id), notInArray(deals.stage, ['won', 'lost'])))).length
      const fewest = Math.min(...(await Promise.all(managers.map(open))))
      expect((await anon().request('POST', '/leads', { name: 'RR lead', email: 'rr@example.test' })).body.ok).toBe(true)
      const lead = (await db.select().from(deals).where(eq(deals.title, 'Web form: RR lead')))[0]!
      expect(managers).toContain(lead.ownerId)
      expect((await open(lead.ownerId)) - 1).toBe(fewest)
      delete process.env.LEAD_ASSIGN
      expect((await send('', 'POST', '/leads', { name: 'Default lead', email: 'd@example.test' }, 'lead-ip-2')).body.ok).toBe(true)
      const lead2 = (await db.select().from(deals).where(eq(deals.title, 'Web form: Default lead')))[0]!
      const firstAdmin = (await db.select().from(users).where(eq(users.role, 'admin')).orderBy(asc(users.id)))[0]!
      expect(lead2.ownerId).toBe(firstAdmin.id)
    } finally {
      if (before === undefined) delete process.env.LEAD_ASSIGN
      else process.env.LEAD_ASSIGN = before
    }
  })

  test('SLA: due times from priority, breached after the clock passes; first reply sets firstRespondedAt and open', async () => {
    const a = await staff('manager')
    const contact = (await a.request('POST', '/contacts', { name: 'Sla', email: 'sla@example.test' })).body
    const start = new Date('2030-01-01T10:00:00Z')
    const realNow = clock.now
    try {
      clock.now = () => start
      const t = (await a.request('POST', '/tickets', { contactId: contact.id, subject: 'Down', body: 'site down', priority: 'high' })).body
      expect(new Date(t.resolveDueAt).getTime() - new Date(t.createdAt).getTime()).toBe(1440 * 60_000)
      expect((await a.request('GET', '/tickets?sla=breached')).body.some((x: { id: number }) => x.id === t.id)).toBe(false)
      clock.now = () => new Date(start.getTime() + 1441 * 60_000)
      expect((await a.request('GET', '/tickets?sla=breached')).body.some((x: { id: number }) => x.id === t.id)).toBe(true)
      expect((await a.request('POST', `/tickets/${t.id}/messages`, { body: 'note', internal: true })).status).toBe(200)
      expect((await a.request('GET', `/tickets/${t.id}`)).body.firstRespondedAt).toBeNull()
      await a.request('POST', `/tickets/${t.id}/messages`, { body: 'Looking into it' })
      const after = (await a.request('GET', `/tickets/${t.id}`)).body
      expect(after.status).toBe('open')
      expect(after.firstRespondedAt).not.toBeNull()
      expect((await a.request('PATCH', `/tickets/${t.id}`, { status: 'new' })).status).toBe(400)
    } finally {
      clock.now = realNow
    }
  })

  test('internal notes and their files never reach the portal; another customer gets 404', async () => {
    const owner = await staff('manager')
    const a = await customer(owner, 'Portal A')
    const b = await customer(owner, 'Portal B')
    const t = (await a.send('POST', '/portal-tickets', { subject: 'Broken', body: 'help' })).body
    expect(t.id).toBeGreaterThan(0)
    const note = new FormData()
    note.set('body', 'customer is difficult')
    note.set('internal', 'true')
    note.append('files', png())
    expect((await owner.send('POST', `/tickets/${t.id}/messages`, note)).status).toBe(200)
    const staffView = (await owner.request('GET', `/tickets/${t.id}`)).body
    const noteFile = staffView.attachments[0]
    expect(staffView.messages.some((m: { internal: boolean }) => m.internal)).toBe(true)
    expect((await owner.send('GET', `/tickets/${t.id}/files/${noteFile.id}`)).status).toBe(200)

    const mineView = await a.send('GET', `/portal-tickets/${t.id}`)
    expect(mineView.status).toBe(200)
    expect(JSON.stringify(mineView.body)).not.toContain('customer is difficult')
    expect(mineView.body.attachments).toEqual([])
    expect((await a.send('GET', `/portal-tickets/${t.id}/files/${noteFile.id}`)).status).toBe(404)
    expect((await b.send('GET', `/portal-tickets/${t.id}`)).status).toBe(404)
    expect((await b.send('GET', '/portal-tickets')).body).toEqual([])
    expect((await b.send('POST', `/portal-tickets/${t.id}/messages`, { body: 'me too' })).status).toBe(404)

    // A customer's own file is visible to them, not to customer B.
    const reply = new FormData()
    reply.set('body', 'screenshot attached')
    reply.append('files', png())
    expect((await a.send('POST', `/portal-tickets/${t.id}/messages`, reply)).status).toBe(200)
    const own = (await a.send('GET', `/portal-tickets/${t.id}`)).body.attachments[0]
    expect((await a.send('GET', `/portal-tickets/${t.id}/files/${own.id}`)).status).toBe(200)
    expect((await b.send('GET', `/portal-tickets/${t.id}/files/${own.id}`)).status).toBe(404)
  })

  test('a customer reply reopens a pending ticket; a staff reply is e-mailed (logged, not sent, in tests)', async () => {
    const owner = await staff('manager')
    const a = await customer(owner, 'Mail A')
    const t = (await a.send('POST', '/portal-tickets', { subject: 'Invoice', body: 'wrong amount' })).body
    expect((await owner.request('PATCH', `/tickets/${t.id}`, { status: 'pending' })).body.status).toBe('pending')
    await a.send('POST', `/portal-tickets/${t.id}/messages`, { body: 'still wrong' })
    expect((await owner.request('GET', `/tickets/${t.id}`)).body.status).toBe('open')
    await owner.request('POST', `/tickets/${t.id}/messages`, { body: 'Fixed, sorry' })
    // The portal invite went to the same address; count the ticket's mail only.
    const mail = (await db.select().from(mailOutbox).where(eq(mailOutbox.to, a.email))).filter((m) => m.subject.includes(`[#${t.id}]`))
    expect(mail.length).toBe(1)
    expect(mail[0].subject).toContain(`[#${t.id}]`)
    expect(mail[0].status).toBe('logged')
    expect((await a.send('PATCH', `/portal-tickets/${t.id}`, { status: 'solved' })).body.status).toBe('solved')
    expect((await a.send('PATCH', `/portal-tickets/${t.id}`, { status: 'closed' })).status).toBe(400)
  })

  test('e-mail in: secret required, threads only from the contact address, duplicates ignored', async () => {
    const before = process.env.HELPDESK_INBOUND_SECRET
    try {
      delete process.env.HELPDESK_INBOUND_SECRET
      expect((await send('', 'POST', '/helpdesk-inbound/generic', { from: 'x@example.test', subject: 'hi', text: 'x' })).status).toBe(404)
      process.env.HELPDESK_INBOUND_SECRET = 'inbound-test-secret'
      expect((await send('', 'POST', '/helpdesk-inbound/generic?key=wrong', { from: 'x@example.test', subject: 'hi', text: 'x' })).status).toBe(401)
      const owner = await staff('manager')
      const a = await customer(owner, 'Inbound A')
      const t = (await a.send('POST', '/portal-tickets', { subject: 'Login', body: 'cannot log in' })).body
      const count = async (id: number) => (await db.select().from(tickets).where(eq(tickets.id, id))).length
      const key = '?key=inbound-test-secret'
      const reply = await send('', 'POST', `/helpdesk-inbound/generic${key}`, { from: `Anna <${a.email.toUpperCase()}>`, subject: `Re: [#${t.id}] Login`, text: 'works now', messageId: '<m1@example.test>' })
      expect(reply.body).toEqual({ ok: true })
      const thread = (await owner.request('GET', `/tickets/${t.id}`)).body.messages
      expect(thread.at(-1).body).toBe('works now')
      expect(await count(t.id)).toBe(1)
      // Same subject from another address: a new ticket, not an append.
      const ticketsBefore = (await db.select().from(tickets)).length
      await send('', 'POST', `/helpdesk-inbound/generic${key}`, { from: 'stranger@example.test', subject: `Re: [#${t.id}] Login`, text: 'let me in', messageId: '<m2@example.test>' })
      expect((await db.select().from(tickets)).length).toBe(ticketsBefore + 1)
      expect((await owner.request('GET', `/tickets/${t.id}`)).body.messages.some((m: { body: string }) => m.body === 'let me in')).toBe(false)
      // The same Message-ID again creates nothing.
      await send('', 'POST', `/helpdesk-inbound/generic${key}`, { from: 'stranger@example.test', subject: 'again', text: 'dup', messageId: '<m2@example.test>' })
      expect((await db.select().from(tickets)).length).toBe(ticketsBefore + 1)
      // Postmark's format maps too.
      const pm = await send('', 'POST', `/helpdesk-inbound/postmark${key}`, { FromFull: { Email: 'pm@example.test', Name: 'Pm' }, Subject: 'From postmark', TextBody: 'hello', Headers: [{ Name: 'Message-ID', Value: '<pm1@example.test>' }] })
      expect(pm.body).toEqual({ ok: true })
    } finally {
      if (before === undefined) delete process.env.HELPDESK_INBOUND_SECRET
      else process.env.HELPDESK_INBOUND_SECRET = before
    }
  })

  test('files: type by content, size limit, no path outside the uploads folder', async () => {
    const a = await staff('manager')
    const contact = (await a.request('POST', '/contacts', { name: 'Files', email: 'files@example.test' })).body
    const t = (await a.request('POST', '/tickets', { contactId: contact.id, subject: 'Files', body: 'x' })).body
    const fake = new FormData()
    fake.set('body', 'see attached')
    fake.append('files', new File(['<html><script>alert(1)</script></html>'], 'cat.png', { type: 'image/png' }))
    expect((await a.send('POST', `/tickets/${t.id}/messages`, fake)).status).toBe(415)
    const big = new FormData()
    big.set('body', 'big one')
    big.append('files', new File([new Uint8Array(11 * 1024 * 1024)], 'big.pdf'))
    expect((await a.send('POST', `/tickets/${t.id}/messages`, big)).status).toBe(413)
    expect((await a.send('GET', `/tickets/${t.id}/files/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404)
    expect(() => sendStored(null, '../../../etc/passwd', { name: 'x', mime: 'text/plain' })).toThrow('file not found')
    const ok = new FormData()
    ok.set('body', 'pdf')
    ok.append('files', new File(['%PDF-1.4 test'], 'doc.pdf'))
    expect((await a.send('POST', `/tickets/${t.id}/messages`, ok)).status).toBe(200)
    const file = (await a.request('GET', `/tickets/${t.id}`)).body.attachments[0]
    const res = await api.request(`/api/tickets/${t.id}/files/${file.id}`, { headers: { cookie: '' } }, { ip: 'x' })
    expect(res.status).toBe(401)
  })
})

/** A bare contact row for tickets that only need one to point at. */
async function insertContact(ownerId: number) {
  return (await db.insert(contacts).values({ name: 'rr', ownerId }).returning({ id: contacts.id }))[0].id
}
