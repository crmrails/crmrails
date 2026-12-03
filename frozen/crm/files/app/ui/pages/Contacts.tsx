import { useState, type ChangeEvent, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, Select, Table, link, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

type Form = { id: number | null; name: string; email: string; phone: string; companyId: string; notes: string }
const empty: Form = { id: null, name: '', email: '', phone: '', companyId: '', notes: '' }

export function Contacts() {
  const [q, setQ] = useState('')
  const contacts = useQuery(() => call(client.api.contacts.$get({ query: q ? { q } : {} })), [q])
  const companies = useQuery(() => call(client.api.companies.$get({ query: {} })))
  const [form, setForm] = useState<Form>(empty)
  const [imported, setImported] = useState<string | null>(null)

  const save = useAction(async () => {
    const json = { name: form.name, email: form.email, phone: form.phone, notes: form.notes, companyId: form.companyId ? Number(form.companyId) : null }
    if (form.id) await call(client.api.contacts[':id'].$patch({ param: { id: String(form.id) }, json }))
    else await call(client.api.contacts.$post({ json }))
    setForm(empty)
    contacts.reload()
  })
  const remove = useAction(async (id: number) => {
    await call(client.api.contacts[':id'].$delete({ param: { id: String(id) } }))
    contacts.reload()
  })
  const importCsv = useAction(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    const r = await call(client.api.contacts.import.$post({ json: { csv: await file.text() } }))
    setImported(t('Imported {imported}, skipped {skipped}', { imported: r.imported, skipped: r.skipped }) + (r.problems.length ? ': ' + r.problems.join('; ') : ''))
    contacts.reload()
    companies.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.run()
  }
  const set = (k: keyof Form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value })

  return (
    <div className="stack">
      <Card
        title={t('Contacts')}
        actions={
          <>
            <Input placeholder={t('Search name, email, phone')} value={q} onChange={(e) => setQ(e.target.value)} />
            <a className="btn btn-ghost" href="/api/contacts/export.csv">
              {t('Export CSV')}
            </a>
            <label className="btn btn-ghost">
              {t('Import CSV')}
              <input type="file" accept=".csv,text/csv" hidden onChange={importCsv.run} />
            </label>
          </>
        }
      >
        <ErrorText error={contacts.error ?? remove.error ?? importCsv.error} />
        {imported && <p className="muted">{imported}</p>}
        <Table
          rows={contacts.data}
          columns={[
            { key: 'name', title: t('Name'), render: (c) => <a href={link('/contacts/:id', { id: c.id })}>{c.name}</a> },
            { key: 'email', title: t('Email'), render: (c) => c.email },
            { key: 'phone', title: t('Phone'), render: (c) => c.phone },
            { key: 'company', title: t('Company'), render: (c) => c.companyName },
            {
              key: 'x',
              title: '',
              render: (c) => (
                <div className="row">
                  <Button
                    variant="ghost"
                    onClick={() =>
                      setForm({ id: c.id, name: c.name, email: c.email ?? '', phone: c.phone ?? '', notes: c.notes ?? '', companyId: c.companyId ? String(c.companyId) : '' })
                    }
                  >
                    {t('Edit')}
                  </Button>
                  <Button variant="ghost" onClick={() => remove.run(c.id)}>
                    {t('Delete')}
                  </Button>
                </div>
              ),
            },
          ]}
        />
      </Card>
      <Card title={form.id ? t('Edit contact') : t('New contact')}>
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
            <Select value={form.companyId} onChange={set('companyId')} options={[{ value: '', label: '—' }, ...(companies.data ?? []).map((c) => ({ value: c.id, label: c.name }))]} />
          </Field>
          <Field label={t('Notes')}>
            <Input value={form.notes} onChange={set('notes')} />
          </Field>
          <ErrorText error={save.error} />
          <div className="row">
            <Button disabled={save.busy}>{form.id ? t('Save') : t('Add contact')}</Button>
            {form.id && (
              <Button type="button" variant="ghost" onClick={() => setForm(empty)}>
                {t('Cancel')}
              </Button>
            )}
          </div>
        </form>
      </Card>
    </div>
  )
}
