// crmrails try --visual: every page of the app in a headless Chrome, as each person who can open it, at desktop and
// phone sizes and in dark mode. Screenshots go to .crmrails/visual/<run>/ with index.json; findings that need no model
// (sideways scroll, elements past their box or the screen, overlapping or covered controls, clipped text, small touch
// targets, table actions past a phone's edge, low contrast, console errors, failed requests) are returned for try to print as JSON lines.
// The browser is one already on this machine, driven over the DevTools protocol on a pipe: no npm package, no window.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, scale: 1, mobile: false, dark: false },
  { name: 'phone', width: 390, height: 844, scale: 2, mobile: true, dark: false },
  { name: 'dark', width: 1440, height: 900, scale: 1, mobile: false, dark: true },
]
// A page as one person is a "view"; each view is shot at every viewport. More than this: --pages picks.
export const MAX_VIEWS = 40
const PARALLEL = 4
const MAX_HEIGHT = 6000
const KEEP_RUNS = 5
// Findings that fail try; the rest are warnings.
const ERRORS = new Set(['console-error', 'failed-request', 'sideways-scroll', 'action-off-screen'])

/** Numeric parts of a version folder name, newest first. */
const byVersion = (a, b) => {
  const pa = a.match(/\d+/g)?.map(Number) ?? []
  const pb = b.match(/\d+/g)?.map(Number) ?? []
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
  return 0
}
/** dir/<version>/<inner> for every version folder of a cache (Puppeteer's, Playwright's), newest first. */
function cached(dir, ...inner) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).sort(byVersion).flatMap((v) => inner.map((i) => join(dir, v, i)))
}
const onPath = (names) => (process.env.PATH ?? '').split(delimiter).flatMap((d) => names.map((n) => join(d, n)))

/**
 * A Chrome or Chromium on this machine, as tools are found elsewhere in crmrails (an env setting, then the usual places):
 * CRMRAILS_BROWSER, Chrome for Testing and chrome-headless-shell from the Puppeteer and Playwright caches, Google Chrome,
 * Chromium, Edge. Answers { path } or { none: why }.
 */
export function findBrowser() {
  const set = process.env.CRMRAILS_BROWSER
  if (set === 'off' || set === 'none') return { none: 'CRMRAILS_BROWSER=off' }
  if (set) return existsSync(set) ? { path: set } : { none: `CRMRAILS_BROWSER=${set} does not exist` }
  const home = homedir()
  const pptr = join(home, '.cache', 'puppeteer')
  const pw = process.platform === 'darwin' ? join(home, 'Library', 'Caches', 'ms-playwright') : process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? home, 'ms-playwright') : join(home, '.cache', 'ms-playwright')
  const playwright = existsSync(pw) ? readdirSync(pw).sort(byVersion) : []
  const pwDirs = (prefix) => playwright.filter((d) => d.startsWith(prefix)).map((d) => join(pw, d))
  const shell = ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-headless-shell-linux64', 'chrome-headless-shell-win64'].map((d) => join(d, process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'))
  const cft = ['chrome-mac-arm64', 'chrome-mac-x64'].map((d) => join(d, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')).concat(join('chrome-linux64', 'chrome'), join('chrome-win64', 'chrome.exe'))
  // Chrome for Testing first: on a Mac it takes the app's language for dates (chrome-headless-shell does not).
  const candidates = [
    ...cached(join(pptr, 'chrome'), ...cft),
    ...pwDirs('chromium-').flatMap((d) => ['chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium', 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-linux/chrome', 'chrome-linux64/chrome', 'chrome-win/chrome.exe', 'chrome-win64/chrome.exe'].map((f) => join(d, f))),
    ...cached(join(pptr, 'chrome-headless-shell'), ...shell),
    ...pwDirs('chromium_headless_shell-').flatMap((d) => ['chrome-mac/headless_shell', 'chrome-mac-arm64/headless_shell', 'chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-linux/headless_shell', 'chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-win/headless_shell.exe'].map((f) => join(d, f))),
    ...(process.platform === 'darwin'
      ? ['Google Chrome', 'Chromium', 'Google Chrome for Testing', 'Microsoft Edge'].flatMap((a) => [join('/Applications', `${a}.app`, 'Contents', 'MacOS', a), join(home, 'Applications', `${a}.app`, 'Contents', 'MacOS', a)])
      : []),
    ...(process.platform === 'win32'
      ? [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean).flatMap((d) => [join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')])
      : onPath(['chrome-headless-shell', 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'])),
  ]
  const path = candidates.find((p) => existsSync(p) && statSync(p).isFile())
  return path ? { path } : { none: 'no Chrome or Chromium found (looked in the Puppeteer and Playwright caches, the usual install places and PATH); install Google Chrome or `npx @puppeteer/browsers install chrome-headless-shell`, or set CRMRAILS_BROWSER=/path/to/chrome' }
}

/** Chrome on a DevTools pipe (fd 3 in, fd 4 out): send(method, params, sessionId) and event listeners. */
export function launch(path, { lang, locale }) {
  const profile = mkdtempSync(join(tmpdir(), 'crmrails-visual-'))
  const args = [
    '--headless',
    '--remote-debugging-pipe',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--hide-scrollbars',
    '--mute-audio',
    '--use-mock-keychain',
    '--password-store=basic',
    `--lang=${locale}`,
    `--accept-lang=${locale},${lang}`,
  ]
  // On a Mac Chrome takes its language (and the order of day and month in <input type=date>) from AppleLanguages, not
  // from --lang. Chrome also opens the value as its one first tab, which runVisual closes; chrome-headless-shell ignores it.
  if (process.platform === 'darwin') args.push('-AppleLanguages', `(${locale}, ${lang})`)
  const child = spawn(path, args, { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, LANG: `${locale.replace('-', '_')}.UTF-8` } })
  const stderr = []
  child.stdio[2].on('data', (d) => stderr.push(String(d)))
  const input = child.stdio[3]
  const output = child.stdio[4]
  output.setEncoding('utf8')
  let id = 0
  let buffer = ''
  let gone = null
  const pending = new Map()
  const listeners = new Set()
  output.on('data', (chunk) => {
    buffer += chunk
    for (let at = buffer.indexOf('\0'); at >= 0; at = buffer.indexOf('\0')) {
      const msg = JSON.parse(buffer.slice(0, at))
      buffer = buffer.slice(at + 1)
      const wait = msg.id ? pending.get(msg.id) : null
      if (wait) {
        pending.delete(msg.id)
        if (msg.error) wait.reject(new Error(`${wait.method}: ${msg.error.message}`))
        else wait.resolve(msg.result)
      } else for (const l of listeners) l(msg)
    }
  })
  const fail = (why) => {
    gone = why
    for (const w of pending.values()) w.reject(new Error(why))
    pending.clear()
  }
  child.on('exit', (code) => fail(`the browser exited (${code}): ${stderr.join('').trim().split('\n').slice(-2).join(' ')}`))
  child.on('error', (e) => fail(`the browser did not start: ${e.message}`))
  input.on('error', () => {})
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (gone) return reject(new Error(gone))
      const n = ++id
      pending.set(n, { resolve, reject, method })
      input.write(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
    })
  const close = async () => {
    const exited = new Promise((r) => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r)))
    try {
      await Promise.race([send('Browser.close'), new Promise((r) => setTimeout(r, 2000))])
    } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  }
  return { send, on: (fn) => listeners.add(fn), off: (fn) => listeners.delete(fn), close, child }
}

/** Pages of app/ui/pages.ts: { path, role, public, portal, hidden }, one entry per line as crmrails writes them. */
export function readPages(root) {
  const file = join(root, 'app', 'ui', 'pages.ts')
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().startsWith('//')) continue
    const m = line.match(/\{\s*path:\s*(['"`])([^'"`]+)\1(.*)\}/)
    if (!m) continue
    out.push({ path: m[2], role: m[3].match(/\brole:\s*['"]([\w-]+)['"]/)?.[1] ?? null, public: /\bpublic:\s*true/.test(m[3]), portal: /\bportal:\s*true/.test(m[3]), hidden: /\bhidden:\s*true/.test(m[3]) })
  }
  return out
}

/** --pages /clients,/team*: a path matches an item equal to it, starting with it, or the item as a * pattern. */
export function pageFilter(spec) {
  if (!spec) return () => true
  const items = spec.split(',').map((s) => s.trim()).filter(Boolean)
  return (path) =>
    items.some((i) => (i.includes('*') ? new RegExp(`^${i.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(path) : path === i || path.startsWith(i.endsWith('/') ? i : `${i}/`) || (i !== '/' && path.startsWith(i))))
}

/**
 * The views to shoot: each page as each person who can open it (as App.tsx decides: role pages, pageOpens of
 * app/rights.ts for staff roles, a portal page for its account kind, public pages and the sign-in screen signed out).
 * people: Map of viewer → cookie ('admin', 'manager', each role, 'account:<kind>', 'visitor'); ids: viewer → table → the
 * id of a row that person sees, for '/<table>/:id' pages.
 */
export function planViews({ pages, people, roles = {}, ids = {}, only }) {
  const views = []
  const skipped = []
  const opens = (role, path) => {
    if (role === 'admin' || role === 'manager') return true
    const table = path.split('/')[1]
    const r = roles[role] ?? {}
    return !table || table === 'account' || !!(r[table] ?? r['*'])
  }
  /** The page's URL for this viewer, or what it needs that try does not have. */
  const fill = (path, viewer) => {
    let missing = null
    const url = path.replace(/\/:(\w+)/g, (all, name, at) => {
      const table = path.slice(0, at).split('/').pop()
      // A staff role sees the rows manager A made only when it sees every row of the table.
      const of = viewer === 'admin' || viewer === 'manager' || (roles[viewer]?.[table] ?? roles[viewer]?.['*'])?.rows === 'all' ? ids.staff : ids[viewer]
      if (name === 'id' && of?.[table] != null) return `/${of[table]}`
      missing ??= name === 'id' ? `a row of ${table} that ${viewer} sees` : `:${name}, which try does not have`
      return all
    })
    return missing ? { missing } : { url }
  }
  const signIn = { path: '/', label: '/ (signed out)', viewers: ['visitor'] }
  for (const p of [signIn, ...pages]) {
    const label = p.label ?? p.path
    if (!only(p.path) && !only(label)) continue
    let viewers
    if (p.viewers) viewers = p.viewers
    else if (p.public) viewers = ['visitor']
    else if (p.portal) viewers = [...people.keys()].filter((v) => v.startsWith('account:') && p.path.startsWith(`/${v.slice(8)}/`))
    else if (p.role) viewers = people.has(p.role) ? [p.role] : []
    else viewers = [...people.keys()].filter((v) => !v.startsWith('account:') && v !== 'visitor' && opens(v, p.path))
    const needs = []
    for (const viewer of viewers) {
      const at = fill(p.path, viewer)
      if (at.missing) needs.push(`as ${viewer}: needs ${at.missing}`)
      else views.push({ page: label, path: p.path, url: at.url, viewer })
    }
    if (needs.length) skipped.push(`${p.path} (${needs.join('; ')})`)
  }
  return { views, skipped }
}

/**
 * Runs in the page (Runtime.evaluate) after it settled, with the viewport as tall as the page: what is wrong with the
 * layout. Each finding: { what, selector, source, text, detail, fix }.
 */
export function inPage({ phone, max }) {
  const W = document.documentElement.clientWidth
  const KIT = /^app\/ui\/(kit|blocks|icons)\.tsx:/
  const out = []
  const styles = new Map()
  const style = (el) => styles.get(el) ?? styles.set(el, getComputedStyle(el)).get(el)
  const counts = {}
  const marks = (el) => {
    const list = []
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'))
    for (let f = key ? el[key] : null; f; f = f.return) {
      const m = f.memoizedProps && f.memoizedProps['data-cr']
      if (typeof m === 'string' && list[list.length - 1] !== m) list.push(m)
    }
    if (!list.length) for (let e = el.closest('[data-cr]'); e; e = e.parentElement && e.parentElement.closest('[data-cr]')) list.push(e.getAttribute('data-cr'))
    return list
  }
  const selector = (el) => {
    const steps = []
    for (let e = el; e && e !== document.body && e !== document.documentElement && steps.length < 5; e = e.parentElement) {
      if (e.id) {
        steps.unshift(`#${CSS.escape(e.id)}`)
        break
      }
      const cls = [...e.classList].slice(0, 2).map((c) => `.${CSS.escape(c)}`).join('')
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : []
      steps.unshift(`${e.tagName.toLowerCase()}${cls}${same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''}`)
    }
    return steps.join(' > ') || el.tagName.toLowerCase()
  }
  const add = (what, el, detail, fix) => {
    counts[what] = (counts[what] ?? 0) + 1
    if (counts[what] > max) return
    const chain = el ? marks(el) : []
    const site = chain.find((m) => !KIT.test(m)) ?? chain[0] ?? null
    out.push({ what, selector: el ? selector(el) : 'html', source: site, ...(chain[0] && KIT.test(chain[0]) ? { kit: chain[0] } : {}), text: el ? (el.textContent || el.getAttribute('aria-label') || el.getAttribute('value') || '').replace(/\s+/g, ' ').trim().slice(0, 60) : '', detail, fix })
  }
  const px = (n) => `${Math.round(n)}px`
  const shown = (el) => {
    const s = style(el)
    if (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse') return false
    const r = el.getBoundingClientRect()
    return r.width > 1 && r.height > 1
  }
  const clips = (s) => s.overflowX !== 'visible'
  const all = [...document.body.querySelectorAll('*')].filter((el) => !['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'BR', 'OPTION'].includes(el.tagName) && !(el.closest('svg') && el.tagName.toLowerCase() !== 'svg')).slice(0, 6000)
  const visible = all.filter((el) => shown(el) && !el.closest('[aria-hidden="true"]'))
  const rects = new Map(visible.map((el) => [el, el.getBoundingClientRect()]))

  // 1. The page scrolls sideways.
  const wide = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)
  if (wide > W + 1) add('sideways-scroll', null, `the page is ${px(wide)} wide in a ${px(W)} window, so it scrolls sideways`, 'find the element below that sticks out past the right edge; let it shrink (min-width: 0, max-width: 100%, flex-wrap) or give a wide table its own overflow-x: auto wrapper')

  // 2. Elements past the right edge of the window, or out of their box (the outermost one of a chain).
  const past = new Set()
  for (const el of visible) {
    const r = rects.get(el)
    if (r.left >= W - 1 || r.right <= W + 1) continue
    let right = r.right
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (clips(style(a))) right = Math.min(right, a.getBoundingClientRect().right)
    if (right > W + 1) past.add(el)
  }
  for (const el of past) if (!past.has(el.parentElement)) add('past-window-edge', el, `ends at ${px(rects.get(el).right)}, past the right edge of the ${px(W)} window`, 'let it shrink or wrap: min-width: 0 on flex and grid children, max-width: 100%, flex-wrap: wrap; a wide table goes in an overflow-x: auto wrapper')
  const outside = new Set()
  for (const el of visible) {
    if (past.has(el)) continue
    const s = style(el)
    if (s.position === 'absolute' || s.position === 'fixed' || s.display === 'contents') continue
    let parent = el.parentElement
    while (parent && style(parent).display === 'contents') parent = parent.parentElement
    if (!parent || parent === document.body || !rects.has(parent)) continue
    const ps = style(parent)
    if (clips(ps) || ps.display === 'inline') continue
    const r = rects.get(el)
    const p = rects.get(parent)
    const over = Math.max(r.right - p.right, p.left - r.left)
    if (over > 2) outside.add(el)
  }
  for (const el of outside) if (!outside.has(el.parentElement)) add('out-of-box', el, `sticks out of its container (${selector(el.parentElement)}) by ${px(Math.max(rects.get(el).right - rects.get(el.parentElement).right, rects.get(el.parentElement).left - rects.get(el).left))}`, 'the content is wider than its box: let it wrap (overflow-wrap: anywhere, flex-wrap), remove the fixed width, or give the box min-width: 0')

  // 3. Controls that overlap each other or are covered by something else.
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const colors = new Map()
  const rgba = (c) => {
    if (!colors.has(c)) {
      canvas.clearRect(0, 0, 1, 1)
      canvas.fillStyle = '#000'
      canvas.fillStyle = c
      canvas.fillRect(0, 0, 1, 1)
      const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data
      colors.set(c, [r, g, b, a / 255])
    }
    return colors.get(c)
  }
  const controls = visible.filter((el) => el.matches('a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="tab"], [role="menuitem"], [tabindex]:not([tabindex="-1"])') && Number(style(el).opacity) > 0.05 && rects.get(el).width > 2 && rects.get(el).height > 2)
  // What a control shows: its box when it has a background or a border, else its text and icons (a link's padding is empty).
  const boxed = (el) => {
    const st = style(el)
    return el.matches('input, select, textarea, img') || rgba(st.backgroundColor)[3] > 0 || parseFloat(st.borderTopWidth) + parseFloat(st.borderLeftWidth) > 0 || st.boxShadow !== 'none'
  }
  const area = (el) => {
    if (boxed(el)) return rects.get(el)
    const range = document.createRange()
    range.selectNodeContents(el)
    const r = range.getBoundingClientRect()
    return r.width > 1 && r.height > 1 ? r : rects.get(el)
  }
  const overlapping = new Set()
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i]
      const b = controls[j]
      if (a.contains(b) || b.contains(a)) continue
      const ra = area(a)
      const rb = area(b)
      const x = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left)
      const y = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top)
      if (x > 2 && y > 2) {
        overlapping.add(a).add(b)
        add('overlap', b, `overlaps ${selector(a)}${a.textContent.trim() ? ` ("${a.textContent.trim().slice(0, 30)}")` : ''} by ${px(x)} × ${px(y)}`, 'give the controls their own space (gap, flex-wrap) instead of fixed positions or negative margins')
      }
    }
  }
  for (const el of controls) {
    if (overlapping.has(el)) continue
    const r = area(el)
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    if (x < 0 || y < 0 || x >= W || y >= window.innerHeight) continue
    const hit = document.elementFromPoint(x, y)
    if (!hit || el.contains(hit) || hit.contains(el) || (el.labels && [...el.labels].some((l) => l.contains(hit)))) continue
    add('covered', el, `${selector(hit)} lies over its middle, so a click there does not reach it`, 'move the covering element (z-index, position) or give the control its own space')
  }

  // 4. Text cut off by its box (overflow hidden without an ellipsis).
  for (const el of visible) {
    const s = style(el)
    if (!(s.overflowX === 'hidden' || s.overflowX === 'clip') || s.textOverflow === 'ellipsis' || el.matches('input, textarea, select')) continue
    if (el.clientWidth <= 2 || el.scrollWidth <= el.clientWidth + 1 || !(el.textContent || '').trim()) continue
    add('clipped-text', el, `its text needs ${px(el.scrollWidth)} but the box is ${px(el.clientWidth)} with overflow hidden`, 'let the text wrap (remove white-space: nowrap or the fixed width) or end it with text-overflow: ellipsis and the full text in title')
  }

  // 5. Touch targets under 24 × 24 px on a phone, unless nothing else is within the 24 px around them (WCAG 2.5.8).
  if (phone) {
    for (const el of controls) {
      const r = rects.get(el)
      if (r.width >= 24 && r.height >= 24) continue
      if (el.tagName === 'A' && style(el).display === 'inline' && [...el.parentElement.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      const near = controls.some((o) => o !== el && !o.contains(el) && !el.contains(o) && rects.get(o).left < cx + 12 && rects.get(o).right > cx - 12 && rects.get(o).top < cy + 12 && rects.get(o).bottom > cy - 12)
      if (near) add('small-target', el, `${px(r.width)} × ${px(r.height)} on a phone, with another control within 12px`, 'make it at least 24 × 24 px (padding, min-height) or move the neighbours away')
    }
  }

  // 6. On a phone, a control in a table row past the right edge: it is reached only by scrolling the table sideways, away
  // from the row's name (people then press it on the wrong row).
  if (phone) {
    for (const el of controls) {
      if (!el.closest('table')) continue
      const r = rects.get(el)
      if (r.right <= W + 1 && r.left >= -1) continue
      add('action-off-screen', el, `a control of a table row ends at ${px(r.right)}, past the ${px(W)} screen; it is reached only by scrolling the table sideways, away from the row's name`, "use the kit's Table (on a phone each row is a card), or put the row's actions in its first column")
    }
  }

  // 7. Text contrast below WCAG AA (4.5:1, large text 3:1), from the rendered colours.
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1)
  const lum = (c) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const hex = (c) => `#${c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`
  const pairs = new Map()
  for (const el of visible) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue
    if (el.closest('[disabled], [aria-disabled="true"]') || el.matches(':disabled')) continue
    const layers = []
    let faded = false
    let image = false
    for (let a = el; a; a = a.parentElement) {
      const s = style(a)
      if (Number(s.opacity) < 1) faded = true
      if (s.backgroundImage !== 'none') image = true
      const bg = rgba(s.backgroundColor)
      if (bg[3] > 0) layers.push(bg)
      if (bg[3] >= 1 || image) break
    }
    if (faded || image) continue
    let bg = [255, 255, 255, 1]
    for (const layer of layers.reverse()) bg = over(layer, bg)
    const s = style(el)
    if (rgba(s.color)[3] === 0) continue
    const fg = over(rgba(s.color), bg)
    const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05)
    const size = parseFloat(s.fontSize)
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700)
    const need = large ? 3 : 4.5
    if (ratio >= need - 0.01) continue
    const key = `${hex(fg)}/${hex(bg)}/${need}`
    if (pairs.has(key)) {
      pairs.get(key).n++
      continue
    }
    pairs.set(key, { el, ratio, need, fg: hex(fg), bg: hex(bg), n: 1 })
  }
  for (const p of pairs.values()) add('low-contrast', p.el, `text ${p.fg} on ${p.bg} has contrast ${p.ratio.toFixed(2)}:1, AA needs ${p.need}:1${p.n > 1 ? ` (${p.n} elements with these colours)` : ''}`, 'use the theme colours (var(--text), var(--text-muted) on var(--surface)) instead of a fixed colour, or a darker or lighter shade; crmrails check warns on theme contrast')
  for (const [what, n] of Object.entries(counts)) if (n > max) out.push({ what, selector: '', source: null, text: '', detail: `${n - max} more of this kind on the page`, fix: '' })
  return out
}

/** Shoot one view at one viewport in a fresh tab; returns { file, findings, height, cut }. */
async function shoot(cdp, contextId, view, vp, { base, dir, file, locale, max }) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId })
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
  const s = (method, params) => cdp.send(method, params, sessionId)
  const findings = []
  const inflight = new Set()
  let lastNet = Date.now()
  let loaded = null
  const loadedOnce = new Promise((r) => (loaded = r))
  const sameOrigin = (url) => url.startsWith(base)
  const listener = (msg) => {
    if (msg.sessionId !== sessionId) return
    const p = msg.params
    if (msg.method === 'Page.loadEventFired') loaded()
    else if (msg.method === 'Network.requestWillBeSent') {
      if (!p.request.url.startsWith('data:')) inflight.add(p.requestId)
      lastNet = Date.now()
    } else if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') {
      inflight.delete(p.requestId)
      lastNet = Date.now()
      if (msg.method === 'Network.loadingFailed' && !p.canceled && p.errorText !== 'net::ERR_ABORTED') findings.push({ what: 'failed-request', url: p.requestId, detail: p.errorText })
    } else if (msg.method === 'Network.responseReceived') {
      const st = p.response.status
      // 401 and 403: the page asked for data this person may not have; the rights hold, the page should not ask.
      if (st >= 400) findings.push({ what: (st === 401 || st === 403) && sameOrigin(p.response.url) ? 'refused-request' : 'failed-request', url: p.response.url, detail: `answered ${st}`, external: !sameOrigin(p.response.url) })
    } else if (msg.method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) {
      const text = p.args.map((a) => a.value ?? a.description ?? '').join(' ')
      const at = p.stackTrace?.callFrames?.[0]
      findings.push({ what: 'console-error', detail: text.slice(0, 400), at: at ? `${at.url.replace(base, '')}:${at.lineNumber + 1}` : undefined })
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails
      findings.push({ what: 'console-error', detail: String(d.exception?.description ?? d.text).split('\n').slice(0, 3).join(' | ').slice(0, 400) })
    } else if (msg.method === 'Log.entryAdded' && p.entry.level === 'error' && p.entry.source !== 'network') findings.push({ what: 'console-error', detail: p.entry.text.slice(0, 400) })
  }
  // Failed loads carry a requestId; the URL comes from requestWillBeSent.
  const urls = new Map()
  const urlOf = (msg) => {
    if (msg.sessionId === sessionId && msg.method === 'Network.requestWillBeSent') urls.set(msg.params.requestId, msg.params.request.url)
  }
  cdp.on(urlOf)
  cdp.on(listener)
  try {
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable'].map((m) => s(m)))
    const metrics = (height) => s('Emulation.setDeviceMetricsOverride', { width: vp.width, height, deviceScaleFactor: vp.scale, mobile: vp.mobile, screenWidth: vp.width, screenHeight: vp.height })
    await metrics(vp.height)
    if (vp.mobile) await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: vp.dark ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] })
    await s('Emulation.setLocaleOverride', { locale }).catch(() => {})
    await s('Page.addScriptToEvaluateOnNewDocument', { source: `try { localStorage.setItem('crmrails-mode', '${vp.dark ? 'dark' : 'light'}') } catch {}` })
    await s('Page.navigate', { url: base + '/#' + view.url })
    await Promise.race([loadedOnce, new Promise((r) => setTimeout(r, 20_000))])
    // Settled: no request for 500 ms (10 s at most), fonts loaded, two frames drawn.
    for (const end = Date.now() + 10_000; Date.now() < end && (inflight.size || Date.now() - lastNet < 500); ) await new Promise((r) => setTimeout(r, 50))
    const evaluate = async (expression) => {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }
    const frames = 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))'
    await evaluate(`(async () => { await document.fonts.ready; const s = document.createElement('style'); s.textContent = '[data-crmrails-inspector] { display: none !important } *, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important }'; document.head.append(s); document.activeElement?.blur?.(); return ${frames} })()`)
    const full = await evaluate('Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)')
    const height = Math.min(Math.max(full, vp.height), MAX_HEIGHT)
    if (height > vp.height) {
      await metrics(height)
      await evaluate(frames)
    }
    for (const f of await evaluate(`(${inPage})(${JSON.stringify({ phone: vp.mobile, max })})`)) findings.push(f)
    const shot = await s('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(dir, file), Buffer.from(shot.data, 'base64'))
    for (const f of findings) if (f.what === 'failed-request' && !f.url?.includes('://')) f.url = urls.get(f.url) ?? f.url
    for (const f of findings) if (f.what === 'failed-request' && f.external === undefined) f.external = !sameOrigin(f.url ?? '')
    return { findings, height, cut: full > MAX_HEIGHT }
  } finally {
    cdp.off(listener)
    cdp.off(urlOf)
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
  }
}

const FIX = {
  'console-error': 'the page logged an error: fix the code at the place the message names (a React warning names the component)',
  'failed-request': 'a request the page made failed: fix the route or the URL the page builds (the server log of try names a 500)',
  'refused-request': 'the page asks for data this person may not read: leave that part out for them (a select of a table their role cannot read), or, only after the user says yes, give the role read in app/rights.ts',
}

/**
 * Shoot every view; answers { problems (errors, short), findings (all, as printed), dir, did, skipped }.
 * people: Map viewer → cookie string ('' for visitors).
 */
export async function runVisual({ root, base, people, roles, ids, pages: only, lang = 'en', locale = 'en-US' }) {
  const found = findBrowser()
  if (found.none) return { skipped: found.none }
  const all = planViews({ pages: readPages(root), people, roles, ids, only: pageFilter(only) })
  const views = all.views.slice(0, MAX_VIEWS)
  const left = all.views.length - views.length
  if (!views.length) return { skipped: only ? `no page matches --pages ${only}` : 'app/ui/pages.ts lists no pages' }
  const run = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const rel = `.crmrails/visual/${run}`
  const dir = join(root, rel)
  mkdirSync(dir, { recursive: true })
  const runsDir = join(root, '.crmrails', 'visual')
  for (const old of readdirSync(runsDir).sort().reverse().slice(KEEP_RUNS)) rmSync(join(runsDir, old), { recursive: true, force: true })

  const cdp = launch(found.path, { lang, locale })
  // A browser that does not start is like none: a note, and try passes.
  let version
  try {
    version = await Promise.race([cdp.send('Browser.getVersion'), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 30 s')), 30_000))])
  } catch (e) {
    await cdp.close()
    rmSync(dir, { recursive: true, force: true })
    return { skipped: `the browser ${found.path} did not start (${e.message.slice(0, 200)}); set CRMRAILS_BROWSER to another Chrome` }
  }
  const shots = []
  const problems = []
  try {
    for (const t of (await cdp.send('Target.getTargets')).targetInfos) if (t.type === 'page') await cdp.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {})
    // A browser context (cookies, localStorage) per person and colour mode: the mode is kept in localStorage.
    const contexts = new Map()
    const contextOf = async (viewer, dark) => {
      const key = `${viewer} ${dark}`
      if (!contexts.has(key)) {
        contexts.set(key, (async () => {
          const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true })
          const cookie = people.get(viewer)
          if (cookie) {
            const at = cookie.indexOf('=')
            await cdp.send('Storage.setCookies', { browserContextId, cookies: [{ name: cookie.slice(0, at), value: cookie.slice(at + 1), url: base, httpOnly: true, sameSite: 'Lax' }] })
          }
          return browserContextId
        })())
      }
      return contexts.get(key)
    }
    const slug = (v) => (v.url === '/' ? 'home' : v.url.slice(1).replace(/[^\w-]+/g, '-')) + (v.page.endsWith('(signed out)') ? '-signed-out' : '')
    const jobs = views.flatMap((v) => VIEWPORTS.map((vp) => ({ v, vp, file: `${slug(v)}.${v.viewer.replace(':', '-')}.${vp.name}.png` })))
    let next = 0
    const worker = async () => {
      while (next < jobs.length) {
        const { v, vp, file } = jobs[next++]
        const entry = { page: v.page, url: `/#${v.url}`, role: v.viewer, viewport: vp.name, size: `${vp.width}x${vp.height}${vp.scale > 1 ? `@${vp.scale}x` : ''}`, file: `${rel}/${file}`, findings: [] }
        try {
          const r = await shoot(cdp, await contextOf(v.viewer, vp.dark), v, vp, { base, dir, file, locale, max: 5 })
          entry.height = r.height
          if (r.cut) entry.note = `the page is taller than ${MAX_HEIGHT}px; the screenshot stops there`
          for (const f of r.findings) {
            const what = f.what !== 'console-error' && f.external ? 'external-request-failed' : f.what
            entry.findings.push({
              page: v.page,
              role: v.viewer,
              viewport: vp.name,
              severity: ERRORS.has(what) ? 'error' : 'warning',
              what,
              ...(f.selector !== undefined ? { selector: f.selector } : {}),
              ...(f.source ? { source: f.source } : {}),
              ...(f.kit ? { kit: f.kit } : {}),
              ...(f.text ? { text: f.text } : {}),
              ...(f.url ? { url: f.url.replace(base, '') } : {}),
              ...(f.at ? { at: f.at } : {}),
              detail: f.detail,
              fix: f.fix ?? (what === 'external-request-failed' ? 'a file from another site did not load (fonts, images); check the address or keep the file in the app' : FIX[what] ?? ''),
              screenshot: entry.file,
            })
          }
        } catch (e) {
          entry.error = e.message
          problems.push(`${v.page} as ${v.viewer} (${vp.name}): not shot, ${e.message}`)
          rmSync(join(dir, file), { force: true })
        }
        shots.push(entry)
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker))
    const order = (e) => views.findIndex((v) => v.page === e.page && v.viewer === e.role) * 10 + VIEWPORTS.findIndex((vp) => vp.name === e.viewport)
    shots.sort((a, b) => order(a) - order(b))
    // The same finding as another person on the same page and viewport is printed once, with every role.
    const seen = new Map()
    const findings = []
    for (const f of shots.flatMap((s) => s.findings)) {
      // A file of another site that did not load (fonts offline) is printed once for the whole run.
      const key = JSON.stringify(f.what === 'external-request-failed' ? [f.what, f.url] : [f.page, f.viewport, f.what, f.selector, f.detail, f.url])
      if (seen.has(key)) {
        const first = seen.get(key)
        first.roles = [...new Set([...(first.roles ?? [first.role]), f.role])]
        continue
      }
      seen.set(key, f)
      findings.push(f)
    }
    findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1))
    const skipped = [...all.skipped, ...(left > 0 ? [`${left} more page views (at most ${MAX_VIEWS} a run; pick with --pages)`] : [])]
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ at: new Date().toISOString(), app: base, browser: `${version.product} (${found.path})`, viewports: VIEWPORTS, skipped, shots }, null, 2) + '\n')
    for (const f of findings.filter((f) => f.severity === 'error')) problems.push(`${f.what} on ${f.page} as ${f.role} (${f.viewport}): ${f.detail}${f.url ? ` ${f.url}` : ''}`)
    const viewers = [...new Set(views.map((v) => v.viewer))]
    const pagesShot = new Set(views.map((v) => v.page)).size
    const warnings = findings.filter((f) => f.severity === 'warning').length
    return {
      problems,
      findings,
      dir: rel,
      skipped,
      did: `${pagesShot} page${pagesShot === 1 ? '' : 's'} as ${viewers.join(', ')}: ${shots.filter((s) => !s.error).length} screenshots (desktop 1440x900, phone 390x844, dark) in ${rel}/ (index.json); ${warnings} warning${warnings === 1 ? '' : 's'}`,
    }
  } finally {
    await cdp.close()
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true })
  }
}
