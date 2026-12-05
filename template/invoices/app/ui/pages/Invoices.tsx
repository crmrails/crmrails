// Invoices, quotes and credit notes: the list with filters and what is owed, a form for a new one (crmrails add invoices).
// Each row opens /#/invoices/<id>, where its lines are written and it is sent, paid, credited or turned into an invoice.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Pager, SearchInput, Select, Table, date, link, money, useAction, useQuery, type Tone } from '../kit'
import { t } from '../../i18n'

const PAGE = 50
export const KIND_LABEL: Record<string, string> = { invoice: 'Invoice', quote: 'Quote', credit: 'Credit note' }
export const STATUS_LABEL: Record<string, string> = { draft: 'draft', sent: 'sent', partly_paid: 'partly paid', paid: 'paid', void: 'void', accepted: 'accepted', declined: 'declined' }
const TONE: Record<string, Tone> = { draft: 'gray', sent: 'blue', partly_paid: 'amber', paid: 'good', void: 'neutral', accepted: 'good', declined: 'bad' }
export const statusBadge = (s: string) => <Badge tone={TONE[s] ?? 'neutral'}>{t(STATUS_LABEL[s] ?? s)}</Badge>
/** What is still owed on an invoice of the list. */
export const owed = (r: { kind: string; status: string; totalCents: number; paidCents: number; creditedCents: number }) => (r.kind === 'invoice' && (r.status === 'sent' || r.status === 'partly_paid') ? r.totalCents - r.paidCents - r.creditedCents : 0)
const noFilter = { q: '', kind: '', status: '', customerId: '', overdue: '' }
/** Tables invoices are made from (crmrails add invoices --from <table>): a button each on the page of a __CUSTOMER_WORD__. */
const SOURCES: { source: string; what: string }[] = [
  // crmrails:invoice-sources-ui
]

export function Invoices() {
  const [filter, setFilter] = useState(noFilter)
  const [offset, setOffset] = useState(0)
  const rows = useQuery(
    () =>
      call(
        client.api.invoices.$get({
          query: {
            q: filter.q || undefined,
            kind: (filter.kind || undefined) as 'invoice' | 'quote' | 'credit' | undefined,
            status: (filter.status || undefined) as 'draft' | undefined,
            customerId: filter.customerId || undefined,
            overdue: filter.overdue ? '1' : undefined,
            limit: String(PAGE),
            offset: String(offset),
          },
        }),
      ),
    [filter, offset],
  )
  const summary = useQuery(() => call(client.api.invoices.summary.$get()))
  const customers = useQuery(() => call(client.api.__CUSTOMERS__.$get({ query: { limit: '500' } })))
  const [form, setForm] = useState({ kind: 'invoice', customerId: '' })
  const add = useAction(async () => {
    const made = await call(client.api.invoices.$post({ json: { kind: form.kind as 'invoice' | 'quote', customerId: Number(form.customerId) } }))
    window.location.hash = `/invoices/${made!.id}`
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  const narrow = (k: keyof typeof noFilter) => (e: { target: { value: string } }) => {
    setFilter({ ...filter, [k]: e.target.value })
    setOffset(0)
  }
  const s = summary.data
  return (
    <div className="cr-stack">
      <PageHeader
        title={t('Invoices')}
        count={rows.data?.total}
        description={s && s.owedCents != null ? t('Owed on {n} open invoices: {amount}; overdue: {late}', { n: s.open, amount: money(s.owedCents), late: money(s.overdueCents ?? 0) }) : undefined}
        actions={
          <a className="cr-btn" href={link('/tax-rates')}>
            {t('Tax rates')}
          </a>
        }
      />
      <div className="cr-toolbar">
        <SearchInput value={filter.q} onChange={narrow('q')} placeholder={t('Number')} />
        <Field label={t('Kind')}>
          <Select value={filter.kind} onChange={narrow('kind')} options={[{ value: '', label: t('All') }, ...Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label: t(label) }))]} />
        </Field>
        <Field label={t('Status')}>
          <Select value={filter.status} onChange={narrow('status')} options={[{ value: '', label: t('All') }, ...Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label: t(label) }))]} />
        </Field>
        <Field label={t('__CUSTOMER_TITLE__')}>
          <Select value={filter.customerId} onChange={narrow('customerId')} options={[{ value: '', label: t('All') }, ...(customers.data?.rows ?? []).map((c) => ({ value: c.id, label: String(c.__NAME__) }))]} />
        </Field>
        <Field label={t('Overdue')}>
          <Select value={filter.overdue} onChange={narrow('overdue')} options={[{ value: '', label: t('All') }, { value: '1', label: t('Overdue') }]} />
        </Field>
      </div>
      <ErrorText error={rows.error} />
      <InvoiceTable rows={rows.data?.rows} />
      <Pager offset={offset} limit={PAGE} total={rows.data?.total} onMove={setOffset} />
      <Card title={t('New document')}>
        <form onSubmit={submit} className="cr-form-grid">
          <Field label={t('Kind')}>
            <Select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} options={[{ value: 'invoice', label: t('Invoice') }, { value: 'quote', label: t('Quote') }]} />
          </Field>
          <Field label={t('__CUSTOMER_TITLE__')}>
            <Select value={form.customerId} onChange={(e) => setForm({ ...form, customerId: e.target.value })} required options={[{ value: '', label: '—' }, ...(customers.data?.rows ?? []).map((c) => ({ value: c.id, label: String(c.__NAME__) }))]} />
          </Field>
          <ErrorText error={add.error} />
          <Button icon="plus" busy={add.busy}>
            {t('Create')}
          </Button>
        </form>
      </Card>
    </div>
  )
}

type Row = { id: number; kind: string; number: string; status: string; customerId: number; customerName?: string | null; issuedOn: string; dueOn: string | null; totalCents: number; paidCents: number; creditedCents: number }

export function InvoiceTable({ rows }: { rows: Row[] | undefined }) {
  return (
    <Table
      rows={rows}
      empty={t('No documents yet')}
      columns={[
        { key: 'number', title: t('Number'), render: (r) => <a href={link('/invoices/:id', { id: r.id })}>{r.number}</a> },
        { key: 'kind', title: t('Kind'), render: (r) => t(KIND_LABEL[r.kind] ?? r.kind) },
        { key: 'customer', title: t('__CUSTOMER_TITLE__'), render: (r) => (r.customerName ? <a href={link('/__CUSTOMERS__/:id', { id: r.customerId })}>{r.customerName}</a> : '') },
        { key: 'issuedOn', title: t('Date'), render: (r) => date(r.issuedOn) },
        { key: 'dueOn', title: t('Due'), render: (r) => (r.dueOn ? date(r.dueOn) : '') },
        { key: 'status', title: t('Status'), render: (r) => statusBadge(r.status) },
        { key: 'total', title: t('Total'), render: (r) => money(r.totalCents), numeric: true },
        { key: 'owed', title: t('Owed'), render: (r) => (owed(r) ? money(owed(r)) : ''), numeric: true },
      ]}
    />
  )
}

/** The documents of one __CUSTOMER_WORD__: a tab on its page, with a new invoice or quote, and invoices made from its records. */
export function InvoicesOfCustomer({ customerId }: { customerId: number }) {
  const rows = useQuery(() => call(client.api.invoices.$get({ query: { customerId: String(customerId), limit: '100' } })), [customerId])
  const open = (id: number) => (window.location.hash = `/invoices/${id}`)
  const add = useAction(async (kind: 'invoice' | 'quote') => open((await call(client.api.invoices.$post({ json: { kind, customerId } })))!.id))
  const fromRecords = useAction(async (source: string) => open((await call(client.api.invoices.from[':source'].$post({ param: { source }, json: { customerId } })))!.id))
  return (
    <div className="cr-stack">
      <ErrorText error={rows.error ?? add.error ?? fromRecords.error} />
      <InvoiceTable rows={rows.data?.rows} />
      <div className="cr-row">
        <Button variant="secondary" icon="plus" onClick={() => add.run('invoice')}>
          {t('New invoice')}
        </Button>
        <Button variant="secondary" icon="plus" onClick={() => add.run('quote')}>
          {t('New quote')}
        </Button>
        {SOURCES.map((s) => (
          <Button key={s.source} variant="secondary" icon="receipt" onClick={() => fromRecords.run(s.source)}>
            {t('Invoice from {what}', { what: t(s.what) })}
          </Button>
        ))}
      </div>
    </div>
  )
}
