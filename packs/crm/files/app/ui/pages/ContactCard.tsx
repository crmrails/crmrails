// The page of one contact: /#/contacts/<id>. Fields with inline edit, the contact's deals and history.
import { useState, type FormEvent, type ReactNode } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, Field, Input, Select, Table, Tabs, date, link, money, useAction, useQuery } from '../kit'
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
  if (!c) return <Card title="Contact">{contact.error ? <ErrorText error={contact.error} /> : <p className="muted">Loading…</p>}</Card>
  const set = (k: keyof NonNullable<typeof form>) => (e: { target: { value: string } }) => form && setForm({ ...form, [k]: e.target.value })

  return (
    <div className="stack">
      <p>
        <a href={link('/contacts')}>← Contacts</a>
      </p>
      <Card
        title={c.name}
        actions={
          <>
            {extraActions(c.id)}
            {!form && (
              <Button variant="ghost" onClick={() => setForm({ name: c.name, email: c.email ?? '', phone: c.phone ?? '', notes: c.notes ?? '', companyId: c.companyId ? String(c.companyId) : '' })}>
                Edit
              </Button>
            )}
          </>
        }
      >
        {form ? (
          <form onSubmit={submit} className="grid">
            <Field label="Name">
              <Input value={form.name} onChange={set('name')} required />
            </Field>
            <Field label="Email">
              <Input type="email" value={form.email} onChange={set('email')} />
            </Field>
            <Field label="Phone">
              <Input value={form.phone} onChange={set('phone')} />
            </Field>
            <Field label="Company">
              <Select value={form.companyId} onChange={set('companyId')} options={[{ value: '', label: '—' }, ...(companies.data ?? []).map((co) => ({ value: co.id, label: co.name }))]} />
            </Field>
            <Field label="Notes">
              <Input value={form.notes} onChange={set('notes')} />
            </Field>
            <ErrorText error={save.error} />
            <div className="row">
              <Button disabled={save.busy}>Save</Button>
              <Button type="button" variant="ghost" onClick={() => setForm(null)}>
                Cancel
              </Button>
            </div>
          </form>
        ) : (
          <DetailList
            items={[
              { label: 'Email', value: c.email },
              { label: 'Phone', value: c.phone },
              { label: 'Company', value: c.companyName },
              { label: 'Notes', value: c.notes },
              { label: 'Added', value: date(c.createdAt) },
            ]}
          />
        )}
      </Card>
      <Card>
        <Tabs
          tabs={[
            {
              key: 'deals',
              title: `Deals${deals.data ? ` (${deals.data.length})` : ''}`,
              content: (
                <>
                  <ErrorText error={deals.error} />
                  <Table
                    rows={deals.data}
                    empty="No deals with this contact"
                    columns={[
                      { key: 'title', title: 'Deal', render: (d) => d.title },
                      { key: 'stage', title: 'Stage', render: (d) => <Badge>{d.stage}</Badge> },
                      { key: 'amount', title: 'Amount', render: (d) => money(d.amountCents) },
                    ]}
                  />
                </>
              ),
            },
            {
              key: 'history',
              title: 'History',
              content: (
                <Table
                  rows={history.data}
                  empty="No changes yet"
                  columns={[
                    { key: 'when', title: 'When', render: (a) => new Date(a.createdAt).toLocaleString() },
                    { key: 'who', title: 'Who', render: (a) => a.userName },
                    { key: 'what', title: 'What', render: (a) => `${a.action}: ${a.summary}` },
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
