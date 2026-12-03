// One order: /#/orders/<id>. Items, the customer, delivery details and the status buttons.
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Table, date, link, money, useAction, useQuery } from '../kit'
import type { ORDER_STATUSES } from '../../db/shop'
import { orderTone } from './Orders'
import { t } from '../../i18n'

type Status = (typeof ORDER_STATUSES)[number]
const NEXT: Partial<Record<Status, { to: Status; label: string }[]>> = {
  pending_payment: [{ to: 'cancelled', label: t('Cancel (stock back)') }],
  paid: [
    { to: 'shipped', label: t('Shipped') },
    { to: 'cancelled', label: t('Cancel (stock back)') },
    { to: 'refunded', label: t('Refunded (in the payment dashboard)') },
  ],
  shipped: [{ to: 'completed', label: t('Completed') }],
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
  if (!o) return <Card title={t('Order')}>{order.error ? <ErrorText error={order.error} /> : <p className="muted">{t('Loading…')}</p>}</Card>
  return (
    <div className="stack">
      <p>
        <a href={link('/orders')}>{t('← Orders')}</a>
      </p>
      <Card
        title={t('Order #{id}', { id: o.id })}
        actions={
          <>
            <Badge tone={orderTone(o.status)}>{t(o.status.replace('_', ' '))}</Badge>
            {o.status === 'pending_payment' && o.provider === 'manual' && (
              <Button disabled={paid.busy} onClick={() => paid.run()}>
                {t('Mark paid')}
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
            { label: t('Customer'), value: o.contact ? <a href={link('/contacts/:id', { id: o.contact.id })}>{o.contact.name}</a> : '—' },
            { label: t('E-mail'), value: o.contact?.email },
            { label: t('Deliver to'), value: `${o.shipName}, ${o.shipPhone}, ${o.shipAddress}` },
            { label: t('Comment'), value: o.comment },
            { label: t('Payment'), value: `${t(o.provider)}${o.paymentId ? ` · ${o.paymentId}` : ''}${o.paidAt ? ` · ${t('paid {when}', { when: date(o.paidAt) })}` : ''}` },
            { label: t('Placed'), value: date(o.createdAt) },
          ]}
        />
      </Card>
      <Card title={t('Items')}>
        <Table
          rows={o.items}
          columns={[
            { key: 'name', title: t('Product'), render: (i) => i.name },
            { key: 'qty', title: t('Qty'), render: (i) => i.qty },
            { key: 'price', title: t('Price'), render: (i) => money(i.priceCents, o.currency) },
            { key: 'sum', title: t('Sum'), render: (i) => money(i.priceCents * i.qty, o.currency) },
          ]}
        />
        <p>
          <strong>{t('Total: {sum}', { sum: money(o.totalCents, o.currency) })}</strong>
        </p>
      </Card>
    </div>
  )
}
