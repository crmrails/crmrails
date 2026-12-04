#!/usr/bin/env node
// A fake SaaS API for the smoke test of `crmrails import` (not copied into apps). One endpoint per pagination style:
//   GET /v1/organizations?offset=&limit=   offset      → { data, total }
//   GET /v1/people?page=&per_page=         page number → { results, page }
//   GET /v1/deals?cursor=&limit=           cursor      → { items, next_cursor }
//   GET /v1/projects?page=                 next link   → [ ... ] with a Link: <…>; rel="next" header
//   GET /v1/users                          the source's users → [{ id, email }]
//   GET /v1/tasks?page=&per_page=          tasks of deals with a responsible user → { tasks } (an empty page ends the list)
//   POST /v1/items/search                  { filter: { active: true }, page: { number, size } } → { data, has_more }
//   GET /hook/$FAKE_HOOK_TOKEN/deals/:id/comments   a token in the path (an incoming-webhook URL) → { comments }
//   POST /oauth/token                      grant_type=refresh_token, client_id, client_secret, refresh_token (form);
//                                          answers a new access token and a new refresh token (the old one stops working)
//   GET /v2/stock?page=&per_page=          a stock snapshot; needs "Zoho-oauthtoken <the latest access token>" (Zoho Inventory's
//                                          scheme, not Bearer) → { rows }
// Every /v1 call needs "Authorization: Bearer $FAKE_SAAS_TOKEN". Each endpoint answers at most 4 calls per second
// (then 429 with Retry-After: 1), and every 4th call to an endpoint fails (503, or the connection is dropped).
// POST /_control { "down": { "path": "/v1/people", "fromPage": 3 } } makes pages from 3 on answer 500 until
// { "down": null }; { "set": { "path": "/v1/people", "id": 1001, "field": "first_name", "value": "Ivan" } } edits a record.
// GET /_stats → calls, 429s and failures per endpoint.
// Usage: FAKE_SAAS_TOKEN=... node scripts/fake-saas.mjs <port>
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 4010)
const TOKEN = process.env.FAKE_SAAS_TOKEN ?? 'fake-saas-token'
const PER_SECOND = 4
const HOOK = process.env.FAKE_HOOK_TOKEN ?? 'fake-hook-token'
const CLIENT_ID = process.env.FAKE_CLIENT_ID ?? 'fake-client'
const CLIENT_SECRET = process.env.FAKE_CLIENT_SECRET ?? 'fake-client-secret'
const oauth = { refresh: process.env.FAKE_REFRESH_TOKEN ?? 'fake-refresh-0', access: null, issued: 0 }

const range = (n) => Array.from({ length: n }, (_, i) => i + 1)
const data = {
  '/v1/organizations': range(12).map((i) => ({ id: `org_${i}`, attributes: { name: `Org ${i}`, web: { url: `https://org${i}.example` } }, tags: ['vip', `t${i}`] })),
  '/v1/people': range(23).map((i) => ({
    id: 1000 + i,
    // 1013 has no name (required in contacts); 1007 points to an organization that does not exist.
    first_name: i === 13 ? '' : `First${i}`,
    last_name: i === 13 ? '' : `Last${i}`,
    emails: [{ value: ` Person${i}@Example.COM ` }],
    org: { id: i === 7 ? 'org_999' : `org_${((i - 1) % 12) + 1}` },
    phones: [`+1 (555) 000-${String(i).padStart(4, '0')}`],
  })),
  // d7 belongs to person 1007, who is rejected; d9 has a status the CRM does not know.
  // Responsible users: 501 and 502 are app users, 503 is not, 777 is not even in /v1/users.
  '/v1/deals': range(9).map((i) => ({ id: `d${i}`, title: `Deal ${i}`, value: `${i} 000,50`, status: i === 9 ? 'archived' : ['open', 'won', 'lost'][i % 3], person_id: 1000 + i, responsible_user_id: i === 8 ? 777 : 501 + (i % 3) })),
  '/v1/users': [
    { id: 501, email: 'Anna@Example.com' },
    { id: 502, email: 'oleg@example.com' },
    { id: 503, email: 'gone@example.com' },
  ],
  // Tasks of deals d1-d6: odd ones are Anna's (501), even ones Oleg's (502); t3 is done.
  '/v1/tasks': range(6).map((i) => ({ id: `t${i}`, text: `Task ${i}`, deal_id: `d${i}`, responsible_user_id: i % 2 ? 501 : 502, complete_till: 1767225600 + i * 86400, is_completed: i === 3 })),
  // Item 10 is archived: only a request with filter.active = true leaves it out.
  '/v1/items/search': range(10).map((i) => ({ id: `it_${i}`, name: `Item ${i}`, sku: `SKU-${i}`, active: i !== 10 })),
  '/v1/projects': range(7).map((i) => ({ id: `p${i}`, name: `Project ${i}`, budget: 1000 * i + 0.99, start: `2026-0${i}-15`, company: `org_${i}` })),
}

// One stock row per item; item 3 is below zero, and item 5 appears twice (a second warehouse).
const stock = [...range(9).map((i) => ({ item_id: `it_${i}`, qty: i === 3 ? -2 : i * 10 })), { item_id: 'it_5', qty: 7 }]
// Comments per deal; d2 has an empty list, d3 answers without the list at all.
const comments = (id) =>
  id === 'd2' ? { comments: [] } : id === 'd3' ? { ok: true } : { comments: [1, 2].map((n) => ({ id: `${id}-c${n}`, text: `Comment ${n} on ${id}`, author_email: n === 1 ? 'oleg@example.com' : 'anna@example.com', created_at: 1767225600 + n * 3600 })) }

let down = null
const stats = {}
const recent = {}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`)
  const path = url.pathname
  if (req.method === 'POST' && path === '/_control') {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const cmd = JSON.parse(raw || '{}')
      if ('down' in cmd) down = cmd.down
      if (cmd.set) {
        const row = data[cmd.set.path].find((r) => r.id === cmd.set.id)
        row[cmd.set.field] = cmd.set.value
      }
      send(res, 200, { ok: true })
    })
    return
  }
  if (path === '/_stats') return send(res, 200, stats)
  if (req.method === 'POST' && path === '/oauth/token') {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const f = Object.fromEntries(new URLSearchParams(raw))
      if (f.grant_type !== 'refresh_token' || f.client_id !== CLIENT_ID || f.client_secret !== CLIENT_SECRET || f.refresh_token !== oauth.refresh) return send(res, 400, { error: 'invalid_grant' })
      oauth.issued++
      oauth.access = `access-${oauth.issued}-${Math.random().toString(36).slice(2)}`
      oauth.refresh = `refresh-${oauth.issued}-${Math.random().toString(36).slice(2)}`
      send(res, 200, { token_type: 'Bearer', expires_in: 3600, access_token: oauth.access, refresh_token: oauth.refresh })
    })
    return
  }
  if (path === '/v2/stock') {
    if (!oauth.access || req.headers.authorization !== `Zoho-oauthtoken ${oauth.access}`) return send(res, 401, { error: 'token expired' })
    const page = Number(url.searchParams.get('page') ?? 1)
    const per = Number(url.searchParams.get('per_page') ?? 5)
    return send(res, 200, { rows: stock.slice((page - 1) * per, page * per) })
  }
  const hook = path.match(/^\/hook\/([^/]+)\/deals\/([^/]+)\/comments$/)
  if (hook) {
    if (hook[1] !== HOOK) return send(res, 401, { error: 'invalid webhook' })
    return send(res, 200, comments(hook[2]))
  }
  const rows = data[path]
  if (!rows) return send(res, 404, { error: 'not found' })
  const st = (stats[path] ??= { calls: 0, limited: 0, failed: 0 })
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: 'invalid token' })

  const now = Date.now()
  recent[path] = (recent[path] ?? []).filter((t) => t > now - 1000)
  if (recent[path].length >= PER_SECOND) {
    st.limited++
    return send(res, 429, { error: 'rate limit' }, { 'retry-after': '1' })
  }
  recent[path].push(now)
  st.calls++

  const page = Number(url.searchParams.get('page') ?? 1)
  if (down && down.path === path && page >= down.fromPage) {
    st.failed++
    return send(res, 500, { error: 'internal error' })
  }
  if (st.calls % 4 === 3) {
    st.failed++
    if (st.calls % 8 === 3) return send(res, 503, { error: 'try again' })
    return req.socket.destroy()
  }

  if (path === '/v1/items/search') {
    if (req.method !== 'POST') return send(res, 405, { error: 'use POST' })
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const list = body.filter?.active === true ? rows.filter((r) => r.active) : rows
      const n = Number(body.page?.number ?? 1)
      const size = Number(body.page?.size ?? 3)
      send(res, 200, { data: list.slice((n - 1) * size, n * size), has_more: n * size < list.length })
    })
    return
  }
  if (path === '/v1/users') return send(res, 200, rows)
  if (path === '/v1/organizations') {
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 5)
    return send(res, 200, { data: rows.slice(offset, offset + limit), total: rows.length })
  }
  if (path === '/v1/people') {
    const per = Number(url.searchParams.get('per_page') ?? 5)
    return send(res, 200, { results: rows.slice((page - 1) * per, page * per), page })
  }
  if (path === '/v1/tasks') {
    const per = Number(url.searchParams.get('per_page') ?? 4)
    return send(res, 200, { tasks: rows.slice((page - 1) * per, page * per) })
  }
  if (path === '/v1/deals') {
    const at = Number(Buffer.from(url.searchParams.get('cursor') ?? 'MA==', 'base64').toString())
    const limit = Number(url.searchParams.get('limit') ?? 4)
    const end = at + limit
    return send(res, 200, { items: rows.slice(at, end), next_cursor: end < rows.length ? Buffer.from(String(end)).toString('base64') : null })
  }
  const per = 3
  const headers = page * per < rows.length ? { link: `<http://${req.headers.host}/v1/projects?page=${page + 1}>; rel="next"` } : {}
  return send(res, 200, rows.slice((page - 1) * per, page * per), headers)
})

server.listen(port, '127.0.0.1', () => console.log(`fake SaaS on http://127.0.0.1:${port}`))
