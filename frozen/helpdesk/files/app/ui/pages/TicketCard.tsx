// One ticket: /#/tickets/<id>. The thread (internal notes shaded), a reply box with files, status / priority / assignee.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Field, Select, dateTime, link, useAction, useQuery } from '../kit'
import { TICKET_PRIORITIES, TICKET_STATUSES } from '../../db/helpdesk'
import { priorityTone, slaTone, statusTone } from './Tickets'
import { t } from '../../i18n'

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

  const tk = ticket.data
  if (!tk) return <Card title={t('Ticket')}>{ticket.error ? <ErrorText error={ticket.error} /> : <p className="muted">{t('Loading…')}</p>}</Card>
  const filesOf = (messageId: number) => tk.attachments.filter((a) => a.messageId === messageId)
  return (
    <div className="stack">
      <p>
        <a href={link('/tickets')}>{t('← Tickets')}</a>
      </p>
      <Card title={`#${tk.id} ${tk.subject}`} actions={<Badge tone={slaTone(tk.sla)}>{t('SLA')}: {t(tk.sla.replace('_', ' '))}</Badge>}>
        <div className="grid">
          <Field label={t('Status')}>
            <Select value={tk.status} onChange={(e) => update.run({ status: e.target.value as (typeof TICKET_STATUSES)[number] })} options={TICKET_STATUSES.map((s) => ({ value: s, label: t(s) }))} />
          </Field>
          <Field label={t('Priority')}>
            <Select value={tk.priority} onChange={(e) => update.run({ priority: e.target.value as (typeof TICKET_PRIORITIES)[number] })} options={TICKET_PRIORITIES.map((p) => ({ value: p, label: t(p) }))} />
          </Field>
          <Field label={t('Assignee')}>
            <Select value={tk.ownerId} onChange={(e) => update.run({ ownerId: Number(e.target.value) })} options={(assignees.data ?? []).map((u) => ({ value: u.id, label: u.name }))} />
          </Field>
        </div>
        <ErrorText error={update.error} />
        <DetailList
          items={[
            { label: t('Customer'), value: tk.contact ? <a href={link('/contacts/:id', { id: tk.contact.id })}>{tk.contact.name}</a> : '—' },
            { label: t('Email'), value: tk.contact?.email },
            { label: t('Channel'), value: t(tk.channel) },
            { label: t('Status'), value: <Badge tone={statusTone(tk.status)}>{t(tk.status)}</Badge> },
            { label: t('Priority'), value: <Badge tone={priorityTone(tk.priority)}>{t(tk.priority)}</Badge> },
            { label: t('First reply due'), value: tk.firstRespondedAt ? t('answered {when}', { when: dateTime(tk.firstRespondedAt) }) : dateTime(tk.firstResponseDueAt) },
            { label: t('Solve by'), value: dateTime(tk.resolveDueAt) },
          ]}
        />
      </Card>
      <Card title={t('Conversation')}>
        <div className="stack">
          {tk.messages.map((m) => (
            <div key={m.id} className="card" style={m.internal ? { background: '#fff8e1' } : undefined}>
              <p className="muted">
                {m.author === 'staff' ? (m.userName ?? t('Staff')) : m.author === 'customer' ? (tk.contact?.name ?? t('Customer')) : t('System')}
                {m.internal ? ` · ${t('internal note')}` : ''} · {dateTime(m.createdAt)}
              </p>
              <p style={{ whiteSpace: 'pre-wrap' }}>{m.body}</p>
              {filesOf(m.id).map((a) => (
                <div key={a.id}>
                  <a href={`/api/tickets/${tk.id}/files/${a.id}`} target="_blank" rel="noreferrer">
                    {a.name}
                  </a>{' '}
                  <span className="muted">({t('{n} KB', { n: Math.ceil(a.size / 1024) })})</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </Card>
      <Card title={internal ? t('Internal note (staff only)') : t('Reply to the customer')}>
        <form onSubmit={submit} className="stack">
          <textarea className="input" rows={5} value={text} onChange={(e) => setText(e.target.value)} required />
          <label className="row">
            <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> {t('Internal note')}
          </label>
          <input type="file" multiple onChange={(e) => setFiles(e.target.files)} />
          <ErrorText error={reply.error} />
          <Button disabled={reply.busy}>{internal ? t('Add note') : t('Send reply')}</Button>
        </form>
      </Card>
    </div>
  )
}
