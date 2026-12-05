// The invoices and quotes of a __KIND__ account: /#/__KIND__/invoices and /#/__KIND__/invoices/<id> (crmrails add invoices
// --accounts __KIND__). The API (app/api/__KIND__-invoices.ts) answers only their own __CUSTOMER_WORD__'s sent documents.
import { useState } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Button, Card, DetailList, ErrorText, PageHeader, Pager, Skeleton, Table, date, link, money, useAction, useQuery } from '../kit'
import { KIND_LABEL, owed, statusBadge } from './Invoices'
import { t } from '../../i18n'

const PAGE = 50
const percent = (bp: number) => (bp ? `${bp / 100} %` : '')
/** Off to the provider's page (manual payments have none: the invoice tells how to pay). */
const go = (r: { redirectUrl: string | null } | null) => {
  if (r?.redirectUrl) window.location.href = r.redirectUrl
}

export function __Kind__Invoices() {
  const [offset, setOffset] = useState(0)
  const rows = useQuery(() => call(client.api['__KIND__-invoices'].$get({ query: { limit: String(PAGE), offset: String(offset) } })), [offset])
  const pay = useAction(async (id: number) => go(await call(client.api['__KIND__-invoices'][':id'].pay.$post({ param: { id: String(id) } }))))
  return (
    <div className="cr-stack">
      <PageHeader title={t('Invoices')} count={rows.data?.total} />
      <ErrorText error={rows.error ?? pay.error} />
      <Table
        rows={rows.data?.rows}
        empty={t('No documents yet')}
        columns={[
          { key: 'number', title: t('Number'), render: (r) => <a href={link('/__KIND__/invoices/:id', { id: r.id })}>{r.number}</a> },
          { key: 'kind', title: t('Kind'), render: (r) => t(KIND_LABEL[r.kind] ?? r.kind) },
          { key: 'issuedOn', title: t('Date'), render: (r) => date(r.issuedOn) },
          { key: 'status', title: t('Status'), render: (r) => statusBadge(r.status) },
          { key: 'total', title: t('Total'), render: (r) => money(r.totalCents), numeric: true },
          { key: 'owed', title: t('Owed'), render: (r) => (owed(r) ? money(owed(r)) : ''), numeric: true },
          { key: 'x', title: '', render: (r) => (owed(r) > 0 ? <Button size="sm" icon="credit-card" onClick={() => pay.run(r.id)}>{t('Pay {amount}', { amount: money(owed(r)) })}</Button> : null) },
        ]}
      />
      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />
    </div>
  )
}

export function __Kind__Invoice() {
  const { id } = useParams<{ id: string }>()
  const row = useQuery(() => call(client.api['__KIND__-invoices'][':id'].$get({ param: { id } })), [id])
  const pay = useAction(async () => go(await call(client.api['__KIND__-invoices'][':id'].pay.$post({ param: { id } }))))
  const r = row.data
  if (!r) return <Card title={t('Invoice')}>{row.error ? <ErrorText error={row.error} /> : <Skeleton />}</Card>
  const taxes = Array.isArray(r.taxes) ? r.taxes : []
  return (
    <div className="cr-stack">
      <PageHeader
        back={{ href: link('/__KIND__/invoices'), label: t('Invoices') }}
        title={`${t(KIND_LABEL[r.kind] ?? r.kind)} ${r.number}`}
        badge={statusBadge(r.status)}
        actions={
          <>
            <a className="cr-btn" href={`/api/__KIND__-invoices/${r.id}/pdf`} target="_blank" rel="noreferrer">
              {t('Download PDF')}
            </a>
            {r.owedCents != null && r.owedCents > 0 && (r.status === 'sent' || r.status === 'partly_paid') && (
              <Button icon="credit-card" busy={pay.busy} onClick={() => pay.run()}>
                {t('Pay {amount}', { amount: money(r.owedCents) })}
              </Button>
            )}
          </>
        }
      />
      <ErrorText error={pay.error} />
      <Card title={t('Lines')}>
        <Table
          rows={r.lines}
          empty={t('No lines yet')}
          columns={[
            { key: 'description', title: t('Description'), render: (l) => l.description },
            { key: 'qty', title: t('Qty'), render: (l) => (l.qtyMilli == null ? '' : l.qtyMilli / 1000), numeric: true },
            { key: 'unit', title: t('Unit price'), render: (l) => (l.unitCents == null ? '' : money(l.unitCents)), numeric: true },
            { key: 'discount', title: t('Discount'), render: (l) => percent(l.discountBp ?? 0), numeric: true },
            { key: 'tax', title: t('Tax'), render: (l) => `${l.taxName ?? ''} ${percent(l.rateBp ?? 0)}`.trim() },
            { key: 'amount', title: t('Amount'), render: (l) => money((l.inclusive ? l.grossCents : l.netCents) ?? 0), numeric: true },
          ]}
        />
        <DetailList
          items={[
            { label: t('Date'), value: date(r.issuedOn) },
            ...(r.dueOn ? [{ label: r.kind === 'quote' ? t('Valid until') : t('Due'), value: date(r.dueOn) }] : []),
            { label: t('Subtotal'), value: r.subtotalCents == null ? '' : money(r.subtotalCents) },
            ...taxes.map((x) => ({ label: `${x.name || t('Tax')} ${percent(x.rateBp)}`, value: money(x.taxCents) })),
            { label: t('Total'), value: r.totalCents == null ? '' : money(r.totalCents) },
            ...(r.owedCents != null && r.status !== 'void' ? [{ label: t('Amount due'), value: money(r.owedCents) }] : []),
          ]}
        />
      </Card>
    </div>
  )
}
