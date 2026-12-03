// The page of one contact: /#/contacts/<id>. Fields with inline edit, the contact's deals and history.
import { useState, type FormEvent, type ReactNode } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Field, Input, Select, Table, Tabs, date, dateTime, link, money, useAction, useQuery } from '../kit'
import { t } from '../../i18n'
// crmrails:contact-imports

/** Buttons other packs add to the card (e.g. "Invite to portal"). */
function extraActions(contactId: number): ReactNode[] {
  return [
    // crmrails:contact-actions
  ].map((node, i) => <span key={`${contactId}-${i}`}>{node}</span>)
}

/** Tabs other packs and `crmrails add entity <x> --parent contacts` add after Deals and History. */
function extraTabs(contactId: number): { key: string; title: string; content: ReactNode }[] {
  return [
    // crmrails:contact-tabs
  ]
}

export function ContactCard() {
  const { id } = useParams<{ id: string }>()
  const contact = useQuery(() => call(client.api.contacts[':id'].$get({ param: { id } })), [id])
  const companies = useQuery(() => call(client.api.companies.$get({ query: {} })))
  const deals = useQuery(() => call(client.api.deals.$get({ query: { contactId: id } })), [id])
  const history = useQuery(() => call(client.api.activity.$get({ query: { entity: 'contact', entityId: id } })), [id])
  const [form, setForm] = useState<{ name: string; email: string; phone: string; companyId: string; notes: string } | null>(null)

  const save = useAction(async () => {
    if (!form) return
    const json = { name: form.name, email: form.email, phone: form.phone, notes: form.notes, companyId: form.companyId ? Number(form.companyId) : null }
    await call(client.api.contacts[':id'].$patch({ param: { id }, json }))
    setForm(null)
    contact.reload()
    history.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.run()
  }

  const c = contact.data
  if (!c) return <Card title={t('Contact')}>{contact.error ? <ErrorText error={contact.error} /> : <p className="muted">{t('Loading…')}</p>}</Card>
  const set = (k: keyof NonNullable<typeof form>) => (e: { target: { value: string } }) => form && setForm({ ...form, [k]: e.target.value })

  return (
    <div className="stack">
      <p>
        <a href={link('/contacts')}>{t('← Contacts')}</a>
      </p>
      <Card
        title={c.name}
        actions={
          <>
            {extraActions(c.id)}
            {!form && (
              <Button variant="ghost" onClick={() => setForm({ name: c.name, email: c.email ?? '', phone: c.phone ?? '', notes: c.notes ?? '', companyId: c.companyId ? String(c.companyId) : '' })}>
                {t('Edit')}
              </Button>
            )}
          </>
        }
      >
        {form ? (
          <form onSubmit={submit} className="grid">
            <Field label={t('Name')}>
              <Input value={form.name} onChange={set('name')} required />
            </Field>
            <Field label={t('Email')}>
              <Input type="email" value={form.email} onChange={set('email')} />
            </Field>
            <Field label={t('Phone')}>
              <Input value={form.phone} onChange={set('phone')} />
            </Field>
            <Field label={t('Company')}>
              <Select value={form.companyId} onChange={set('companyId')} options={[{ value: '', label: '—' }, ...(companies.data ?? []).map((co) => ({ value: co.id, label: co.name }))]} />
            </Field>
            <Field label={t('Notes')}>
              <Input value={form.notes} onChange={set('notes')} />
            </Field>
            <ErrorText error={save.error} />
            <div className="row">
              <Button disabled={save.busy}>{t('Save')}</Button>
              <Button type="button" variant="ghost" onClick={() => setForm(null)}>
                {t('Cancel')}
              </Button>
            </div>
          </form>
        ) : (
          <DetailList
            items={[
              { label: t('Email'), value: c.email },
              { label: t('Phone'), value: c.phone },
              { label: t('Company'), value: c.companyName },
              { label: t('Notes'), value: c.notes },
              { label: t('Added'), value: date(c.createdAt) },
            ]}
          />
        )}
      </Card>
      <Card>
        <Tabs
          tabs={[
            {
              key: 'deals',
              title: t('Deals') + (deals.data ? ` (${deals.data.length})` : ''),
              content: (
                <>
                  <ErrorText error={deals.error} />
                  <Table
                    rows={deals.data}
                    empty={t('No deals with this contact')}
                    columns={[
                      { key: 'title', title: t('Deal'), render: (d) => d.title },
                      { key: 'stage', title: t('Stage'), render: (d) => <Badge>{t(d.stage)}</Badge> },
                      { key: 'amount', title: t('Amount'), render: (d) => money(d.amountCents) },
                    ]}
                  />
                </>
              ),
            },
            {
              key: 'history',
              title: t('History'),
              content: (
                <Table
                  rows={history.data}
                  empty={t('No changes yet')}
                  columns={[
                    { key: 'when', title: t('When'), render: (a) => dateTime(a.createdAt) },
                    { key: 'who', title: t('Who'), render: (a) => a.userName },
                    { key: 'what', title: t('What'), render: (a) => `${t(a.action)}: ${a.summary}` },
                  ]}
                />
              ),
            },
            ...extraTabs(c.id),
          ]}
        />
      </Card>
    </div>
  )
}
