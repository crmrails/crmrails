// Development only: server.ts sends POST /__crmrails/selection here when NODE_ENV is not production, with the address the
// request came from. The Point button (app/dev/inspector.ts) posts what was clicked; it is kept in .crmrails/selection.json
// for `crmrails selection`. Requests from another computer or under another host name are refused.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const FILE = join(import.meta.dir, '..', '..', '.crmrails', 'selection.json')
const TEXTS = ['file', 'component', 'entity', 'route', 'tag', 'text', 'selector', 'kit', 'summary'] as const

/** Only this computer writes here: a loopback peer, a Host of localhost / 127.0.0.1 / [::1], and the page's own Origin. */
function fromThisComputer(req: Request, peer: string | undefined) {
  if (!peer || !(peer === '::1' || /^127\./.test(peer) || /^::ffff:127\./i.test(peer))) return false
  let host = ''
  try {
    host = new URL(`http://${req.headers.get('host') ?? ''}`).hostname
  } catch {
    return false
  }
  // A site that points its own name at this computer (DNS rebinding) arrives with that name as Host.
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false
  // A JSON POST from another site is cross-origin and has another Origin.
  return req.headers.get('origin') === new URL(req.url).origin
}

export async function saveSelection(req: Request, peer?: string) {
  if (!fromThisComputer(req, peer)) return new Response('forbidden', { status: 403 })
  const body: Record<string, unknown> | null = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return new Response('expected JSON', { status: 400 })
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 300) : null)
  const numbers = (v: unknown) => (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, n]) => typeof n === 'number').slice(0, 4)) : null)
  const saved = {
    ...Object.fromEntries(TEXTS.map((k) => [k, text(body[k])])),
    line: typeof body.line === 'number' ? body.line : null,
    chain: Array.isArray(body.chain) ? body.chain.slice(0, 8).map(text) : [],
    rect: numbers(body.rect),
    viewport: numbers(body.viewport),
    at: new Date().toISOString(),
  }
  mkdirSync(dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(saved, null, 2) + '\n')
  return Response.json({ ok: true })
}
