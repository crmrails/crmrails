// One invoice, quote or credit note: /#/invoices/<id> (crmrails add invoices). A draft's lines are written here; then it is
// sent (by e-mail, an invoice with a pay link), paid in parts, credited, or a quote is accepted and made an invoice.
// The sums come from the server (app/api/_invoices.ts); this page never computes money itself.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Button, Card, ConfirmButton, DetailList, ErrorText, Field, Input, PageHeader, Select, Skeleton, Table, date, link, money, toast, useAction, useQuery } from '../kit'
import { PaymentsTab } from '../PaymentsTab'
import { KIND_LABEL, statusBadge } from './Invoices'
import { t } from '../../i18n'

const emptyLine = { description: '', quantity: '1', unit: '', discount: '', taxRateId: '' }
const percent = (bp: number) => (bp ? `${bp / 100} %` : '')

export function InvoiceCard() {
  const { id } = useParams<{ id: string }>()
  const row = useQuery(() => call(client.api.invoices[':id'].$get({ param: { id } })), [id])
  const rates = useQuery(() => call(client.api['tax-rates'].$get()))
  const [line, setLine] = useState(emptyLine)
  const [editing, setEditing] = useState<number | null>(null)
  const [paid, setPaid] = useState('')
  const [shared, setShared] = useState<string | null>(null)
  const after = (r: unknown) => {
    row.reload()
    return r
  }
  const lineJson = (l: typeof emptyLine) => ({
    description: l.description,
    quantity: Number(l.quantity),
    unitCents: Math.round(Number(l.unit) * 100),
    discountPercent: l.discount === '' ? 0 : Number(l.discount),
    taxRateId: l.taxRateId === '' ? null : Number(l.taxRateId),
  })
  const saveLine = useAction(async () => {
    if (editing) await call(client.api.invoices[':id'].lines[':lineId'].$patch({ param: { id, lineId: String(editing) }, json: lineJson(line) }))
    else await call(client.api.invoices[':id'].lines.$post({ param: { id }, json: lineJson(line) }))
    setLine(emptyLine)
    setEditing(null)
    row.reload()
  })
  const removeLine = useAction(async (lineId: number) => after(await call(client.api.invoices[':id'].lines[':lineId'].$delete({ param: { id, lineId: String(lineId) } }))))
  const send = useAction(async () => {
    const r = await call(client.api.invoices[':id'].send.$post({ param: { id } }))
    toast(t('Sent to {n} people', { n: r?.mailed ?? 0 }))
    row.reload()
  })
  const act = useAction(async (what: 'void' | 'accept' | 'decline') => after(await call(client.api.invoices[':id'][what].$post({ param: { id } }))))
  const toInvoice = useAction(async () => {
    const made = await call(client.api.invoices[':id'].invoice.$post({ param: { id } }))
    window.location.hash = `/invoices/${made!.id}`
  })
  const credit = useAction(async () => {
    const made = await call(client.api.invoices[':id'].credit.$post({ param: { id }, json: {} }))
    window.location.hash = `/invoices/${made!.id}`
  })
  const markPaid = useAction(async () => {
    await call(client.api.invoices[':id']['mark-paid'].$post({ param: { id }, json: { amountCents: Math.round(Number(paid) * 100) } }))
    setPaid('')
    row.reload()
  })
  const share = useAction(async () => setShared((await call(client.api.invoices[':id'].link.$post({ param: { id } })))!.link))

  const r = row.data
  if (!r) return <Card title={t('Invoice')}>{row.error ? <ErrorText error={row.error} /> : <Skeleton />}</Card>
  const draft = r.status === 'draft'
  const open = r.kind === 'invoice' && (r.status === 'sent' || r.status === 'partly_paid')
  /** A sent invoice, paid or not, can be credited. */
  const creditable = open || (r.kind === 'invoice' && r.status === 'paid')
  const set = (k: keyof typeof emptyLine) => (e: { target: { value: string } }) => setLine({ ...line, [k]: e.target.value })
  const submitLine = (e: FormEvent) => {
    e.preventDefault()
    saveLine.run()
  }
  const submitPaid = (e: FormEvent) => {
    e.preventDefault()
    markPaid.run()
  }
  const rateOptions = [{ value: '', label: t('No tax') }, ...(rates.data ?? []).filter((x) => x.active).map((x) => ({ value: x.id, label: `${x.name} ${x.rateBp / 100} %${x.inclusive ? ` (${t('included')})` : ''}` }))]
  const taxes = Array.isArray(r.taxes) ? r.taxes : []
  const sums = [
    ...(r.discountCents ? [{ label: t('Discounts'), value: money(-r.discountCents) }] : []),
    { label: t('Subtotal'), value: r.subtotalCents == null ? '' : money(r.subtotalCents) },
    ...taxes.map((x) => ({ label: `${x.name || t('Tax')} ${percent(x.rateBp)}${x.inclusive ? ` (${t('included')})` : ''}`, value: money(x.taxCents) })),
    { label: t('Total'), value: r.totalCents == null ? '' : money(r.totalCents) },
    ...(r.kind === 'invoice' && r.paidCents ? [{ label: t('Paid'), value: money(r.paidCents) }] : []),
    ...(r.kind === 'invoice' && r.creditedCents ? [{ label: t('Credited'), value: money(r.creditedCents) }] : []),
    ...(r.owedCents != null && r.status !== 'draft' && r.status !== 'void' ? [{ label: t('Amount due'), value: money(r.owedCents) }] : []),
  ]

  return (
    <div className="cr-stack">
      <PageHeader
        back={{ href: link('/invoices'), label: t('Invoices') }}
        title={`${t(KIND_LABEL[r.kind] ?? r.kind)} ${r.number}`}
        badge={statusBadge(r.status)}
        actions={
          <>
            <a className="cr-btn" href={`/api/invoices/${r.id}/print`} target="_blank" rel="noreferrer">
              {t('Print')}
            </a>
            <a className="cr-btn" href={`/api/invoices/${r.id}/pdf`} target="_blank" rel="noreferrer">
              {t('Download PDF')}
            </a>
            {(draft || r.status === 'sent' || r.status === 'partly_paid') && (
              <Button icon="mail" busy={send.busy} onClick={() => send.run()}>
                {draft ? t('Send') : t('Send again')}
              </Button>
            )}
            {r.kind === 'quote' && r.status === 'sent' && (
              <>
                <Button variant="secondary" onClick={() => act.run('accept')}>
                  {t('Accepted')}
                </Button>
                <Button variant="secondary" onClick={() => act.run('decline')}>
                  {t('Declined')}
                </Button>
              </>
            )}
            {r.kind === 'quote' && (r.status === 'sent' || r.status === 'accepted') && <Button onClick={() => toInvoice.run()}>{t('Make an invoice')}</Button>}
            {creditable && (
              <ConfirmButton title={t('Credit the whole invoice?')} text={t('A credit note is issued for every line; it lowers what is owed.')} confirm={t('Credit note')} onConfirm={() => credit.run()}>
                {t('Credit note')}
              </ConfirmButton>
            )}
            {(draft || r.status === 'sent') && !r.paidCents && !r.creditedCents && (
              <ConfirmButton title={t('Void this document?')} text={t('It keeps its number and stays in the list as void.')} confirm={t('Void')} onConfirm={() => act.run('void')}>
                {t('Void')}
              </ConfirmButton>
            )}
          </>
        }
      />
      <ErrorText error={send.error ?? act.error ?? toInvoice.error ?? credit.error ?? removeLine.error} />
      <Card title={t('Details')}>
        <DetailList
          items={[
            { label: t('__CUSTOMER_TITLE__'), value: r.customerName ? <a href={link('/__CUSTOMERS__/:id', { id: r.customerId })}>{r.customerName}</a> : '' },
            { label: t('Date'), value: date(r.issuedOn) },
            { label: r.kind === 'quote' ? t('Valid until') : t('Due'), value: r.dueOn ? date(r.dueOn) : '' },
            ...(r.creditFor ? [{ label: t('Credit note for'), value: <a href={link('/invoices/:id', { id: r.creditFor })}>{r.note}</a> }] : []),
            ...(r.quoteId ? [{ label: t('From the quote'), value: <a href={link('/invoices/:id', { id: r.quoteId })}>#{r.quoteId}</a> }] : []),
            ...(r.note && !r.creditFor ? [{ label: t('Note'), value: r.note }] : []),
          ]}
        />
      </Card>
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
            {
              key: 'x',
              title: '',
              render: (l) =>
                draft ? (
                  <div className="cr-row">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="pencil"
                      onClick={() => {
                        setEditing(l.id)
                        setLine({ description: l.description, quantity: String((l.qtyMilli ?? 0) / 1000), unit: String((l.unitCents ?? 0) / 100), discount: String((l.discountBp ?? 0) / 100), taxRateId: l.taxRateId == null ? '' : String(l.taxRateId) })
                      }}
                    >
                      {t('Edit')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => removeLine.run(l.id)}>
                      {t('Remove')}
                    </Button>
                  </div>
                ) : null,
            },
          ]}
        />
        <DetailList items={sums.map((s) => ({ label: s.label, value: s.value }))} />
        {draft && (
          <form onSubmit={submitLine} className="cr-form-grid">
            <Field label={t('Description')}>
              <Input value={line.description} onChange={set('description')} required />
            </Field>
            <Field label={t('Qty')}>
              <Input type="number" step="0.001" value={line.quantity} onChange={set('quantity')} required />
            </Field>
            <Field label={t('Unit price')}>
              <Input type="number" step="0.01" value={line.unit} onChange={set('unit')} required />
            </Field>
            <Field label={t('Discount, %')}>
              <Input type="number" step="0.01" min="0" max="100" value={line.discount} onChange={set('discount')} />
            </Field>
            <Field label={t('Tax')}>
              <Select value={line.taxRateId} onChange={set('taxRateId')} options={rateOptions} />
            </Field>
            <ErrorText error={saveLine.error} />
            <div className="cr-actions">
              <Button icon={editing ? undefined : 'plus'} busy={saveLine.busy}>
                {editing ? t('Save') : t('Add a line')}
              </Button>
              {editing && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => {
                    setEditing(null)
                    setLine(emptyLine)
                  }}
                >
                  {t('Cancel')}
                </Button>
              )}
            </div>
          </form>
        )}
      </Card>
      {r.kind === 'invoice' && r.status !== 'draft' && r.status !== 'void' && (
        <Card title={t('Payments')}>
          <div className="cr-stack">
            <PaymentsTab table="invoices" id={r.id} />
            {open && (
              <form onSubmit={submitPaid} className="cr-form-grid">
                <Field label={t('Paid outside the app (bank transfer, cash)')}>
                  <Input type="number" step="0.01" min="0.01" value={paid} onChange={(e) => setPaid(e.target.value)} required />
                </Field>
                <ErrorText error={markPaid.error ?? share.error} />
                <div className="cr-actions">
                  <Button busy={markPaid.busy}>{t('Record payment')}</Button>
                  <Button type="button" variant="secondary" icon="link" onClick={() => share.run()}>
                    {t('Pay link')}
                  </Button>
                </div>
              </form>
            )}
            {shared && <p>{t('Send this link; whoever opens it can pay: {link}', { link: shared })}</p>}
          </div>
        </Card>
      )}
    </div>
  )
}
