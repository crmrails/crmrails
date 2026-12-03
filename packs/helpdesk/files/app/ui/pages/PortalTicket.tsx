// Portal page (customers only): /#/portal/tickets/<id> — the conversation, a reply box, and "this is solved".
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, ErrorText, link, useAction, useQuery } from '../kit'

export function PortalTicket() {
  const { id } = useParams<{ id: string }>()
  const ticket = useQuery(() => call(client.api['portal-tickets'][':id'].$get({ param: { id } })), [id])
  const [text, setText] = useState('')
  const [files, setFiles] = useState<FileList | null>(null)
  const reply = useAction(async () => {
    const data = new FormData()
    data.set('body', text)
    for (const f of Array.from(files ?? [])) data.append('files', f)
    await call(client.api['portal-tickets'][':id'].messages.$post({ param: { id } }, { init: { body: data } }))
    setText('')
    setFiles(null)
    ticket.reload()
  })
  const solve = useAction(async () => {
    await call(client.api['portal-tickets'][':id'].$patch({ param: { id } }, { init: { body: JSON.stringify({ status: 'solved' }), headers: { 'content-type': 'application/json' } } }))
    ticket.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    reply.run()
  }
  const t = ticket.data
  if (!t) return <Card title="Ticket">{ticket.error ? <ErrorText error={ticket.error} /> : <p className="muted">Loading…</p>}</Card>
  return (
    <div className="stack">
      <p>
        <a href={link('/portal/tickets')}>← My tickets</a>
      </p>
      <Card
        title={`#${t.id} ${t.subject}`}
        actions={
          <>
            <Badge tone={t.status === 'solved' || t.status === 'closed' ? 'good' : 'info'}>{t.status}</Badge>
            {t.status !== 'solved' && t.status !== 'closed' && (
              <Button variant="ghost" disabled={solve.busy} onClick={() => solve.run()}>
                My problem is solved
              </Button>
            )}
          </>
        }
      >
        <ErrorText error={solve.error} />
        <div className="stack">
          {t.messages.map((m) => (
            <div key={m.id} className="card">
              <p className="muted">
                {m.author === 'customer' ? 'You' : (m.staffName ?? 'Support')} · {new Date(m.createdAt).toLocaleString()}
              </p>
              <p style={{ whiteSpace: 'pre-wrap' }}>{m.body}</p>
              {t.attachments
                .filter((a) => a.messageId === m.id)
                .map((a) => (
                  <div key={a.id}>
                    <a href={`/api/portal-tickets/${t.id}/files/${a.id}`} target="_blank" rel="noreferrer">
                      {a.name}
                    </a>
                  </div>
                ))}
            </div>
          ))}
        </div>
      </Card>
      {t.status !== 'closed' && (
        <Card title="Reply">
          <form onSubmit={submit} className="stack">
            <textarea className="input" rows={4} value={text} onChange={(e) => setText(e.target.value)} required />
            <input type="file" multiple onChange={(e) => setFiles(e.target.files)} />
            <ErrorText error={reply.error} />
            <Button disabled={reply.busy}>Send</Button>
          </form>
        </Card>
      )}
    </div>
  )
}
