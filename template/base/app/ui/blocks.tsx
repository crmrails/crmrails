// Parts of the crmrails theme that pages use besides the kit: page header, empty state, alerts, toasts, dialogs, menus,
// avatars, the brand tile, public header and cabinet nav, slot picker. Styles: app/ui/crmrails.css (cr- classes).
// app/ui/kit.tsx re-exports everything here, so pages import from '../kit'.
import { useEffect, useRef, useState, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { t } from '../i18n'
import { BRAND } from './brand'
import { Icon, type IconName } from './icons'

export { Icon, type IconName } from './icons'

/** Colours of a Badge: system states (good, warn, bad, info), accent (for "yours"), and the workflow stages. */
export type Tone = 'neutral' | 'good' | 'warn' | 'bad' | 'info' | 'accent' | 'gray' | 'blue' | 'violet' | 'amber' | 'teal' | 'green' | 'red'

const DONE = /^(done|won|paid|closed|complete|completed|approved|confirmed|resolved|delivered|accepted|active|returned|finished|signed)$/i
const FAILED = /^(lost|cancel+ed|rejected|failed|declined|lapsed|overdue|refused|expired|void|archived|blocked)$/i
const STAGES = ['blue', 'violet', 'amber', 'teal'] as const

/**
 * The stage colour of a status value, in the field's order: the first value gray, a finished one (done, won, paid) green,
 * a failed one (lost, cancelled) red, the rest blue, violet, amber, teal. <Badge tone={stageTone(r.stage, DEAL_STAGE)}>
 */
export function stageTone(value: string | null | undefined, values: readonly string[] = []): Tone {
  if (!value) return 'gray'
  if (DONE.test(value)) return 'green'
  if (FAILED.test(value)) return 'red'
  const at = values.indexOf(value)
  if (at <= 0) return 'gray'
  return STAGES[(at - 1) % STAGES.length]
}

/**
 * A stored value (a status, an enum value, a role) as people read it: its translation in app/locales, else the code in
 * plain words ('no_show' → 'No show'), with a capital first letter. <Badge>{valueLabel(r.status)}</Badge>
 */
export function valueLabel(value: string | null | undefined): string {
  if (!value) return ''
  const text = t(value)
  const plain = text === value ? value.replace(/[_-]+/g, ' ').trim() : text
  return plain.charAt(0).toLocaleUpperCase() + plain.slice(1)
}

const PATH_ICONS: [RegExp, IconName][] = [
  [/^\/$/, 'house'],
  [/team|staff|user|employee/, 'users'],
  [/contact|client|customer|people|person|member|resident|patient|student|guest|tenant|dealer|lead/, 'users'],
  [/compan|organi|account|vendor|supplier|partner/, 'building-2'],
  [/deal|opportunit|project|job/, 'briefcase'],
  [/task|todo|checklist/, 'clipboard-list'],
  [/calendar|booking|appointment|schedule|class|session|event|visit|reservation|shift/, 'calendar'],
  [/invoice|order|receipt|quote|estimate/, 'receipt'],
  [/payment|charge|fee|subscription|billing|transaction/, 'banknote'],
  [/report|stat|analytic|dashboard/, 'chart-column'],
  [/product|item|stock|inventor|tool|asset|car|vehicle|equipment|part|catalog|warehouse/, 'package'],
  [/request|ticket|issue|repair|work|service|maintenance/, 'wrench'],
  [/form|inbox|message|enquir|inquir|submission/, 'inbox'],
  [/book|librar|course|lesson/, 'book-open'],
  [/activity|history|log|audit|webhook|hook/, 'history'],
  [/task/, 'clipboard-list'],
]

/** The navigation icon of a page path when its Page has none: '/contacts' → users, '/invoices' → receipt. */
export function iconFor(path: string): IconName {
  const p = path.toLowerCase()
  return PATH_ICONS.find(([re]) => re.test(p))?.[1] ?? 'folder'
}

/** The app's name (crmrails theme --name), or t('CRM'). */
export const appName = () => BRAND.name ?? t('CRM')

/** The owner's logo, or the first letter of the app's name on an accent tile. */
export function Logo({ large = false }: { large?: boolean }) {
  const name = appName()
  if (BRAND.logo) return <img className={`cr-logo${large ? ' cr-logo--lg' : ''}`} src={BRAND.logo} alt="" />
  return (
    <span className={`cr-logo${large ? ' cr-logo--lg' : ''}`} aria-hidden="true">
      {name.trim().charAt(0).toUpperCase()}
    </span>
  )
}

/** Logo and name, as the sidebar and public pages show them. */
export function Brand({ href }: { href?: string }) {
  const inner = (
    <>
      <Logo />
      <span>{appName()}</span>
    </>
  )
  return href ? (
    <a className="cr-brand" href={href}>
      {inner}
    </a>
  ) : (
    <div className="cr-brand">{inner}</div>
  )
}

/**
 * The title row of a page: name, a count, a line under it, actions on the right, a back link above.
 *   <PageHeader title={t('Contacts')} count={rows.data?.total} actions={<Button icon="plus">{t('New record')}</Button>} />
 */
export function PageHeader({ title, count, description, actions, back, badge }: { title: ReactNode; count?: number; description?: ReactNode; actions?: ReactNode; back?: { href: string; label: string }; badge?: ReactNode }) {
  return (
    <div className="cr-stack" style={{ gap: 'var(--space-2)' }}>
      {back && (
        <nav className="cr-crumbs" aria-label={t('Breadcrumb')}>
          <a href={back.href}>{back.label}</a>
          <Icon name="chevron-right" size={14} />
        </nav>
      )}
      <header className="cr-pagehead">
        <div>
          <div className="cr-pagehead__title">
            <h1 className="cr-h1">{title}</h1>
            {count !== undefined && <span className="cr-count">{count}</span>}
            {badge}
          </div>
          {description && <p>{description}</p>}
        </div>
        {actions && <div className="cr-pagehead__actions">{actions}</div>}
      </header>
    </div>
  )
}

/** Nothing to show: why it is empty and what to do, with at most two actions. */
export function EmptyState({ icon = 'inbox', title, children, actions }: { icon?: IconName; title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="cr-empty">
      <div className="cr-empty__icon">
        <Icon name={icon} size={20} />
      </div>
      <h3 className="cr-h3">{title}</h3>
      {children && <p>{children}</p>}
      {actions && <div className="cr-actions" style={{ marginTop: 'var(--space-2)' }}>{actions}</div>}
    </div>
  )
}

const ALERT_ICON: Record<'info' | 'warn' | 'good' | 'bad', IconName> = { info: 'info', warn: 'triangle-alert', good: 'circle-check', bad: 'circle-alert' }

/** A message in the page that stays until fixed: what happened, then what to do. */
export function Alert({ tone = 'info', title, children, action }: { tone?: 'info' | 'warn' | 'good' | 'bad'; title: ReactNode; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className={`cr-alert cr-alert--${tone}`} role={tone === 'bad' ? 'alert' : 'status'}>
      <Icon name={ALERT_ICON[tone]} />
      <div>
        <div className="cr-alert__title">{title}</div>
        {children && <div className="cr-alert__text">{children}</div>}
      </div>
      {action ?? <span />}
    </div>
  )
}

/** A 14px spinner (buttons show it while busy). */
export const Spinner = () => <span className="cr-spinner" aria-hidden="true" />

/** A grey bar that stands in for text while it loads. */
export const Skeleton = ({ width = '60%' }: { width?: string | number }) => <span className="cr-skel" style={{ width }} />

/** Initials on a circle. */
export function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('')
  return (
    <span className={`cr-avatar${size === 'md' ? '' : ` cr-avatar--${size}`}`} aria-hidden="true">
      {initials || '?'}
    </span>
  )
}

/** A multi-line text input. */
export function Textarea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`cr-textarea ${props.className ?? ''}`} />
}

/** The search box of a list page: an input with a search icon. */
export function SearchInput({ value, onChange, placeholder, label }: { value: string; onChange: (e: { target: { value: string } }) => void; placeholder?: string; label?: string }) {
  return (
    <div className="cr-affix">
      <Icon name="search" />
      <input type="search" className="cr-input cr-input--sm" value={value} onChange={onChange} placeholder={placeholder ?? t('Search')} aria-label={label ?? placeholder ?? t('Search')} />
    </div>
  )
}

// ---- toasts: toast(t('Saved')) anywhere; <Toasts /> is in the app shell ----
type ToastItem = { id: number; text: string; bad: boolean; action?: { label: string; run: () => void } }
let toasts: ToastItem[] = []
let nextToast = 1
const listeners = new Set<(items: ToastItem[]) => void>()
const publish = () => listeners.forEach((l) => l(toasts))
const dismiss = (id: number) => {
  toasts = toasts.filter((x) => x.id !== id)
  publish()
}

/** A short message bottom-right after an action: 5 s, 8 s with an action; errors stay until closed. */
export function toast(text: string, opts: { bad?: boolean; action?: { label: string; run: () => void } } = {}) {
  const item = { id: nextToast++, text, bad: !!opts.bad, action: opts.action }
  toasts = [...toasts, item].slice(-4)
  publish()
  if (!item.bad) setTimeout(() => dismiss(item.id), item.action ? 8000 : 5000)
}

export function Toasts() {
  const [items, setItems] = useState(toasts)
  useEffect(() => {
    listeners.add(setItems)
    return () => void listeners.delete(setItems)
  }, [])
  if (!items.length) return null
  return (
    <div className="cr-toasts">
      {items.map((i) => (
        <div key={i.id} className={`cr-toast${i.bad ? ' cr-toast--bad' : ''}`} role={i.bad ? 'alert' : 'status'}>
          <Icon name={i.bad ? 'circle-alert' : 'circle-check'} />
          <span className="cr-toast__msg">{i.text}</span>
          {i.action && (
            <button
              type="button"
              className="cr-btn cr-btn--ghost cr-btn--sm"
              onClick={() => {
                i.action!.run()
                dismiss(i.id)
              }}
            >
              {i.action.label}
            </button>
          )}
          <button type="button" className="cr-btn cr-btn--ghost cr-btn--icon cr-btn--sm" aria-label={t('Close')} onClick={() => dismiss(i.id)}>
            <Icon name="x" />
          </button>
        </div>
      ))}
    </div>
  )
}

/**
 * A modal dialog (the browser's <dialog>: Esc closes it, focus stays inside).
 *   <Dialog open={open} title={t('Delete this record?')} onClose={() => setOpen(false)} actions={...}>{t('It cannot be restored.')}</Dialog>
 */
export function Dialog({ open, title, children, actions, onClose, danger = false }: { open: boolean; title: string; children?: ReactNode; actions?: ReactNode; onClose: () => void; danger?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) d.showModal?.()
    if (!open && d.open) d.close()
  }, [open])
  return (
    <dialog ref={ref} className="cr-dialog" role={danger ? 'alertdialog' : 'dialog'} aria-label={title} onClose={onClose} onCancel={onClose}>
      <div className="cr-dialog__body">
        {danger && (
          <div className="cr-dialog__icon">
            <Icon name="triangle-alert" />
          </div>
        )}
        <h2>{title}</h2>
        {children && <div className="cr-muted">{children}</div>}
      </div>
      {actions && <div className="cr-dialog__foot">{actions}</div>}
    </dialog>
  )
}

/**
 * A form that opens where the person is: right under the page header, scrolled into view, its first field focused; Esc or
 * the close button closes it. {adding && <FormCard title={newTitle} onClose={() => setAdding(false)}><form …/></FormCard>}
 */
export function FormCard({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.scrollIntoView?.({ block: 'nearest' })
    el.querySelector<HTMLElement>('input:not([type="hidden"]):not([type="checkbox"]), select, textarea')?.focus({ preventScroll: true })
  }, [])
  return (
    <section ref={ref} id="new" className="cr-card cr-formcard" aria-label={title} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header className="cr-card__head">
        <h2 className="cr-h2">{title}</h2>
        <div className="cr-actions">
          <button type="button" className="cr-btn cr-btn--ghost cr-btn--icon cr-btn--sm" aria-label={t('Close')} onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
      </header>
      <div className="cr-card__body">{children}</div>
    </section>
  )
}

/**
 * The line over a filtered list: which filters are on and a button that clears them, so rows never seem to vanish.
 *   <FiltersOn names={filtersOn} onReset={() => setFilter(noFilter)} />   (filtersOn: the labels of the filters that are set)
 */
export function FiltersOn({ names, onReset }: { names: string[]; onReset: () => void }) {
  if (!names.length) return null
  return (
    <div className="cr-filters-on" role="status">
      <Icon name="list-filter" />
      <span>{t('Filtered by: {names}', { names: names.join(', ') })}</span>
      <button type="button" className="cr-btn cr-btn--ghost cr-btn--sm" onClick={onReset}>
        {t('Reset filters')}
      </button>
    </div>
  )
}

/**
 * A button that asks first, for what cannot be undone: the question names the object, the confirm button repeats the verb.
 *   <ConfirmButton title={t('Delete this record?')} confirm={t('Delete')} onConfirm={() => remove.run()}>{t('Delete')}</ConfirmButton>
 */
export function ConfirmButton({ title, text, confirm, onConfirm, children, disabled, small = false }: { title: string; text?: string; confirm: string; onConfirm: () => void; children: ReactNode; disabled?: boolean; small?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className={`cr-btn${small ? ' cr-btn--sm' : ''}`} disabled={disabled} onClick={() => setOpen(true)}>
        {children}
      </button>
      <Dialog
        open={open}
        danger
        title={title}
        onClose={() => setOpen(false)}
        actions={
          <>
            <button type="button" className="cr-btn cr-btn--ghost" autoFocus onClick={() => setOpen(false)}>
              {t('Cancel')}
            </button>
            <button
              type="button"
              className="cr-btn cr-btn--danger"
              onClick={() => {
                setOpen(false)
                onConfirm()
              }}
            >
              {confirm}
            </button>
          </>
        }
      >
        {text ?? t('This cannot be undone.')}
      </Dialog>
    </>
  )
}

/** A button that opens a small menu; it closes on a click outside or Esc. */
export function Menu({ button, label, children }: { button: ReactNode; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const out = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    document.addEventListener('mousedown', out)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('mousedown', out)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return (
    <div className="cr-menu-wrap" ref={ref}>
      <button type="button" className="cr-usermenu" aria-haspopup="menu" aria-expanded={open} aria-label={label} onClick={() => setOpen(!open)}>
        {button}
      </button>
      {open && (
        <div className="cr-menu" role="menu" onClick={(e) => (e.target as HTMLElement).closest('a,[data-close]') && setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  )
}

// ---- light / dark: the app's mode is data-theme on <html> (crmrails theme --mode); each person may override it ----
export type Mode = 'light' | 'dark' | 'auto'
const MODE_KEY = 'crmrails-mode'
/** The mode written by crmrails theme, before a person's own choice. */
const appMode = (typeof document === 'undefined' ? 'auto' : (document.documentElement.dataset.appTheme ?? document.documentElement.dataset.theme ?? 'auto')) as Mode

/** Apply the person's saved choice (main.tsx calls it before the first render). */
export function applySavedMode() {
  const saved = localStorage.getItem(MODE_KEY) as Mode | null
  document.documentElement.dataset.appTheme = appMode
  document.documentElement.dataset.theme = saved ?? appMode
}

/** The current mode and a setter that remembers the choice in this browser. */
export function useMode(): [Mode, (m: Mode) => void] {
  const [mode, setMode] = useState<Mode>((document.documentElement.dataset.theme as Mode) ?? 'auto')
  return [
    mode,
    (m) => {
      localStorage.setItem(MODE_KEY, m)
      document.documentElement.dataset.theme = m
      setMode(m)
    },
  ]
}

/** Light / Dark / Auto as a segmented control (the user menu has it). */
export function ModeSwitch() {
  const [mode, setMode] = useMode()
  const options: { value: Mode; label: string; icon: IconName }[] = [
    { value: 'light', label: t('Light'), icon: 'sun' },
    { value: 'dark', label: t('Dark'), icon: 'moon' },
    { value: 'auto', label: t('Auto'), icon: 'monitor' },
  ]
  return (
    <div className="cr-views" role="group" aria-label={t('Theme')}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={mode === o.value} onClick={() => setMode(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** The header of public pages and cabinets: the owner's logo and name, links, and what goes on the right. */
export function PublicHeader({ links = [], end }: { links?: { href: string; label: string; current?: boolean }[]; end?: ReactNode }) {
  return (
    <header className="cr-pubhead">
      <Brand />
      {links.length > 0 && (
        <nav>
          {links.map((l) => (
            <a key={l.href} href={l.href} aria-current={l.current ? 'page' : undefined}>
              {l.label}
            </a>
          ))}
        </nav>
      )}
      {end && <div className="cr-pubhead__end">{end}</div>}
    </header>
  )
}

/** The sections of a cabinet for outside accounts, as tabs under the public header. */
export function CabinetNav({ links }: { links: { href: string; label: string; current?: boolean; icon?: IconName }[] }) {
  return (
    <nav className="cr-cabnav" aria-label={t('Sections')}>
      {links.map((l) => (
        <a key={l.href} href={l.href} aria-current={l.current ? 'page' : undefined}>
          {l.icon && <Icon name={l.icon} />}
          {l.label}
        </a>
      ))}
    </nav>
  )
}

/** Free times as 40px buttons; taken ones struck through. <SlotPicker slots={...} value={picked} onPick={setPicked} /> */
export function SlotPicker({ slots, value, onPick }: { slots: { value: string; label: string; disabled?: boolean }[]; value: string | null; onPick: (value: string) => void }) {
  return (
    <div className="cr-slots" role="group" aria-label={t('Times')}>
      {slots.map((s) => (
        <button key={s.value} type="button" className="cr-slot" disabled={s.disabled} aria-pressed={value === s.value} onClick={() => onPick(s.value)}>
          {s.label}
        </button>
      ))}
    </div>
  )
}

/** A number with its label (a total on a record or report page). */
export function Stat({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="cr-stat">
      <span className="cr-caption">{label}</span>
      <span className="cr-stat__value">{value}</span>
      {children}
    </div>
  )
}

/**
 * A card of the home page: a title and a few numbers, each a link to the list behind it (bad: in red, like overdue ones).
 *   <SummaryCard title={title} icon="receipt" items={[{ label, value: money(cents), href: '#/invoices' }]} />
 * A value of undefined is still loading (a grey bar); null is not shown to this person (a dash).
 */
export function SummaryCard({ title, icon, items, error }: { title: string; icon?: IconName; items: { label: string; value: ReactNode; href?: string; bad?: boolean }[]; error?: string | null }) {
  return (
    <section className="cr-card cr-summary" aria-label={title}>
      <header className="cr-card__head">
        <h2 className="cr-h2">
          {icon && <Icon name={icon} />}
          {title}
        </h2>
      </header>
      <div className="cr-card__body cr-summary__items">
        {error ? (
          <p className="cr-error">{error}</p>
        ) : (
          items.map((i) => {
            const inner = (
              <>
                <span className="cr-caption">{i.label}</span>
                <span className={i.bad ? 'cr-stat__value cr-summary__bad' : 'cr-stat__value'}>{i.value === undefined ? <Skeleton width="3em" /> : i.value === null ? '—' : i.value}</span>
              </>
            )
            return i.href ? (
              <a key={i.label} className="cr-summary__item" href={i.href}>
                {inner}
              </a>
            ) : (
              <div key={i.label} className="cr-summary__item">
                {inner}
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

/** "Loading…" in the middle of the screen, or the error that stopped it. */
export function Loading({ error }: { error?: string | null }) {
  return <div className="cr-loading">{error ? <p className="cr-error">{error}</p> : <span className="cr-row"><Spinner /> {t('Loading…')}</span>}</div>
}

/** Sign-in, sign-up and password pages: the logo, a title and a form on one card. */
export function AuthCard({ title, children, foot }: { title: string; children: ReactNode; foot?: ReactNode }) {
  return (
    <div className="cr-auth">
      <div className="cr-auth__card">
        <div className="cr-auth__brand">
          <Logo large />
          <h1 className="cr-h1">{title}</h1>
        </div>
        {children}
        {foot && <div className="cr-auth__foot">{foot}</div>}
      </div>
    </div>
  )
}

/** Public pages (forms, booking, schedules, catalogs, pay links): the owner's header and content up to 960px. */
export function PublicFrame({ children, header = true }: { children: ReactNode; header?: boolean }) {
  return (
    <div className="cr-public">
      {header && <PublicHeader />}
      <main className="cr-public__main">{children}</main>
      <Toasts />
    </div>
  )
}

export type NavItem = { href: string; label: string; icon: IconName; current: boolean }

/**
 * The staff app around every signed-in page: sidebar (collapses to icons, a drawer on phones), top bar with the user menu
 * (account, light/dark, sign out), content up to 1280px. App.tsx passes the pages it shows.
 */
export function AppShell({ nav, user, title, sideFoot, menuExtra, banner, onSignOut, children }: { nav: NavItem[]; user: { name: string; email?: string; role?: string }; title?: string; sideFoot?: ReactNode; menuExtra?: ReactNode; banner?: ReactNode; onSignOut: () => void; children: ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => typeof localStorage !== 'undefined' && localStorage.getItem('crmrails-sidebar') === 'collapsed')
  const [open, setOpen] = useState(false)
  const toggle = () => {
    if (window.matchMedia('(max-width: 767px)').matches) return setOpen(!open)
    localStorage.setItem('crmrails-sidebar', collapsed ? 'open' : 'collapsed')
    setCollapsed(!collapsed)
  }
  return (
    <div className={`cr-shell${collapsed ? ' cr-shell--collapsed' : ''}${open ? ' cr-shell--open' : ''}`}>
      <aside className="cr-side" aria-label={t('Navigation')}>
        <div className="cr-brand">
          <Logo />
          <span>{title ?? appName()}</span>
        </div>
        <nav className="cr-nav" onClick={() => setOpen(false)}>
          {nav.map((p) => (
            <a key={p.href} href={p.href} aria-current={p.current ? 'page' : undefined} title={collapsed ? p.label : undefined}>
              <Icon name={p.icon} />
              <span>{p.label}</span>
            </a>
          ))}
        </nav>
        {sideFoot && <div className="cr-side__foot">{sideFoot}</div>}
      </aside>
      <button type="button" className="cr-drawer-scrim" aria-label={t('Close the menu')} onClick={() => setOpen(false)} />
      <div className="cr-shell__main">
        <header className="cr-top">
          <button type="button" className="cr-btn cr-btn--ghost cr-top__menu" aria-label={t('Menu')} aria-expanded={open || !collapsed} onClick={toggle}>
            <Icon name="panel-left" />
            <span className="cr-top__menu-label">{t('Menu')}</span>
          </button>
          <div className="cr-top__spacer" />
          <Menu
            label={t('Your account')}
            button={
              <>
                <Avatar name={user.name} />
                <span className="cr-usermenu__name">{user.name}</span>
                <Icon name="chevron-down" size={14} />
              </>
            }
          >
            <div className="cr-menu__head">
              <div style={{ fontWeight: 500 }}>{user.name}</div>
              {(user.email || user.role) && <div className="cr-muted">{[user.email, user.role && valueLabel(user.role)].filter(Boolean).join(' · ')}</div>}
            </div>
            <a className="cr-menu-item" href="#/account" role="menuitem">
              <Icon name="user" />
              {t('My account')}
            </a>
            {menuExtra}
            <div className="cr-menu__label">{t('Theme')}</div>
            <ModeSwitch />
            <div className="cr-sep" />
            <button type="button" className="cr-menu-item cr-menu-item--danger" role="menuitem" data-close onClick={onSignOut}>
              <Icon name="log-out" />
              {t('Sign out')}
            </button>
          </Menu>
        </header>
        <main className="cr-content">
          {banner}
          {children}
        </main>
      </div>
      <Toasts />
    </div>
  )
}
