// The payments of one row, a tab on its record page (crmrails add payments): its charges, paying online now, a pay link
// to send, "Mark paid" for a bank transfer or cash. A payment shows as paid only after the provider confirmed it.
import { useState } from 'react'
import { client, call } from './api'
import { Badge, Button, ErrorText, Table, date, money, useAction, useQuery } from './kit'
import { t } from '../i18n'

export const statusTone = (s: string) => (s === 'paid' ? 'good' : s === 'failed' ? 'bad' : s === 'pending' ? 'info' : 'neutral')
export const isOpen = (s: string) => s === 'due' || s === 'pending' || s === 'failed'
/** How a payment came, in words: 'manual' (marked paid by staff) → "by hand", 'stripe' → "Stripe". */
export const providerName = (provider: string) => (provider === 'manual' ? t('by hand') : provider.charAt(0).toUpperCase() + provider.slice(1))

/** Send the browser to the provider's page, or stay (manual payments have none). */
export const goPay = (r: { redirectUrl: string | null }) => {
  if (r.redirectUrl) window.location.href = r.redirectUrl
}

export function PaymentsTab({ table, id, subscription = false }: { table: string; id: number; subscription?: boolean }) {
  const list = useQuery(() => call(client.api.payments.$get({ query: { table, rowId: String(id) } })), [table, id])
  const setup = useQuery(() => call(client.api.payments.setup.$get()))
  const [link, setLink] = useState<string | null>(null)
  const charge = useAction(async () => {
    await call(client.api.payments.charge.$post({ json: { table, id } }))
    list.reload()
  })
  const pay = useAction(async (pid: number) => goPay(await call(client.api.payments[':id'].pay.$post({ param: { id: String(pid) } }))))
  const subscribe = useAction(async () => goPay(await call(client.api.payments.subscribe.$post({ json: { table, id } }))))
  const share = useAction(async (pid: number) => setLink((await call(client.api.payments[':id'].link.$post({ param: { id: String(pid) } }))).link))
  const markPaid = useAction(async (pid: number) => {
    await call(client.api.payments[':id']['mark-paid'].$post({ param: { id: String(pid) } }))
    list.reload()
  })
  const markRefunded = useAction(async (pid: number) => {
    await call(client.api.payments[':id']['mark-refunded'].$post({ param: { id: String(pid) } }))
    list.reload()
  })
  const online = !!setup.data?.online
  return (
    <div className="cr-stack">
      <ErrorText error={list.error ?? charge.error ?? pay.error ?? subscribe.error ?? share.error ?? markPaid.error ?? markRefunded.error} />
      <Table
        rows={list.data?.rows}
        empty={t('No payments yet')}
        columns={[
          { key: 'period', title: t('For'), render: (p) => p.period || '#' + p.id },
          { key: 'amount', title: t('Amount'), render: (p) => money(p.amountCents, p.currency), numeric: true },
          {
            key: 'status',
            title: t('Status'),
            render: (p) => (
              <>
                <Badge tone={statusTone(p.status)}>{t(p.status)}</Badge> {p.problem && <span className="cr-error">{p.problem}</span>}
              </>
            ),
          },
          { key: 'paidAt', title: t('Paid'), render: (p) => (p.paidAt ? `${date(p.paidAt)} · ${providerName(p.provider)}` : '') },
          {
            key: 'x',
            title: '',
            render: (p) =>
              isOpen(p.status) ? (
                <div className="cr-row">
                  {online && <Button size="sm" icon="credit-card" onClick={() => pay.run(p.id)}>{t('Pay online')}</Button>}
                  <Button variant="secondary" size="sm" onClick={() => share.run(p.id)}>
                    {t('Pay link')}
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => markPaid.run(p.id)}>
                    {t('Mark paid')}
                  </Button>
                </div>
              ) : p.status === 'paid' && p.provider === 'manual' ? (
                <Button variant="secondary" size="sm" onClick={() => markRefunded.run(p.id)}>
                  {t('Mark refunded')}
                </Button>
              ) : null,
          },
        ]}
      />
      <div className="cr-row">
        <Button variant="secondary" icon="plus" onClick={() => charge.run()}>
          {subscription ? t('Charge this month') : t('New charge')}
        </Button>
        {subscription && setup.data?.subscriptions && <Button onClick={() => subscribe.run()}>{t('Card subscription')}</Button>}
      </div>
      {link && <p>{t('Send this link; whoever opens it can pay: {link}', { link })}</p>}
    </div>
  )
}
