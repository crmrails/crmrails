// Public page: a customer opens their invite link (/#/portal/join/<token>) and sets a password.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Button, Card, ErrorText, Field, Input, useAction } from '../kit'
import { t } from '../../i18n'

export function PortalJoin() {
  const { token } = useParams<{ token: string }>()
  const [password, setPassword] = useState('')
  const join = useAction(async () => {
    await call(client.api['portal-auth'].join.$post({ json: { token, password } }))
    window.location.hash = '/portal'
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    join.run()
  }
  return (
    <Card title={t('Set your password')}>
      <form onSubmit={submit} className="stack">
        <p className="muted">{t('You were invited to the customer portal. Choose a password; your email is your login.')}</p>
        <Field label={t('Password (at least 8 characters)')}>
          <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} required />
        </Field>
        <ErrorText error={join.error} />
        <Button disabled={join.busy}>{t('Open my portal')}</Button>
      </form>
    </Card>
  )
}
