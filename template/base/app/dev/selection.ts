// Development only: server.ts sends POST /__crmrails/selection here when NODE_ENV is not production. The Point button
// (app/dev/inspector.ts) posts what was clicked; it is kept in .crmrails/selection.json for `crmrails selection`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const FILE = join(import.meta.dir, '..', '..', '.crmrails', 'selection.json')
const TEXTS = ['file', 'component', 'entity', 'route', 'tag', 'text', 'selector', 'kit', 'summary'] as const

export async function saveSelection(req: Request) {
  // Only the app's own page writes here: a JSON POST from another site is cross-origin and has another Origin.
  if (req.headers.get('origin') !== new URL(req.url).origin) return new Response('forbidden', { status: 403 })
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
