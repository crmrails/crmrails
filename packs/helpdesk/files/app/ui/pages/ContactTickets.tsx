// The tickets of one contact: a tab on the contact page (app/ui/pages/ContactCard.tsx).
import { client, call } from '../api'
import { Badge, ErrorText, Table, date, link, useQuery } from '../kit'
import { statusTone } from './Tickets'
import { t } from '../../i18n'

export function ContactTickets({ contactId }: { contactId: number }) {
  const rows = useQuery(() => call(client.api.tickets.$get({ query: { contactId: String(contactId) } })), [contactId])
  return (
    <>
      <ErrorText error={rows.error} />
      <Table
        rows={rows.data}
        empty={t('No tickets from this customer')}
        columns={[
          { key: 'subject', title: t('Ticket'), render: (tk) => <a href={link('/tickets/:id', { id: tk.id })}>#{tk.id} {tk.subject}</a> },
          { key: 'status', title: t('Status'), render: (tk) => <Badge tone={statusTone(tk.status)}>{t(tk.status)}</Badge> },
          { key: 'when', title: t('Opened'), render: (tk) => date(tk.createdAt) },
        ]}
      />
    </>
  )
}
