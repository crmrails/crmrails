// Helpdesk queue: /#/tickets. Mine / All (admins see everyone's) / Breached, and a form for a new ticket.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useUser } from '../App'
import { Badge, Button, Card, ErrorText, Field, Input, Select, Table, date, link, useAction, useQuery } from '../kit'
import { TICKET_PRIORITIES } from '../../db/helpdesk'
import { t } from '../../i18n'

type Filter = 'mine' | 'all' | 'breached'

export const statusTone = (s: string) => (s === 'solved' || s === 'closed' ? 'good' : s === 'pending' ? 'neutral' : 'info')
export const slaTone = (s: string) => (s === 'breached' ? 'bad' : s === 'due_soon' ? 'info' : 'neutral')
export const priorityTone = (p: string) => (p === 'urgent' || p === 'high' ? 'bad' : 'neutral')

export function Tickets() {
  const user = useUser()
  const [filter, setFilter] = useState<Filter>('mine')
  const rows = useQuery(
    () => call(client.api.tickets.$get({ query: filter === 'mine' ? { mine: '1' } : filter === 'breached' ? { sla: 'breached' } : {} })),
    [filter],
  )
  const contacts = useQuery(() => call(client.api.contacts.$get({ query: {} })))
  const empty = { contactId: '', subject: '', body: '', priority: 'normal' as (typeof TICKET_PRIORITIES)[number] }
  const [form, setForm] = useState(empty)
  const add = useAction(async () => {
    const tk = await call(client.api.tickets.$post({ json: { contactId: Number(form.contactId), subject: form.subject, body: form.body, priority: form.priority } }))
    setForm(empty)
    window.location.hash = link('/tickets/:id', { id: tk.id }).slice(1)
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  const filters: Filter[] = user.role === 'admin' ? ['mine', 'all', 'breached'] : ['mine', 'breached']
  return (
    <div className="stack">
      <Card
        title={t('Tickets')}
        actions={filters.map((f) => (
          <Button key={f} variant={f === filter ? 'primary' : 'ghost'} onClick={() => setFilter(f)}>
            {f === 'mine' ? t('Mine') : f === 'all' ? t('All') : t('Breached')}
          </Button>
        ))}
      >
        <ErrorText error={rows.error} />
        <Table
          rows={rows.data}
          empty={t('No tickets')}
          columns={[
            { key: 'id', title: '#', render: (tk) => <a href={link('/tickets/:id', { id: tk.id })}>#{tk.id}</a> },
            { key: 'subject', title: t('Subject'), render: (tk) => <a href={link('/tickets/:id', { id: tk.id })}>{tk.subject}</a> },
            { key: 'contact', title: t('Customer'), render: (tk) => <a href={link('/contacts/:id', { id: tk.contactId })}>{tk.contactName}</a> },
            { key: 'status', title: t('Status'), render: (tk) => <Badge tone={statusTone(tk.status)}>{t(tk.status)}</Badge> },
            { key: 'priority', title: t('Priority'), render: (tk) => <Badge tone={priorityTone(tk.priority)}>{t(tk.priority)}</Badge> },
            { key: 'sla', title: t('SLA'), render: (tk) => <Badge tone={slaTone(tk.sla)}>{t(tk.sla.replace('_', ' '))}</Badge> },
            { key: 'assignee', title: t('Assignee'), render: (tk) => tk.assigneeName },
            { key: 'updated', title: t('Updated'), render: (tk) => date(tk.updatedAt) },
          ]}
        />
      </Card>
      <Card title={t('New ticket')}>
        <form onSubmit={submit} className="grid">
          <Field label={t('Customer')}>
            <Select
              value={form.contactId}
              onChange={(e) => setForm({ ...form, contactId: e.target.value })}
              required
              options={[{ value: '', label: '—' }, ...(contacts.data ?? []).map((c) => ({ value: c.id, label: c.name }))]}
            />
          </Field>
          <Field label={t('Subject')}>
            <Input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required />
          </Field>
          <Field label={t('Priority')}>
            <Select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value as typeof form.priority })} options={TICKET_PRIORITIES.map((p) => ({ value: p, label: t(p) }))} />
          </Field>
          <Field label={t('What happened')}>
            <Input value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} required />
          </Field>
          <ErrorText error={add.error} />
          <Button disabled={add.busy}>{t('Open ticket')}</Button>
        </form>
      </Card>
    </div>
  )
}
