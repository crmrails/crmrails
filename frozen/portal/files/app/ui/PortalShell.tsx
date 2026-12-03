// The customer portal: its own sign-in (portal account, cookie 'psid') and a navigation of portal pages only.
// Staff sign-in is never shown here, and staff pages are never reachable from here.
import { useEffect, useState, type FormEvent } from 'react'
import { client, call } from './api'
import { pages } from './pages'
import { ParamsContext, usePath } from './App'
import { Button, Card, ErrorText, Field, Input, useAction, useQuery, type Page } from './kit'
import { t } from '../i18n'

export function PortalShell({ page, params }: { page: Page; params: Record<string, string> }) {
  const me = useQuery(() => call(client.api['portal-auth'].me.$get()))
  const path = usePath()
  useEffect(() => {
    window.addEventListener('crmrails:signed-out', me.reload)
    return () => window.removeEventListener('crmrails:signed-out', me.reload)
  }, [me.reload])

  if (!me.data) return <div className="center muted">{me.error ?? t('Loading…')}</div>
  if (!me.data.account) return <PortalSignIn signup={me.data.signup} onDone={me.reload} />
  const Current = page.component
  const signOut = async () => {
    await call(client.api['portal-auth'].logout.$post())
    me.reload()
  }
  return (
    <div className="shell">
      <nav className="nav">
        <div className="brand">{me.data.account.name || t('Portal')}</div>
        {pages
          .filter((p) => p.portal && !p.hidden && !p.path.includes(':'))
          .map((p) => (
            <a key={p.path} href={`#${p.path}`} className={p === page ? 'active' : ''}>
              {p.title}
            </a>
          ))}
        <div className="nav-foot">
          <div className="muted">{me.data.account.email}</div>
          <Button variant="ghost" onClick={signOut}>
            {t('Sign out')}
          </Button>
        </div>
      </nav>
      <main className="main">
        <ParamsContext.Provider value={params}>
          <Current key={path} />
        </ParamsContext.Provider>
      </main>
    </div>
  )
}

function PortalSignIn({ signup, onDone }: { signup: boolean; onDone: () => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login')
  const [form, setForm] = useState({ name: '', email: '', password: '' })
  const action = useAction(async () => {
    if (mode === 'signup') await call(client.api['portal-auth'].signup.$post({ json: form }))
    else await call(client.api['portal-auth'].login.$post({ json: { email: form.email, password: form.password } }))
    onDone()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    action.run()
  }
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })
  return (
    <div className="center">
      <Card title={mode === 'signup' ? t('Create your account') : t('Sign in to your portal')}>
        <form onSubmit={submit} className="stack">
          {mode === 'signup' && (
            <Field label={t('Name')}>
              <Input value={form.name} onChange={set('name')} required />
            </Field>
          )}
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={set('email')} required />
          </Field>
          <Field label={t('Password')}>
            <Input type="password" value={form.password} onChange={set('password')} minLength={8} required />
          </Field>
          <ErrorText error={action.error} />
          <Button disabled={action.busy}>{mode === 'signup' ? t('Create account') : t('Sign in')}</Button>
          {signup && (
            <Button type="button" variant="ghost" onClick={() => setMode(mode === 'signup' ? 'login' : 'signup')}>
              {mode === 'signup' ? t('I have an account') : t('Create an account')}
            </Button>
          )}
        </form>
      </Card>
    </div>
  )
}
