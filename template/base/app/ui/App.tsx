// App shell: sign-in gate, navigation and routing. Add pages in pages.ts, not here.
import { createContext, useContext, useEffect, useState, type FormEvent } from 'react'
import { client, call } from './api'
import { pages } from './pages'
import { Button, Card, ErrorText, Field, Input, useAction, useQuery } from './kit'
import type { SessionUser } from '../api/_guard'

const UserContext = createContext<SessionUser | null>(null)
/** The signed-in user, inside a normal (signed-in) page. Public pages must not call this. */
export const useUser = () => {
  const user = useContext(UserContext)
  if (!user) throw new Error('useUser() was called on a public page; public pages have no signed-in user')
  return user
}

function usePath() {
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
  const publicPage = pages.find((p) => p.public && p.path === path)
  if (publicPage) {
    // Public pages: no sign-in, no navigation. Anyone with the link sees them.
    const Public = publicPage.component
    return (
      <div className="public">
        <Public />
      </div>
    )
  }
  return <SignedIn />
}

function SignedIn() {
  const me = useQuery(() => call(client.api.auth.me.$get()))
  useEffect(() => {
    window.addEventListener('crmrails:signed-out', me.reload)
    return () => window.removeEventListener('crmrails:signed-out', me.reload)
  }, [me.reload])

  if (!me.data) return <div className="center muted">{me.error ?? 'Loading…'}</div>
  if (!me.data.user) return <SignIn setup={me.data.needsSetup} onDone={me.reload} />
  return (
    <UserContext.Provider value={me.data.user}>
      <Shell user={me.data.user} onSignOut={me.reload} />
    </UserContext.Provider>
  )
}

function Shell({ user, onSignOut }: { user: SessionUser; onSignOut: () => void }) {
  const path = usePath()
  const visible = pages.filter((p) => !p.public && (!p.role || p.role === user.role))
  const page = visible.find((p) => p.path === path) ?? visible[0]
  const Current = page.component
  const signOut = async () => {
    await call(client.api.auth.logout.$post())
    onSignOut()
  }
  return (
    <div className="shell">
      <nav className="nav">
        <div className="brand">CRM</div>
        {visible
          .filter((p) => !p.hidden)
          .map((p) => (
            <a key={p.path} href={`#${p.path}`} className={p === page ? 'active' : ''}>
              {p.title}
            </a>
          ))}
        <div className="nav-foot">
          <div className="muted">
            {user.name} · {user.role}
          </div>
          <Button variant="ghost" onClick={signOut}>
            Sign out
          </Button>
        </div>
      </nav>
      <main className="main">
        <Current />
      </main>
    </div>
  )
}

function SignIn({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const [form, setForm] = useState({ name: '', email: '', password: '' })
  const action = useAction(async () => {
    if (setup) await call(client.api.auth.setup.$post({ json: form }))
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
      <Card title={setup ? 'Create the admin account' : 'Sign in'}>
        <form onSubmit={submit} className="stack">
          {setup && (
            <Field label="Name">
              <Input value={form.name} onChange={set('name')} required />
            </Field>
          )}
          <Field label="Email">
            <Input type="email" value={form.email} onChange={set('email')} required />
          </Field>
          <Field label="Password">
            <Input type="password" value={form.password} onChange={set('password')} minLength={8} required />
          </Field>
          <ErrorText error={action.error} />
          <Button disabled={action.busy}>{setup ? 'Create and sign in' : 'Sign in'}</Button>
        </form>
      </Card>
    </div>
  )
}
