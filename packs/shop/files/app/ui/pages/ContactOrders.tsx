// The orders of one contact: a tab on the contact page (app/ui/pages/ContactCard.tsx).
import { client, call } from '../api'
import { Badge, ErrorText, Table, date, link, money, useQuery } from '../kit'
import { orderTone } from './Orders'

export function ContactOrders({ contactId }: { contactId: number }) {
  const rows = useQuery(() => call(client.api.orders.$get({ query: { contactId: String(contactId) } })), [contactId])
  return (
    <>
      <ErrorText error={rows.error} />
      <Table
        rows={rows.data}
        empty="No orders from this customer"
        columns={[
          { key: 'id', title: 'Order', render: (o) => <a href={link('/orders/:id', { id: o.id })}>#{o.id}</a> },
          { key: 'status', title: 'Status', render: (o) => <Badge tone={orderTone(o.status)}>{o.status.replace('_', ' ')}</Badge> },
          { key: 'total', title: 'Total', render: (o) => money(o.totalCents, o.currency) },
          { key: 'when', title: 'Placed', render: (o) => date(o.createdAt) },
        ]}
      />
    </>
  )
}
