// Test helpers: call the API in-process as a signed-in user, without a server.
//
//   import { test, expect } from 'bun:test'
//   import { as, anon } from './harness'
//
//   test('a manager sees only their own invoices', async () => {
//     const a = as('manager')
//     const b = as('manager')
//     const created = await a.request('POST', '/invoices', { title: 'March' })
//     expect(created.status).toBe(200)
//     expect((await b.request('GET', `/invoices/${created.body.id}`)).status).toBe(404)
//     expect((await anon().request('GET', '/invoices')).status).toBe(401)
//   })
import { db } from '../db/client'
import { sessions, users, type Role } from '../db/schema'
import { api } from '../api'
import { SESSION_COOKIE, type SessionUser } from '../api/_guard'

// Response bodies are checked with expect(), so they are typed loosely on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
export type TestResponse = { status: number; body: Json }
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

async function send(cookie: string, ip: string, method: Method, path: string, json?: unknown): Promise<TestResponse> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (cookie) headers.cookie = cookie
  const res = await api.request(`/api${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }, { ip })
  const text = await res.text()
  let body: Json = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body }
}

let counter = 0

/** A new user with this role, already signed in. `request(method, '/contacts', json?)` calls /api/contacts. */
export function as(role: Role, name?: string) {
  counter++
  const user: SessionUser = db
    .insert(users)
    .values({ email: `test-${counter}-${crypto.randomUUID()}@example.test`, name: name ?? `Test ${role} ${counter}`, passwordHash: 'not-a-hash', role })
    .returning({ id: users.id, email: users.email, name: users.name, role: users.role })
    .get()
  const sid = crypto.randomUUID()
  db.insert(sessions).values({ id: sid, userId: user.id, expiresAt: new Date(Date.now() + 86400_000) }).run()
  const cookie = `${SESSION_COOKIE}=${sid}`
  return { user, request: (method: Method, path: string, json?: unknown) => send(cookie, `test-user-${user.id}`, method, path, json) }
}

/** Nobody signed in. */
export function anon() {
  return { request: (method: Method, path: string, json?: unknown) => send('', 'test-anon', method, path, json) }
}
