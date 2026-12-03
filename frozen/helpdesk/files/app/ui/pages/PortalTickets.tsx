// Portal page (customers only): /#/portal/tickets — my support tickets and a form for a new one.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, Table, date, link, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

export function PortalTickets() {
  const rows = useQuery(() => call(client.api['portal-tickets'].$get()))
  const [form, setForm] = useState({ subject: '', body: '' })
  const [files, setFiles] = useState<FileList | null>(null)
  const send = useAction(async () => {
    const data = new FormData()
    data.set('subject', form.subject)
    data.set('body', form.body)
    for (const f of Array.from(files ?? [])) data.append('files', f)
    const tk = await call(client.api['portal-tickets'].$post({}, { init: { body: data } }))
    window.location.hash = link('/portal/tickets/:id', { id: tk.id }).slice(1)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    send.run()
  }
  return (
    <div className="stack">
      <Card title={t('My tickets')}>
        <ErrorText error={rows.error} />
        <Table
          rows={rows.data}
          empty={t('No tickets yet')}
          columns={[
            { key: 'subject', title: t('Ticket'), render: (tk) => <a href={link('/portal/tickets/:id', { id: tk.id })}>#{tk.id} {tk.subject}</a> },
            { key: 'status', title: t('Status'), render: (tk) => <Badge tone={tk.status === 'solved' || tk.status === 'closed' ? 'good' : 'info'}>{t(tk.status)}</Badge> },
            { key: 'when', title: t('Updated'), render: (tk) => date(tk.updatedAt) },
          ]}
        />
      </Card>
      <Card title={t('Ask for help')}>
        <form onSubmit={submit} className="stack">
          <Field label={t('Subject')}>
            <Input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required />
          </Field>
          <Field label={t('Describe the problem')}>
            <textarea className="input" rows={5} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} required />
          </Field>
          <input type="file" multiple onChange={(e) => setFiles(e.target.files)} />
          <ErrorText error={send.error} />
          <Button disabled={send.busy}>{t('Send')}</Button>
        </form>
      </Card>
    </div>
  )
}
