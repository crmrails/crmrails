// Public sign-in pages: forgot password (/forgot), a new password from the e-mailed link (/reset/:token),
// and an invited person setting their password (/invite/:token). No signed-in user here.
import { useState, type FormEvent, type ReactNode } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, useAction } from '../kit'
import { useParams } from '../App'
import { t } from '../../i18n'

function Centered({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="center">
      <Card title={title}>{children}</Card>
    </div>
  )
}

export function ForgotPassword() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState(false)
  const action = useAction(async () => {
    await call(client.api.auth.forgot.$post({ json: { email } }))
    setSent(true)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    action.run()
  }
  return (
    <Centered title={t('Forgot password')}>
      {sent ? (
        <div className="stack">
          <p>{t('If this e-mail has an account, a link to set a new password is on its way. It works for 30 minutes.')}</p>
          <a href="#/">{t('Back to sign-in')}</a>
        </div>
      ) : (
        <form onSubmit={submit} className="stack">
          <Field label={t('Email')}>
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </Field>
          <ErrorText error={action.error} />
          <Button disabled={action.busy}>{t('Send the link')}</Button>
          <a href="#/">{t('Back to sign-in')}</a>
        </form>
      )}
    </Centered>
  )
}

/** A password field twice; `onSave` gets the password once both match. */
function NewPassword({ busy, error, button, onSave }: { busy: boolean; error: string | null; button: string; onSave: (password: string) => void }) {
  const [form, setForm] = useState({ password: '', again: '' })
  const [mismatch, setMismatch] = useState(false)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setMismatch(form.password !== form.again)
    if (form.password === form.again) onSave(form.password)
  }
  return (
    <form onSubmit={submit} className="stack">
      <Field label={t('New password')}>
        <Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} minLength={8} autoComplete="new-password" required />
      </Field>
      <Field label={t('The same password again')}>
        <Input type="password" value={form.again} onChange={(e) => setForm({ ...form, again: e.target.value })} minLength={8} autoComplete="new-password" required />
      </Field>
      <ErrorText error={mismatch ? t('The passwords do not match') : error} />
      <Button disabled={busy}>{button}</Button>
    </form>
  )
}

export function ResetPassword() {
  const { token } = useParams<{ token: string }>()
  const [done, setDone] = useState(false)
  const action = useAction(async (password: string) => {
    await call(client.api.auth.reset.$post({ json: { token, password } }))
    setDone(true)
  })
  return (
    <Centered title={t('New password')}>
      {done ? (
        <div className="stack">
          <p>{t('The password is changed. Sign in with the new one.')}</p>
          <a href="#/">{t('Sign in')}</a>
        </div>
      ) : (
        <NewPassword busy={action.busy} error={action.error} button={t('Save the password')} onSave={(p) => action.run(p)} />
      )}
    </Centered>
  )
}

export function AcceptInvite() {
  const { token } = useParams<{ token: string }>()
  const action = useAction(async (password: string) => {
    await call(client.api.auth['accept-invite'].$post({ json: { token, password } }))
    window.location.hash = '#/'
  })
  return (
    <Centered title={t('Welcome to the team')}>
      <p className="muted">{t('Choose a password to finish setting up your account.')}</p>
      <NewPassword busy={action.busy} error={action.error} button={t('Set the password and sign in')} onSave={(p) => action.run(p)} />
    </Centered>
  )
}
