// The signed-in person's own account (/account, from the name at the bottom of the menu): password and two-factor sign-in.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, useAction, useQuery, valueLabel } from '../kit'
import { useUser } from '../App'
import { t } from '../../i18n'

export function Account() {
  const user = useUser()
  const account = useQuery(() => call(client.api.account.$get()))
  return (
    <div className="cr-stack">
      <PageHeader title={t('My account')} />
      <Card title={t('Profile')}>
        <p>
          {user.name} · {user.email} · {valueLabel(user.role)}
        </p>
      </Card>
      <ChangePassword />
      {account.data && <TwoFactor on={account.data.twoFactor} codesLeft={account.data.recoveryCodesLeft} onChange={account.reload} />}
      <ErrorText error={account.error} />
    </div>
  )
}

function ChangePassword() {
  const empty = { current: '', password: '', again: '' }
  const [form, setForm] = useState(empty)
  const [saved, setSaved] = useState(false)
  const [mismatch, setMismatch] = useState(false)
  const action = useAction(async () => {
    await call(client.api.account.password.$post({ json: { current: form.current, password: form.password } }))
    setForm(empty)
    setSaved(true)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setSaved(false)
    setMismatch(form.password !== form.again)
    if (form.password === form.again) action.run()
  }
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })
  return (
    <Card title={t('Password')}>
      <form onSubmit={submit} className="cr-form-grid">
        <Field label={t('Current password')}>
          <Input type="password" value={form.current} onChange={set('current')} autoComplete="current-password" required />
        </Field>
        <Field label={t('New password')}>
          <Input type="password" value={form.password} onChange={set('password')} minLength={8} autoComplete="new-password" required />
        </Field>
        <Field label={t('The same password again')}>
          <Input type="password" value={form.again} onChange={set('again')} minLength={8} autoComplete="new-password" required />
        </Field>
        <Button disabled={action.busy}>{t('Change the password')}</Button>
      </form>
      <ErrorText error={mismatch ? t('The passwords do not match') : action.error} />
      {saved && <p className="cr-muted">{t('The password is changed. You were signed out on your other devices.')}</p>}
    </Card>
  )
}

function TwoFactor({ on, codesLeft, onChange }: { on: boolean; codesLeft: number; onChange: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null)
  const [code, setCode] = useState('')
  const [current, setCurrent] = useState('')
  const [codes, setCodes] = useState<string[] | null>(null)
  const start = useAction(async () => setSetup(await call(client.api.account['two-factor'].start.$post())))
  const enable = useAction(async () => {
    const res = await call(client.api.account['two-factor'].on.$post({ json: { code } }))
    setCodes(res.recoveryCodes)
    setSetup(null)
    setCode('')
    onChange()
  })
  const disable = useAction(async () => {
    await call(client.api.account['two-factor'].off.$post({ json: { current } }))
    setCurrent('')
    setCodes(null)
    onChange()
  })
  const submit = (run: () => unknown) => (e: FormEvent) => {
    e.preventDefault()
    run()
  }
  return (
    <Card title={t('Phone code at sign-in')} actions={<Badge tone={on ? 'good' : 'neutral'}>{on ? t('on') : t('off')}</Badge>}>
      <div className="cr-stack">
        <p>{t('Even with your password, nobody can sign in without the code from your phone.')}</p>
        <p className="cr-muted">{t('After the password, sign-in asks for a code from an authenticator app on your phone (Google Authenticator, 1Password, Aegis and others).')}</p>
        {codes && (
          <div className="cr-stack">
            <p>{t('Recovery codes: each one signs you in once if the phone is lost. Save them now; they are not shown again.')}</p>
            <code>{codes.join('  ')}</code>
          </div>
        )}
        {on && !codes && <p className="cr-muted">{t('Recovery codes left: {n}', { n: codesLeft })}</p>}
        {!on && !setup && (
          <div>
            <Button onClick={() => start.run()} disabled={start.busy}>
              {t('Turn on')}
            </Button>
            <ErrorText error={start.error} />
          </div>
        )}
        {!on && setup && (
          <form onSubmit={submit(enable.run)} className="cr-stack">
            <p>{t('In the authenticator app, add an account with this key, then enter the code it shows.')}</p>
            <code>{setup.secret}</code>
            <a href={setup.uri}>{t('Open in an authenticator app on this device')}</a>
            <Field label={t('Code from the app')}>
              <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required />
            </Field>
            <ErrorText error={enable.error} />
            <Button disabled={enable.busy}>{t('Turn on')}</Button>
          </form>
        )}
        {on && (
          <form onSubmit={submit(disable.run)} className="cr-row">
            <Input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} placeholder={t('Current password')} autoComplete="current-password" required />
            <Button variant="danger" disabled={disable.busy}>
              {t('Turn off')}
            </Button>
            <ErrorText error={disable.error} />
          </form>
        )}
      </div>
    </Card>
  )
}
