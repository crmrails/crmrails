// Portal page (customers only): /#/portal/tickets — my support tickets and a form for a new one.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, Table, date, link, useAction, useQuery } from '../kit'

export function PortalTickets() {
  const rows = useQuery(() => call(client.api['portal-tickets'].$get()))
  const [form, setForm] = useState({ subject: '', body: '' })
  const [files, setFiles] = useState<FileList | null>(null)
  const send = useAction(async () => {
    const data = new FormData()
    data.set('subject', form.subject)
    data.set('body', form.body)
    for (const f of Array.from(files ?? [])) data.append('files', f)
    const t = await call(client.api['portal-tickets'].$post({}, { init: { body: data } }))
    window.location.hash = link('/portal/tickets/:id', { id: t.id }).slice(1)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    send.run()
  }
  return (
    <div className="stack">
      <Card title="My tickets">
        <ErrorText error={rows.error} />
        <Table
          rows={rows.data}
          empty="No tickets yet"
          columns={[
            { key: 'subject', title: 'Ticket', render: (t) => <a href={link('/portal/tickets/:id', { id: t.id })}>#{t.id} {t.subject}</a> },
            { key: 'status', title: 'Status', render: (t) => <Badge tone={t.status === 'solved' || t.status === 'closed' ? 'good' : 'info'}>{t.status}</Badge> },
            { key: 'when', title: 'Updated', render: (t) => date(t.updatedAt) },
          ]}
        />
      </Card>
      <Card title="Ask for help">
        <form onSubmit={submit} className="stack">
          <Field label="Subject">
            <Input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required />
          </Field>
          <Field label="Describe the problem">
            <textarea className="input" rows={5} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} required />
          </Field>
          <input type="file" multiple onChange={(e) => setFiles(e.target.files)} />
          <ErrorText error={send.error} />
          <Button disabled={send.busy}>Send</Button>
        </form>
      </Card>
    </div>
  )
}
