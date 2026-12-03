// The tickets of one contact: a tab on the contact page (app/ui/pages/ContactCard.tsx).
import { client, call } from '../api'
import { Badge, ErrorText, Table, date, link, useQuery } from '../kit'
import { statusTone } from './Tickets'

export function ContactTickets({ contactId }: { contactId: number }) {
  const rows = useQuery(() => call(client.api.tickets.$get({ query: { contactId: String(contactId) } })), [contactId])
  return (
    <>
      <ErrorText error={rows.error} />
      <Table
        rows={rows.data}
        empty="No tickets from this customer"
        columns={[
          { key: 'subject', title: 'Ticket', render: (t) => <a href={link('/tickets/:id', { id: t.id })}>#{t.id} {t.subject}</a> },
          { key: 'status', title: 'Status', render: (t) => <Badge tone={statusTone(t.status)}>{t.status}</Badge> },
          { key: 'when', title: 'Opened', render: (t) => date(t.createdAt) },
        ]}
      />
    </>
  )
}
