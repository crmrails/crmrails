// Test helpers: call the API in-process as a signed-in user, without a server.
//
//   import { test, expect } from 'bun:test'
//   import { as, anon, newOrg } from './harness'
//
//   test('a manager sees only their own invoices; another organization sees none', async () => {
//     const a = await as('manager')                                   // in the shared test organization
//     const b = await as('manager')
//     const other = await as('admin', { org: (await newOrg()).id }) // the admin of another organization
//     const created = await a.request('POST', '/invoices', { title: 'March' })
//     expect(created.status).toBe(200)
//     expect((await b.request('GET', `/invoices/${created.body.id}`)).status).toBe(404)
//     expect((await other.request('GET', `/invoices/${created.body.id}`)).status).toBe(404)
//     expect((await anon().request('GET', '/invoices')).status).toBe(401)
//   })
//
// request(method, path, form) with a FormData sends a file upload (multipart).
// seed(table, values) inserts a row with every required column filled, for rows a test needs but
// does not create through the API: const contact = await seed(contacts, { ownerId: a.user.id }) (orgId follows the owner).
import { eq, getTableColumns } from 'drizzle-orm'
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core'
import { db } from '../db/client'
import { organizations, sessions, users, type Role } from '../db/schema'
import { api } from '../api'
import { SESSION_COOKIE, type SessionUser } from '../api/_guard'
import { hashToken } from '../api/_signin'

// Response bodies are checked with expect(), so they are typed loosely on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
export type TestResponse = { status: number; body: Json }
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

async function send(cookie: string, ip: string, method: Method, path: string, json?: unknown): Promise<TestResponse> {
  // A FormData (a file upload) goes as multipart; anything else as JSON.
  const form = json instanceof FormData
  const headers: Record<string, string> = form ? {} : { 'content-type': 'application/json' }
  if (cookie) headers.cookie = cookie
  const res = await api.request(`/api${path}`, { method, headers, body: json === undefined ? undefined : form ? json : JSON.stringify(json) }, { ip })
  const text = await res.text()
  let body: Json = text
  try {
    body = JSON.parse(text)
  } catch {}
  return { status: res.status, body }
}

let counter = 0

/** A new organization: { id, name, slug }. */
export async function newOrg(name?: string) {
  counter++
  const slug = `test-org-${counter}-${crypto.randomUUID().slice(0, 8)}`
  const [org] = await db
    .insert(organizations)
    .values({ name: name ?? `Test organization ${counter}`, slug })
    .returning()
  return org
}

let shared: Promise<number> | undefined
/** The organization as() puts users in unless told otherwise. */
const testOrg = () => (shared ??= newOrg('Test organization').then((o) => o.id))

/** A new user with this role, already signed in. `request(method, '/contacts', json?)` calls /api/contacts. */
export async function as(role: Role, { name, org }: { name?: string; org?: number } = {}) {
  counter++
  const [user]: SessionUser[] = await db
    .insert(users)
    .values({ email: `test-${counter}-${crypto.randomUUID()}@example.test`, name: name ?? `Test ${role} ${counter}`, passwordHash: 'not-a-hash', role, orgId: org ?? (await testOrg()) })
    .returning({ id: users.id, email: users.email, name: users.name, role: users.role, orgId: users.orgId })
  const sid = crypto.randomUUID()
  await db.insert(sessions).values({ id: hashToken(sid), userId: user.id, expiresAt: new Date(Date.now() + 86400_000) })
  const cookie = `${SESSION_COOKIE}=${sid}`
  return { user, request: (method: Method, path: string, json?: unknown) => send(cookie, `test-user-${user.id}`, method, path, json) }
}

let visitors = 0

/**
 * Nobody signed in. Each anon() is a new visitor with its own IP, so loops of anon() calls are not
 * rate-limited; anon({ ip: '1.1.1.1' }) reuses one IP, for testing the rate limit itself.
 */
export function anon({ ip }: { ip?: string } = {}) {
  visitors++
  const from = ip ?? `10.0.${Math.floor(visitors / 250) % 250}.${(visitors % 250) + 1}`
  return { request: (method: Method, path: string, json?: unknown) => send('', from, method, path, json) }
}

/**
 * Insert a row into `table` with every required column that has no default filled: text gets a unique
 * 'Test …' string, numbers 1, dates now, enums their first value, booleans false. Required links to
 * other tables get a seeded row of their own (a new manager for users). orgId is the organization of the
 * ownerId / createdBy user when one is given, else the test organization. `values` set columns yourself.
 */
export async function seed<T extends SQLiteTable>(table: T, values: Partial<T['$inferInsert']> = {}): Promise<T['$inferSelect']> {
  const row: Record<string, unknown> = { ...values }
  const cols = getTableColumns(table)
  if ('orgId' in cols && row.orgId === undefined) {
    const by = (row.ownerId ?? row.createdBy) as number | undefined
    row.orgId = (by === undefined ? undefined : (await db.select({ orgId: users.orgId }).from(users).where(eq(users.id, by)))[0]?.orgId) ?? (await testOrg())
  }
  const parents = new Map<string, SQLiteTable>()
  for (const fk of getTableConfig(table).foreignKeys) {
    const ref = fk.reference()
    if (ref.columns.length === 1) parents.set(ref.columns[0].name, ref.foreignTable)
  }
  for (const [key, col] of Object.entries(cols)) {
    if (row[key] !== undefined || !col.notNull || col.hasDefault || col.primary) continue
    const parent = parents.get(col.name)
    if (parent) row[key] = parent === users ? (await as('manager', { org: row.orgId as number | undefined })).user.id : ((await seed(parent, 'orgId' in getTableColumns(parent) ? { orgId: row.orgId } : {})) as { id: number }).id
    else if (col.enumValues?.length) row[key] = col.enumValues[0]
    else if (col.dataType === 'date') row[key] = new Date()
    else if (col.dataType === 'boolean') row[key] = false
    else if (col.dataType === 'number') row[key] = 1
    else row[key] = `Test ${crypto.randomUUID().slice(0, 8)}`
  }
  const [inserted] = await db
    .insert(table)
    .values(row as T['$inferInsert'])
    .returning()
  return inserted as T['$inferSelect']
}
