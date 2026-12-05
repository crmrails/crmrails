// Tax rates: /#/tax-rates (crmrails add invoices). Every signed-in user sees them; app/rights.ts says who adds and changes
// them (admins). A line keeps a copy of its rate, so a change here does not change documents already made.
import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Select, Table, link, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const empty = { name: '', percent: '', inclusive: 'no', isDefault: 'no' }

export function TaxRates() {
  const rows = useQuery(() => call(client.api['tax-rates'].$get()))
  const [form, setForm] = useState(empty)
  const add = useAction(async () => {
    await call(client.api['tax-rates'].$post({ json: { name: form.name, percent: Number(form.percent), inclusive: form.inclusive === 'yes', isDefault: form.isDefault === 'yes' } }))
    setForm(empty)
    rows.reload()
  })
  const change = useAction(async (id: number, json: { active?: boolean; isDefault?: boolean }) => {
    await call(client.api['tax-rates'][':id'].$patch({ param: { id: String(id) }, json }))
    rows.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  const set = (k: keyof typeof empty) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })
  const yesNo = [
    { value: 'no', label: t('no') },
    { value: 'yes', label: t('yes') },
  ]
  return (
    <div className="cr-stack">
      <PageHeader back={{ href: link('/invoices'), label: t('Invoices') }} title={t('Tax rates')} count={rows.data?.length} />
      <ErrorText error={rows.error ?? change.error} />
      <Table
        rows={rows.data}
        empty={t('No tax rates yet')}
        columns={[
          { key: 'name', title: t('Name'), render: (r) => r.name },
          { key: 'rate', title: t('Tax rate'), render: (r) => `${r.rateBp / 100} %`, numeric: true },
          { key: 'inclusive', title: t('Included in prices'), render: (r) => (r.inclusive ? t('yes') : t('no')) },
          { key: 'state', title: t('Status'), render: (r) => <>{r.isDefault && <Badge tone="good">{t('default')}</Badge>} {!r.active && <Badge>{t('off')}</Badge>}</> },
          {
            key: 'x',
            title: '',
            render: (r) => (
              <div className="cr-row">
                {!r.isDefault && r.active && (
                  <Button size="sm" variant="secondary" onClick={() => change.run(r.id, { isDefault: true })}>
                    {t('Make default')}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => change.run(r.id, { active: !r.active })}>
                  {r.active ? t('Switch off') : t('Switch on')}
                </Button>
              </div>
            ),
          },
        ]}
      />
      <Card title={t('New tax rate')}>
        <form onSubmit={submit} className="cr-form-grid">
          <Field label={t('Name')}>
            <Input value={form.name} onChange={set('name')} required placeholder={t('VAT')} />
          </Field>
          <Field label={t('Rate, %')}>
            <Input type="number" step="0.01" min="0" max="100" value={form.percent} onChange={set('percent')} required />
          </Field>
          <Field label={t('Included in prices')}>
            <Select value={form.inclusive} onChange={set('inclusive')} options={yesNo} />
          </Field>
          <Field label={t('Default for new lines')}>
            <Select value={form.isDefault} onChange={set('isDefault')} options={yesNo} />
          </Field>
          <ErrorText error={add.error} />
          <Button icon="plus" busy={add.busy}>
            {t('Add')}
          </Button>
        </form>
      </Card>
    </div>
  )
}
