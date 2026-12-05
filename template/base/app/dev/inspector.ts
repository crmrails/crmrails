// Development only: the Point button. app/dev/plugin.ts adds it to the page in `bun run dev`; production bundles never
// contain it. Press Point (or hold Alt and click anything): the element under the cursor is outlined with where it was
// written; a click saves its file, line, component and table to .crmrails/selection.json (`crmrails selection` prints it
// for the agent) and copies a one-line description to the clipboard. Esc cancels.

type Fiber = { memoizedProps?: Record<string, unknown> | null; return: Fiber | null }
type Place = { file: string; line: number; component: string; entity: string | null }

// The UI kit: a click on a Button points at the page that uses it, not at kit.tsx.
const KIT = /^app\/ui\/(kit|blocks|icons)\.tsx:/
const OWN = 'data-crmrails-inspector'

/** The data-cr marks of an element, innermost first: its React elements (components too), else its DOM ancestors. */
function marks(el: Element): string[] {
  const out: string[] = []
  const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
  let fiber = key ? ((el as unknown as Record<string, Fiber | undefined>)[key] ?? null) : null
  for (; fiber; fiber = fiber.return) {
    const mark = fiber.memoizedProps?.['data-cr']
    if (typeof mark === 'string' && out.at(-1) !== mark) out.push(mark)
  }
  if (!out.length) for (let e: Element | null = el.closest('[data-cr]'); e; e = e.parentElement?.closest('[data-cr]') ?? null) out.push(e.getAttribute('data-cr') ?? '')
  return out
}

function placeOf(mark: string): Place {
  const [at, component = '', entity = ''] = mark.split(' ')
  const colon = at.lastIndexOf(':')
  return { file: at.slice(0, colon), line: Number(at.slice(colon + 1)), component, entity: entity || null }
}

/** A CSS path that finds the element again: #id, or up to five steps of tag.class:nth-of-type. */
function selectorOf(el: Element): string {
  const steps: string[] = []
  for (let e: Element | null = el; e && e !== document.body && steps.length < 5; e = e.parentElement) {
    if (e.id) {
      steps.unshift(`#${CSS.escape(e.id)}`)
      break
    }
    const cls = [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('')
    const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e?.tagName) : []
    steps.unshift(`${e.tagName.toLowerCase()}${cls}${same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''}`)
  }
  return steps.join(' > ')
}

function describe(el: Element) {
  const chain = marks(el)
  const site = chain.find((m) => !KIT.test(m)) ?? chain[0] ?? ''
  const kit = chain[0] && KIT.test(chain[0]) ? chain[0] : null
  const rect = el.getBoundingClientRect()
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  return {
    ...(site ? placeOf(site) : { file: null, line: null, component: null, entity: null }),
    route: location.hash || '#/',
    tag: el.tagName.toLowerCase(),
    text,
    selector: selectorOf(el),
    kit,
    chain: chain.slice(0, 8),
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    viewport: { width: innerWidth, height: innerHeight },
  }
}

function start() {
  const css = 'position:fixed;z-index:2147483647;font:12px/1.4 system-ui,sans-serif;'
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = 'Point'
  button.title = 'Point at an element (or Alt+click it): the agent gets where it is in the code. Esc cancels.'
  button.setAttribute(OWN, '')
  button.style.cssText = `${css}right:12px;bottom:12px;padding:4px 12px;border:0;border-radius:999px;background:#111827;color:#fff;opacity:.85;cursor:pointer;`
  const box = document.createElement('div')
  box.setAttribute(OWN, '')
  box.style.cssText = `${css}pointer-events:none;display:none;border:2px solid #2563eb;background:rgba(37,99,235,.08);border-radius:2px;`
  const label = document.createElement('div')
  label.setAttribute(OWN, '')
  label.style.cssText = `${css}pointer-events:none;display:none;padding:2px 6px;background:#2563eb;color:#fff;border-radius:2px;max-width:60vw;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`
  document.body.append(box, label, button)

  let pointing = false
  const stop = () => {
    pointing = false
    box.style.display = label.style.display = 'none'
    button.textContent = 'Point'
  }
  const ours = (t: EventTarget | null) => t instanceof Element && !!t.closest(`[${OWN}]`)
  const show = (el: Element) => {
    const r = el.getBoundingClientRect()
    const site = describe(el)
    Object.assign(box.style, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` })
    label.textContent = site.file ? `${site.file}:${site.line} ${site.component ?? ''}` : `<${site.tag}>`
    Object.assign(label.style, { display: 'block', left: `${Math.max(0, r.left)}px`, top: `${r.top > 24 ? r.top - 22 : r.bottom + 2}px` })
  }
  const pick = async (el: Element) => {
    const site = describe(el)
    const line = `${site.file ? `${site.file}:${site.line}` : `<${site.tag}>`}${site.component ? ` ${site.component}` : ''}${site.entity ? ` (table ${site.entity})` : ''} on ${site.route}: <${site.tag}>${site.text ? ` "${site.text.slice(0, 60)}"` : ''}${site.kit ? `, made by ${site.kit}` : ''}`
    const saved = await fetch('/__crmrails/selection', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...site, summary: line }) }).then((r) => r.ok, () => false)
    const copied = await navigator.clipboard?.writeText(line).then(() => true, () => false)
    button.textContent = saved ? (copied ? 'Copied' : 'Saved') : 'Not saved'
    setTimeout(() => (button.textContent = 'Point'), 2000)
  }
  button.addEventListener('click', () => {
    if (pointing) return stop()
    pointing = true
    button.textContent = 'Click an element (Esc cancels)'
  })
  document.addEventListener('mousemove', (e) => {
    if (pointing && e.target instanceof Element && !ours(e.target)) show(e.target)
  }, true)
  document.addEventListener('click', (e) => {
    if ((!pointing && !e.altKey) || ours(e.target) || !(e.target instanceof Element)) return
    e.preventDefault()
    e.stopPropagation()
    const el = e.target
    stop()
    void pick(el)
  }, true)
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pointing) stop()
  })
}

if (document.body) start()
else addEventListener('DOMContentLoaded', start)

export {}
