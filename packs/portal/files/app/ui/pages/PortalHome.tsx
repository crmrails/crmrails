// Portal page (customers only): my requests and a form for a new one.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, Table, date, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const STATUS = { new: t('New'), in_progress: t('In progress'), done: t('Done') }

export function PortalHome() {
  const rows = useQuery(() => call(client.api['portal-requests'].$get()))
  const [form, setForm] = useState({ title: '', body: '' })
  const send = useAction(async () => {
    await call(client.api['portal-requests'].$post({ json: form }))
    setForm({ title: '', body: '' })
    rows.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    send.run()
  }
  return (
    <div className="stack">
      <Card title={t('My requests')}>
        <ErrorText error={rows.error} />
        <Table
          rows={rows.data}
          empty={t('No requests yet')}
          columns={[
            { key: 'title', title: t('Request'), render: (r) => r.title },
            { key: 'status', title: t('Status'), render: (r) => <Badge tone={r.status === 'done' ? 'good' : 'info'}>{STATUS[r.status]}</Badge> },
            { key: 'when', title: t('Sent'), render: (r) => date(r.createdAt) },
          ]}
        />
      </Card>
      <Card title={t('New request')}>
        <form onSubmit={submit} className="stack">
          <Field label={t('What do you need?')}>
            <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
          </Field>
          <Field label={t('Details')}>
            <Input value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          </Field>
          <ErrorText error={send.error} />
          <Button disabled={send.busy}>{t('Send')}</Button>
        </form>
      </Card>
    </div>
  )
}
