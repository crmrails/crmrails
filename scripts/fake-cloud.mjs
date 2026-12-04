#!/usr/bin/env node
// A fake Hetzner Cloud and DigitalOcean API for the smoke test of `crmrails ship init --provider` (not copied into apps).
//   /hetzner/v1/ssh_keys (GET, POST)  /hetzner/v1/servers (GET ?name=, POST)  /hetzner/v1/servers/<id> (GET)
//   /do/v2/account/keys (GET, POST)   /do/v2/droplets (GET ?name=, POST)      /do/v2/droplets/<id> (GET)
// Every call needs "Authorization: Bearer $FAKE_CLOUD_TOKEN" (else 401). A new server answers "initializing" / "new" without
// an address first, and "running" / "active" with 203.0.113.<n> from the next GET on, as the real APIs do after a while.
// GET /_log → every call: method, path, body (the token itself is never stored).
// Usage: FAKE_CLOUD_TOKEN=... node scripts/fake-cloud.mjs <port>
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 4030)
const TOKEN = process.env.FAKE_CLOUD_TOKEN ?? 'fake-cloud-token'
const calls = []
const keys = { hetzner: [], do: [] }
const servers = { hetzner: [], do: [] }
let next = 10

const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function hetznerServer(s) {
  return { id: s.id, name: s.name, status: s.polls > 0 ? 'running' : 'initializing', server_type: { name: s.body.server_type }, public_net: { ipv4: s.polls > 0 ? { ip: s.ip } : null } }
}
function doDroplet(s) {
  return { id: s.id, name: s.name, status: s.polls > 0 ? 'active' : 'new', size_slug: s.body.size, networks: { v4: s.polls > 0 ? [{ ip_address: s.ip, type: 'public' }, { ip_address: '10.0.0.2', type: 'private' }] : [] } }
}

createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/_log') return send(res, 200, calls)
    const body = raw ? JSON.parse(raw) : null
    calls.push({ method: req.method, path: url.pathname + url.search, body })
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { error: { code: 'unauthorized', message: 'unable to authenticate' }, id: 'Unauthorized', message: 'Unable to authenticate you' })
    const [, vendor, , ...rest] = url.pathname.split('/')
    const path = rest.join('/')
    const kind = vendor === 'hetzner' ? 'hetzner' : 'do'
    const keyPath = kind === 'hetzner' ? 'ssh_keys' : 'account/keys'
    const serverPath = kind === 'hetzner' ? 'servers' : 'droplets'
    const shape = kind === 'hetzner' ? hetznerServer : doDroplet
    const one = kind === 'hetzner' ? 'server' : 'droplet'
    if (path === keyPath && req.method === 'GET') return send(res, 200, { ssh_keys: keys[kind] })
    if (path === keyPath && req.method === 'POST') {
      if (keys[kind].some((k) => k.public_key === body.public_key)) return send(res, kind === 'hetzner' ? 409 : 422, { error: { code: 'uniqueness_error', message: 'SSH key with the same fingerprint already exists' } })
      const key = { id: next++, name: body.name, public_key: body.public_key, fingerprint: `fp:${next}` }
      keys[kind].push(key)
      return send(res, 201, { ssh_key: key })
    }
    if (path === serverPath && req.method === 'GET') {
      const name = url.searchParams.get('name')
      const list = servers[kind].filter((s) => !name || s.name === name).map((s) => (s.polls++, shape(s)))
      return send(res, 200, { [`${one}s`]: list })
    }
    if (path === serverPath && req.method === 'POST') {
      const keyIds = body.ssh_keys ?? []
      if (!keyIds.length || !keyIds.every((id) => keys[kind].some((k) => k.id === id))) return send(res, 422, { error: { code: 'invalid_input', message: 'unknown ssh key' } })
      const s = { id: next++, name: body.name, body, polls: 0, ip: `203.0.113.${servers.hetzner.length + servers.do.length + 5}` }
      servers[kind].push(s)
      return send(res, 201, { [one]: shape(s) })
    }
    const m = path.match(new RegExp(`^${serverPath}/(\\d+)$`))
    if (m && req.method === 'GET') {
      const s = servers[kind].find((x) => x.id === Number(m[1]))
      if (!s) return send(res, 404, { error: { code: 'not_found', message: 'not found' } })
      s.polls++
      return send(res, 200, { [one]: shape(s) })
    }
    send(res, 404, { error: { code: 'not_found', message: `${req.method} ${url.pathname}` } })
  })
}).listen(port, '127.0.0.1')
