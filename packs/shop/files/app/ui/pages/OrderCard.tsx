// One order: /#/orders/<id>. Items, the customer, delivery details and the status buttons.
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Table, date, link, money, useAction, useQuery } from '../kit'
import type { ORDER_STATUSES } from '../../db/shop'
import { orderTone } from './Orders'

type Status = (typeof ORDER_STATUSES)[number]
const NEXT: Partial<Record<Status, { to: Status; label: string }[]>> = {
  pending_payment: [{ to: 'cancelled', label: 'Cancel (stock back)' }],
  paid: [
    { to: 'shipped', label: 'Shipped' },
    { to: 'cancelled', label: 'Cancel (stock back)' },
    { to: 'refunded', label: 'Refunded (in the payment dashboard)' },
  ],
  shipped: [{ to: 'completed', label: 'Completed' }],
}

export function OrderCard() {
  const { id } = useParams<{ id: string }>()
  const order = useQuery(() => call(client.api.orders[':id'].$get({ param: { id } })), [id])
  const move = useAction(async (status: Status) => {
    await call(client.api.orders[':id'].status.$patch({ param: { id }, json: { status } }))
    order.reload()
  })
  const paid = useAction(async () => {
    await call(client.api.orders[':id']['mark-paid'].$post({ param: { id } }))
    order.reload()
  })
  const o = order.data
  if (!o) return <Card title="Order">{order.error ? <ErrorText error={order.error} /> : <p className="muted">Loading…</p>}</Card>
  return (
    <div className="stack">
      <p>
        <a href={link('/orders')}>← Orders</a>
      </p>
      <Card
        title={`Order #${o.id}`}
        actions={
          <>
            <Badge tone={orderTone(o.status)}>{o.status.replace('_', ' ')}</Badge>
            {o.status === 'pending_payment' && o.provider === 'manual' && (
              <Button disabled={paid.busy} onClick={() => paid.run()}>
                Mark paid
              </Button>
            )}
            {(NEXT[o.status] ?? []).map((n) => (
              <Button key={n.to} variant={n.to === 'cancelled' ? 'danger' : 'ghost'} disabled={move.busy} onClick={() => move.run(n.to)}>
                {n.label}
              </Button>
            ))}
          </>
        }
      >
        <ErrorText error={move.error ?? paid.error} />
        <DetailList
          items={[
            { label: 'Customer', value: o.contact ? <a href={link('/contacts/:id', { id: o.contact.id })}>{o.contact.name}</a> : '—' },
            { label: 'E-mail', value: o.contact?.email },
            { label: 'Deliver to', value: `${o.shipName}, ${o.shipPhone}, ${o.shipAddress}` },
            { label: 'Comment', value: o.comment },
            { label: 'Payment', value: `${o.provider}${o.paymentId ? ` · ${o.paymentId}` : ''}${o.paidAt ? ` · paid ${date(o.paidAt)}` : ''}` },
            { label: 'Placed', value: date(o.createdAt) },
          ]}
        />
      </Card>
      <Card title="Items">
        <Table
          rows={o.items}
          columns={[
            { key: 'name', title: 'Product', render: (i) => i.name },
            { key: 'qty', title: 'Qty', render: (i) => i.qty },
            { key: 'price', title: 'Price', render: (i) => money(i.priceCents, o.currency) },
            { key: 'sum', title: 'Sum', render: (i) => money(i.priceCents * i.qty, o.currency) },
          ]}
        />
        <p>
          <strong>Total: {money(o.totalCents, o.currency)}</strong>
        </p>
      </Card>
    </div>
  )
}
