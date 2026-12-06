// Every payment the user may see (crmrails add payments): /#/payments. Each opens the record it is for.
import { useState } from 'react'
import { client, call } from '../api'
import { Badge, Card, ErrorText, Pager, Select, Table, date, link, money, useQuery } from '../kit'
import { providerName, statusTone } from '../PaymentsTab'
import { t } from '../../i18n'

const PAGE = 50
const STATUSES = ['due', 'pending', 'paid', 'failed', 'refunded'] as const

export function Payments() {
  const [status, setStatus] = useState<'' | (typeof STATUSES)[number]>('')
  const [offset, setOffset] = useState(0)
  const rows = useQuery(() => call(client.api.payments.$get({ query: { status: status || undefined, limit: String(PAGE), offset: String(offset) } })), [status, offset])
  return (
    <Card
      title={t('Payments')}
      actions={
        <Select
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as typeof status)
            setOffset(0)
          }}
          options={[{ value: '', label: t('All') }, ...STATUSES.map((s) => ({ value: s, label: t(s) }))]}
        />
      }
    >
      <ErrorText error={rows.error} />
      <Table
        rows={rows.data?.rows}
        empty={t('No payments yet')}
        columns={[
          {
            key: 'what',
            title: t('For'),
            // rowGone: the row was deleted or its table is no longer payable (only admins see these, to refund them).
            render: (p) => (p.rowGone ? `${p.paidTable} #${p.paidId} · ${t('row deleted')}` : <a href={link(`/${p.paidTable}/:id`, { id: p.paidId })}>{`${t(p.paidTable)} #${p.paidId}${p.period ? ` · ${p.period}` : ''}`}</a>),
          },
          { key: 'amount', title: t('Amount'), render: (p) => money(p.amountCents, p.currency) },
          { key: 'status', title: t('Status'), render: (p) => <Badge tone={statusTone(p.status)}>{t(p.status)}</Badge> },
          { key: 'provider', title: t('How paid'), render: (p) => (p.status === 'paid' || p.status === 'refunded' ? providerName(p.provider) : '') },
          { key: 'createdAt', title: t('Added'), render: (p) => date(p.createdAt) },
          { key: 'paidAt', title: t('Paid'), render: (p) => (p.paidAt ? date(p.paidAt) : '') },
        ]}
      />
      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />
    </Card>
  )
}
