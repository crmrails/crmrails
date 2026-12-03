import { useState, type DragEvent, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, Select, money, useAction, useQuery } from '../kit'
import { DEAL_STAGES, type DealStage } from '../../db/crm'
import { t } from '../../i18n'

const STAGE_TITLES: Record<DealStage, string> = { lead: t('Lead'), qualified: t('Qualified'), proposal: t('Proposal'), won: t('Won'), lost: t('Lost') }

export function Deals() {
  const deals = useQuery(() => call(client.api.deals.$get({ query: {} })))
  const contacts = useQuery(() => call(client.api.contacts.$get({ query: {} })))
  const companies = useQuery(() => call(client.api.companies.$get({ query: {} })))
  const [over, setOver] = useState<DealStage | null>(null)
  const empty = { title: '', amount: '', contactId: '', companyId: '' }
  const [form, setForm] = useState(empty)

  const move = useAction(async (id: number, stage: DealStage) => {
    await call(client.api.deals[':id'].$patch({ param: { id: String(id) }, json: { stage } }))
    deals.reload()
  })
  const remove = useAction(async (id: number) => {
    await call(client.api.deals[':id'].$delete({ param: { id: String(id) } }))
    deals.reload()
  })
  const add = useAction(async () => {
    await call(
      client.api.deals.$post({
        json: {
          title: form.title,
          amountCents: Math.round(Number(form.amount || 0) * 100),
          stage: 'lead',
          contactId: form.contactId ? Number(form.contactId) : null,
          companyId: form.companyId ? Number(form.companyId) : null,
        },
      }),
    )
    setForm(empty)
    deals.reload()
  })

  const drop = (stage: DealStage) => (e: DragEvent) => {
    e.preventDefault()
    setOver(null)
    const id = Number(e.dataTransfer.getData('text/plain'))
    const deal = deals.data?.find((d) => d.id === id)
    if (deal && deal.stage !== stage) move.run(id, stage)
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }

  return (
    <div className="stack">
      <Card title={t('Pipeline')}>
        <ErrorText error={deals.error ?? move.error ?? remove.error} />
        <div className="kanban">
          {DEAL_STAGES.map((stage) => {
            const items = (deals.data ?? []).filter((d) => d.stage === stage)
            const total = items.reduce((s, d) => s + d.amountCents, 0)
            return (
              <div
                key={stage}
                className={`lane ${over === stage ? 'over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault()
                  setOver(stage)
                }}
                onDragLeave={() => setOver(null)}
                onDrop={drop(stage)}
              >
                <div className="lane-head">
                  <span>{STAGE_TITLES[stage]}</span>
                  <span className="muted">{money(total)}</span>
                </div>
                {items.map((d) => (
                  <div key={d.id} className="deal" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', String(d.id))}>
                    <strong>{d.title}</strong>
                    <div className="muted">{money(d.amountCents)}</div>
                    <div className="muted">{[d.contactName, d.companyName].filter(Boolean).join(' · ')}</div>
                    <div className="row">
                      <Select
                        value={d.stage}
                        onChange={(e) => move.run(d.id, e.target.value as DealStage)}
                        options={DEAL_STAGES.map((s) => ({ value: s, label: STAGE_TITLES[s] }))}
                      />
                      <Button variant="ghost" onClick={() => remove.run(d.id)}>
                        ✕
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )
          })}
        </div>
      </Card>
      <Card title={t('New deal')}>
        <form onSubmit={submit} className="grid">
          <Field label={t('Title')}>
            <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
          </Field>
          <Field label={t('Amount')}>
            <Input type="number" min="0" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
          </Field>
          <Field label={t('Contact')}>
            <Select
              value={form.contactId}
              onChange={(e) => setForm({ ...form, contactId: e.target.value })}
              options={[{ value: '', label: '—' }, ...(contacts.data ?? []).map((c) => ({ value: c.id, label: c.name }))]}
            />
          </Field>
          <Field label={t('Company')}>
            <Select
              value={form.companyId}
              onChange={(e) => setForm({ ...form, companyId: e.target.value })}
              options={[{ value: '', label: '—' }, ...(companies.data ?? []).map((c) => ({ value: c.id, label: c.name }))]}
            />
          </Field>
          <ErrorText error={add.error} />
          <Button disabled={add.busy}>{t('Add deal')}</Button>
        </form>
      </Card>
    </div>
  )
}
