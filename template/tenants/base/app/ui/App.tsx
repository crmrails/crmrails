// App shell: sign-in gate, navigation and routing. Add pages in pages.ts, not here.
import { createContext, useContext, useEffect, useState, type FormEvent } from 'react'
import { client, call } from './api'
import { pages } from './pages'
import { Button, Card, ErrorText, Field, Input, findPage, useAction, useQuery } from './kit'
import type { SessionUser } from '../api/_guard'
import { t } from '../i18n'
// crmrails:app-imports

const UserContext = createContext<SessionUser | null>(null)
/** The signed-in user, inside a normal (signed-in) page. Public pages must not call this. */
export const useUser = () => {
  const user = useContext(UserContext)
  if (!user) throw new Error('useUser() was called on a public page; public pages have no signed-in user')
  return user
}

export const ParamsContext = createContext<Record<string, string>>({})
/** Parameters of the current page: on '/contacts/:id' at #/contacts/5, useParams<{ id: string }>() gives { id: '5' }. */
export const useParams = <T extends Record<string, string>>() => useContext(ParamsContext) as T

export function usePath() {
  const read = () => window.location.hash.slice(1) || '/'
  const [path, setPath] = useState(read)
  useEffect(() => {
    const on = () => setPath(read())
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return path
}

export function App() {
  const path = usePath()
  const open = findPage(pages.filter((p) => p.public), path)
  if (open) {
    // Public pages: no sign-in, no navigation. Anyone with the link sees them.
    const Public = open.page.component
    return (
      <ParamsContext.Provider value={open.params}>
        <div className="public">
          <Public />
        </div>
      </ParamsContext.Provider>
    )
  }
  // Portal pages (portal pack) are for customer accounts: their own shell, sign-in and cookie.
  const portal = findPage(pages.filter((p) => p.portal), path)
  // crmrails:shells
  return <SignedIn />
}

function SignedIn() {
  const me = useQuery(() => call(client.api.auth.me.$get()))
  useEffect(() => {
    window.addEventListener('crmrails:signed-out', me.reload)
    return () => window.removeEventListener('crmrails:signed-out', me.reload)
  }, [me.reload])

  if (!me.data) return <div className="center muted">{me.error ?? t('Loading…')}</div>
  if (!me.data.user) return <SignIn onDone={me.reload} />
  return (
    <UserContext.Provider value={me.data.user}>
      <Shell user={me.data.user} organization={me.data.organization} onSignOut={me.reload} />
    </UserContext.Provider>
  )
}

function Shell({ user, organization, onSignOut }: { user: SessionUser; organization: { name: string; slug: string } | null; onSignOut: () => void }) {
  const path = usePath()
  const visible = pages.filter((p) => !p.public && !p.portal && (!p.role || p.role === user.role))
  const hit = findPage(visible, path) ?? { page: visible[0], params: {} }
  const page = hit.page
  const Current = page.component
  const signOut = async () => {
    await call(client.api.auth.logout.$post())
    onSignOut()
  }
  return (
    <div className="shell">
      <nav className="nav">
        <div className="brand">{organization?.name ?? t('CRM')}</div>
        {visible
          .filter((p) => !p.hidden && !p.path.includes(':'))
          .map((p) => (
            // A record page ('/contacts/:id') highlights its list page ('/contacts').
            <a key={p.path} href={`#${p.path}`} className={p === page || (p.path !== '/' && path.startsWith(p.path + '/')) ? 'active' : ''}>
              {p.title}
            </a>
          ))}
        <div className="nav-foot">
          <div className="muted">
            {user.name} · {t(user.role)}
          </div>
          {organization && <div className="muted">{t('Code for public links: {slug}', { slug: organization.slug })}</div>}
          <Button variant="ghost" onClick={signOut}>
            {t('Sign out')}
          </Button>
        </div>
      </nav>
      <main className="main">
        <ParamsContext.Provider value={hit.params}>
          <Current key={path} />
        </ParamsContext.Provider>
      </main>
    </div>
  )
}

/** Sign in, or sign up: a new organization with you as its admin. */
function SignIn({ onDone }: { onDone: () => void }) {
  const [signup, setSignup] = useState(false)
  const [form, setForm] = useState({ organization: '', name: '', email: '', password: '' })
  const action = useAction(async () => {
    if (signup) await call(client.api.auth.signup.$post({ json: form }))
    else await call(client.api.auth.login.$post({ json: { email: form.email, password: form.password } }))
    onDone()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    action.run()
  }
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })
  return (
    <div className="center">
      <Card title={signup ? t('Create an organization') : t('Sign in')}>
        <form onSubmit={submit} className="stack">
          {signup && (
            <>
              <Field label={t('Organization')}>
                <Input value={form.organization} onChange={set('organization')} required />
              </Field>
              <Field label={t('Name')}>
                <Input value={form.name} onChange={set('name')} required />
              </Field>
            </>
          )}
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={set('email')} required />
          </Field>
          <Field label={t('Password')}>
            <Input type="password" value={form.password} onChange={set('password')} minLength={8} required />
          </Field>
          <ErrorText error={action.error} />
          <Button disabled={action.busy}>{signup ? t('Create and sign in') : t('Sign in')}</Button>
          <Button type="button" variant="ghost" onClick={() => setSignup(!signup)}>
            {signup ? t('I have an account') : t('Create an organization')}
          </Button>
        </form>
      </Card>
    </div>
  )
}
