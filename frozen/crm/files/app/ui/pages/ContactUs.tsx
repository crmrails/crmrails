// Public page (no sign-in): visitors leave a request; it lands in Deals as a new lead.
// Link to it from a website: https://<your-app>/#/contact-us
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, useAction } from '../kit'
import { t } from '../../i18n'

export function ContactUs() {
  const empty = { name: '', email: '', phone: '', message: '', website: '' }
  const [form, setForm] = useState(empty)
  const [sent, setSent] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const send = useAction(async () => {
    const r = await call(client.api.leads.$post({ json: form }))
    if (r.ok) {
      setSent(true)
      setForm(empty)
    } else setProblem('problem' in r ? t(r.problem) : t('could not send'))
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setProblem(null)
    send.run()
  }
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  if (sent) {
    return (
      <Card title={t('Thank you!')}>
        <p>{t('We got your request and will contact you soon.')}</p>
      </Card>
    )
  }
  return (
    <Card title={t('Contact us')}>
      <form onSubmit={submit} className="stack">
        <Field label={t('Your name')}>
          <Input value={form.name} onChange={set('name')} required />
        </Field>
        <Field label={t('Email')}>
          <Input type="email" value={form.email} onChange={set('email')} />
        </Field>
        <Field label={t('Phone')}>
          <Input value={form.phone} onChange={set('phone')} />
        </Field>
        <Field label={t('Message')}>
          <Input value={form.message} onChange={set('message')} />
        </Field>
        {/* Honeypot: invisible to people, bots fill it and get silently ignored. */}
        <input name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" style={{ position: 'absolute', left: '-9999px' }} aria-hidden="true" />
        <ErrorText error={send.error ?? problem} />
        <Button disabled={send.busy}>{t('Send')}</Button>
      </form>
    </Card>
  )
}
