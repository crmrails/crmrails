#!/usr/bin/env node
// A fake SaaS API for the smoke test of `crmrails import` (not copied into apps). One endpoint per pagination style:
//   GET /v1/organizations?offset=&limit=   offset      → { data, total }
//   GET /v1/people?page=&per_page=         page number → { results, page }
//   GET /v1/deals?cursor=&limit=           cursor      → { items, next_cursor }
//   GET /v1/projects?page=                 next link   → [ ... ] with a Link: <…>; rel="next" header
// Every call needs "Authorization: Bearer $FAKE_SAAS_TOKEN". Each endpoint answers at most 4 calls per second
// (then 429 with Retry-After: 1), and every 4th call to an endpoint fails (503, or the connection is dropped).
// POST /_control { "down": { "path": "/v1/people", "fromPage": 3 } } makes pages from 3 on answer 500 until
// { "down": null }; { "set": { "path": "/v1/people", "id": 1001, "field": "first_name", "value": "Ivan" } } edits a record.
// GET /_stats → calls, 429s and failures per endpoint.
// Usage: FAKE_SAAS_TOKEN=... node scripts/fake-saas.mjs <port>
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 4010)
const TOKEN = process.env.FAKE_SAAS_TOKEN ?? 'fake-saas-token'
const PER_SECOND = 4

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
  '/v1/deals': range(9).map((i) => ({ id: `d${i}`, title: `Deal ${i}`, value: `${i} 000,50`, status: i === 9 ? 'archived' : ['open', 'won', 'lost'][i % 3], person_id: 1000 + i })),
  '/v1/projects': range(7).map((i) => ({ id: `p${i}`, name: `Project ${i}`, budget: 1000 * i + 0.99, start: `2026-0${i}-15`, company: `org_${i}` })),
}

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

  if (path === '/v1/organizations') {
    const offset = Number(url.searchParams.get('offset') ?? 0)
    const limit = Number(url.searchParams.get('limit') ?? 5)
    return send(res, 200, { data: rows.slice(offset, offset + limit), total: rows.length })
  }
  if (path === '/v1/people') {
    const per = Number(url.searchParams.get('per_page') ?? 5)
    return send(res, 200, { results: rows.slice((page - 1) * per, page * per), page })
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
