// Orders: /#/orders, filtered by status. Each row opens the order page.
import { useState } from 'react'
import { client, call } from '../api'
import { Badge, Card, ErrorText, Select, Table, date, link, money, useQuery } from '../kit'
import { ORDER_STATUSES } from '../../db/shop'
import { useCurrency } from './Products'

export const orderTone = (s: string) => (s === 'paid' || s === 'completed' ? 'good' : s === 'cancelled' || s === 'refunded' ? 'bad' : 'info')

export function Orders() {
  const [status, setStatus] = useState('')
  const currency = useCurrency()
  const rows = useQuery(() => call(client.api.orders.$get({ query: status ? { status: status as (typeof ORDER_STATUSES)[number] } : {} })), [status])
  return (
    <Card title="Orders" actions={<Select value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All' }, ...ORDER_STATUSES.map((s) => ({ value: s, label: s.replace('_', ' ') }))]} />}>
      <ErrorText error={rows.error} />
      <Table
        rows={rows.data}
        empty="No orders"
        columns={[
          { key: 'id', title: '#', render: (o) => <a href={link('/orders/:id', { id: o.id })}>#{o.id}</a> },
          { key: 'customer', title: 'Customer', render: (o) => <a href={link('/contacts/:id', { id: o.contactId })}>{o.contactName}</a> },
          { key: 'status', title: 'Status', render: (o) => <Badge tone={orderTone(o.status)}>{o.status.replace('_', ' ')}</Badge> },
          { key: 'total', title: 'Total', render: (o) => money(o.totalCents, o.currency || currency) },
          { key: 'when', title: 'Placed', render: (o) => date(o.createdAt) },
        ]}
      />
    </Card>
  )
}
