// crmrails ship init --provider hetzner|digitalocean: a new Debian/Ubuntu server made through the provider's API, with this
// computer's SSH key on it, so the person never sets up SSH by hand. The API token is read from the app's .env
// (HCLOUD_TOKEN, DIGITALOCEAN_TOKEN) and never printed; error messages have it taken out. After the server answers over
// SSH, ship init goes on as for any server (src/deploy/plan.mjs).
// CRMRAILS_HETZNER_API / CRMRAILS_DIGITALOCEAN_API point the adapters elsewhere (the smoke test's fake API).
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { envValue, log } from './common.mjs'

const PROVIDERS = {
  hetzner: {
    title: 'Hetzner Cloud',
    token: 'HCLOUD_TOKEN',
    where: 'Hetzner Console → your project → Security → API tokens → Generate API token (Read & Write)',
    api: () => process.env.CRMRAILS_HETZNER_API ?? 'https://api.hetzner.cloud/v1',
    defaults: { region: 'nbg1', size: 'cx22', image: 'ubuntu-24.04' },
    async keyId(call, publicKey, name) {
      const { ssh_keys: keys } = await call('GET', '/ssh_keys?per_page=50')
      const have = keys.find((k) => k.public_key.trim().split(/\s+/).slice(0, 2).join(' ') === publicKey.split(/\s+/).slice(0, 2).join(' '))
      if (have) return have.id
      return (await call('POST', '/ssh_keys', { name, public_key: publicKey })).ssh_key.id
    },
    async find(call, name) {
      return (await call('GET', `/servers?name=${encodeURIComponent(name)}`)).servers?.[0] ?? null
    },
    async create(call, { name, region, size, image, key }) {
      return (await call('POST', '/servers', { name, server_type: size, image, location: region, ssh_keys: [key], start_after_create: true, labels: { crmrails: 'true' } })).server
    },
    async get(call, id) {
      return (await call('GET', `/servers/${id}`)).server
    },
    ready: (s) => s?.status === 'running' && s.public_net?.ipv4?.ip ? s.public_net.ipv4.ip : null,
  },
  digitalocean: {
    title: 'DigitalOcean',
    token: 'DIGITALOCEAN_TOKEN',
    where: 'DigitalOcean control panel → API → Tokens → Generate New Token (Full Access, or droplet:create, droplet:read, ssh_key:create, ssh_key:read)',
    api: () => process.env.CRMRAILS_DIGITALOCEAN_API ?? 'https://api.digitalocean.com/v2',
    defaults: { region: 'fra1', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64' },
    async keyId(call, publicKey, name) {
      const { ssh_keys: keys } = await call('GET', '/account/keys?per_page=200')
      const have = keys.find((k) => k.public_key.trim().split(/\s+/).slice(0, 2).join(' ') === publicKey.split(/\s+/).slice(0, 2).join(' '))
      if (have) return have.id
      return (await call('POST', '/account/keys', { name, public_key: publicKey })).ssh_key.id
    },
    async find(call, name) {
      return (await call('GET', `/droplets?name=${encodeURIComponent(name)}`)).droplets?.[0] ?? null
    },
    async create(call, { name, region, size, image, key }) {
      return (await call('POST', '/droplets', { name, region, size, image, ssh_keys: [key], ipv6: false, monitoring: true, tags: ['crmrails'] })).droplet
    },
    async get(call, id) {
      return (await call('GET', `/droplets/${id}`)).droplet
    },
    ready: (d) => (d?.status === 'active' ? (d.networks?.v4 ?? []).find((n) => n.type === 'public')?.ip_address ?? null : null),
  },
}
export const PROVIDER_NAMES = Object.keys(PROVIDERS)

/** This computer's public SSH key (the one ssh offers first), or null. */
function publicKey() {
  for (const f of ['id_ed25519.pub', 'id_ecdsa.pub', 'id_rsa.pub']) {
    const path = join(process.env.HOME || homedir(), '.ssh', f)
    if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  }
  return null
}

/**
 * Make (or find, by name) the server; answers { host: 'root@<ip>', provider: { name, id } }. Throws with a plain message:
 * no token, no SSH key, the API refused, no address within 5 minutes, no SSH within 3 minutes.
 */
export async function provisionServer(root, { provider, name, region, size, pollMs = 3000 }) {
  const p = PROVIDERS[provider]
  if (!p) throw new Error(`--provider ${provider}: one of ${PROVIDER_NAMES.join(', ')}`)
  const token = envValue(join(root, '.env'), p.token) || process.env[p.token]
  if (!token) throw new Error(`no ${p.token}: the person makes a token (${p.where}) and puts the line ${p.token}=<token> in .env of this app themselves. Never ask for it in chat; crmrails reads it from .env and never prints it`)
  const key = publicKey()
  if (!key) throw new Error('this computer has no SSH key: the person runs ssh-keygen -t ed25519 (Enter three times), then run this again')
  const scrub = (text) => String(text).split(token).join('<token>')
  const call = async (method, path, body) => {
    let res
    try {
      res = await fetch(p.api() + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60_000) })
    } catch (e) {
      throw new Error(`${p.title} API did not answer: ${scrub(e.message)}`)
    }
    const json = await res.json().catch(() => ({}))
    if (res.status === 401 || res.status === 403) throw new Error(`${p.title} refused the token in .env (${p.token}): it is wrong, expired or read-only; the person makes a new one (${p.where})`)
    if (!res.ok) throw new Error(`${p.title} API ${method} ${path.split('?')[0]} answered ${res.status}: ${scrub(json.error?.message ?? json.message ?? JSON.stringify(json)).slice(0, 300)}`)
    return json
  }
  const d = { ...p.defaults, ...(region ? { region } : {}), ...(size ? { size } : {}) }
  const keyId = await p.keyId(call, key, `crmrails-${key.split(/\s+/)[2] ?? 'key'}`.replace(/[^\w.@-]/g, '-').slice(0, 60))
  let server = await p.find(call, name)
  if (server) log(`${p.title}: server ${name} exists (id ${server.id})`)
  else {
    log(`${p.title}: creating server ${name} (${d.size}, ${d.image}, ${d.region})`)
    server = await p.create(call, { name, region: d.region, size: d.size, image: d.image, key: keyId })
  }
  let ip = p.ready(server)
  for (let i = 0; !ip && i < Math.ceil(300_000 / pollMs); i++) {
    await new Promise((r) => setTimeout(r, pollMs))
    server = await p.get(call, server.id)
    ip = p.ready(server)
  }
  if (!ip) throw new Error(`${p.title}: server ${name} has no address after 5 minutes; look in the ${p.title} console, then run this again (it finds the server by name)`)
  const host = `root@${ip}`
  log(`${p.title}: ${name} runs at ${ip}; waiting for SSH`)
  for (let i = 0; i < 36; i++) {
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=accept-new', host, 'true'], { encoding: 'utf8' })
    if (r.status === 0) return { host, provider: { name: provider, id: server.id, region: d.region, size: d.size } }
    await new Promise((r) => setTimeout(r, Math.min(5000, pollMs)))
  }
  throw new Error(`${host} does not answer over SSH after 3 minutes; run this again in a minute (the server is kept and found by name)`)
}
