// One ticket: /#/tickets/<id>. The thread (internal notes shaded), a reply box with files, status / priority / assignee.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Field, Select, link, useAction, useQuery } from '../kit'
import { TICKET_PRIORITIES, TICKET_STATUSES } from '../../db/helpdesk'
import { priorityTone, slaTone, statusTone } from './Tickets'

export function TicketCard() {
  const { id } = useParams<{ id: string }>()
  const ticket = useQuery(() => call(client.api.tickets[':id'].$get({ param: { id } })), [id])
  const assignees = useQuery(() => call(client.api.tickets.assignees.$get()))
  const [text, setText] = useState('')
  const [internal, setInternal] = useState(false)
  const [files, setFiles] = useState<FileList | null>(null)

  const reply = useAction(async () => {
    const form = new FormData()
    form.set('body', text)
    form.set('internal', String(internal))
    for (const f of Array.from(files ?? [])) form.append('files', f)
    await call(client.api.tickets[':id'].messages.$post({ param: { id } }, { init: { body: form } }))
    setText('')
    setFiles(null)
    ticket.reload()
  })
  const update = useAction(async (json: { status?: (typeof TICKET_STATUSES)[number]; priority?: (typeof TICKET_PRIORITIES)[number]; ownerId?: number }) => {
    await call(client.api.tickets[':id'].$patch({ param: { id }, json }))
    ticket.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    reply.run()
  }

  const t = ticket.data
  if (!t) return <Card title="Ticket">{ticket.error ? <ErrorText error={ticket.error} /> : <p className="muted">Loading…</p>}</Card>
  const filesOf = (messageId: number) => t.attachments.filter((a) => a.messageId === messageId)
  return (
    <div className="stack">
      <p>
        <a href={link('/tickets')}>← Tickets</a>
      </p>
      <Card title={`#${t.id} ${t.subject}`} actions={<Badge tone={slaTone(t.sla)}>SLA: {t.sla.replace('_', ' ')}</Badge>}>
        <div className="grid">
          <Field label="Status">
            <Select value={t.status} onChange={(e) => update.run({ status: e.target.value as (typeof TICKET_STATUSES)[number] })} options={TICKET_STATUSES.map((s) => ({ value: s, label: s }))} />
          </Field>
          <Field label="Priority">
            <Select value={t.priority} onChange={(e) => update.run({ priority: e.target.value as (typeof TICKET_PRIORITIES)[number] })} options={TICKET_PRIORITIES.map((p) => ({ value: p, label: p }))} />
          </Field>
          <Field label="Assignee">
            <Select value={t.ownerId} onChange={(e) => update.run({ ownerId: Number(e.target.value) })} options={(assignees.data ?? []).map((u) => ({ value: u.id, label: u.name }))} />
          </Field>
        </div>
        <ErrorText error={update.error} />
        <DetailList
          items={[
            { label: 'Customer', value: t.contact ? <a href={link('/contacts/:id', { id: t.contact.id })}>{t.contact.name}</a> : '—' },
            { label: 'Email', value: t.contact?.email },
            { label: 'Channel', value: t.channel },
            { label: 'Status', value: <Badge tone={statusTone(t.status)}>{t.status}</Badge> },
            { label: 'Priority', value: <Badge tone={priorityTone(t.priority)}>{t.priority}</Badge> },
            { label: 'First reply due', value: t.firstRespondedAt ? `answered ${new Date(t.firstRespondedAt).toLocaleString()}` : new Date(t.firstResponseDueAt).toLocaleString() },
            { label: 'Solve by', value: new Date(t.resolveDueAt).toLocaleString() },
          ]}
        />
      </Card>
      <Card title="Conversation">
        <div className="stack">
          {t.messages.map((m) => (
            <div key={m.id} className="card" style={m.internal ? { background: '#fff8e1' } : undefined}>
              <p className="muted">
                {m.author === 'staff' ? (m.userName ?? 'Staff') : m.author === 'customer' ? (t.contact?.name ?? 'Customer') : 'System'}
                {m.internal ? ' · internal note' : ''} · {new Date(m.createdAt).toLocaleString()}
              </p>
              <p style={{ whiteSpace: 'pre-wrap' }}>{m.body}</p>
              {filesOf(m.id).map((a) => (
                <div key={a.id}>
                  <a href={`/api/tickets/${t.id}/files/${a.id}`} target="_blank" rel="noreferrer">
                    {a.name}
                  </a>{' '}
                  <span className="muted">({Math.ceil(a.size / 1024)} KB)</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </Card>
      <Card title={internal ? 'Internal note (staff only)' : 'Reply to the customer'}>
        <form onSubmit={submit} className="stack">
          <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} required />
          <label className="row">
            <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note
          </label>
          <input type="file" multiple onChange={(e) => setFiles(e.target.files)} />
          <ErrorText error={reply.error} />
          <Button disabled={reply.busy}>{internal ? 'Add note' : 'Send reply'}</Button>
        </form>
      </Card>
    </div>
  )
}
