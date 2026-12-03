import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Button, Card, ErrorText, Field, Input, Table, date, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

export function Companies() {
  const companies = useQuery(() => call(client.api.companies.$get({ query: {} })))
  const empty = { name: '', website: '', notes: '' }
  const [form, setForm] = useState(empty)
  const add = useAction(async () => {
    await call(client.api.companies.$post({ json: form }))
    setForm(empty)
    companies.reload()
  })
  const remove = useAction(async (id: number) => {
    await call(client.api.companies[':id'].$delete({ param: { id: String(id) } }))
    companies.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  return (
    <div className="stack">
      <Card title={t('Companies')}>
        <ErrorText error={companies.error ?? remove.error} />
        <Table
          rows={companies.data}
          columns={[
            { key: 'name', title: t('Name'), render: (c) => c.name },
            { key: 'website', title: t('Website'), render: (c) => (c.website ? <a href={c.website.startsWith('http') ? c.website : `https://${c.website}`}>{c.website}</a> : null) },
            { key: 'notes', title: t('Notes'), render: (c) => c.notes },
            { key: 'created', title: t('Added'), render: (c) => date(c.createdAt) },
            { key: 'x', title: '', render: (c) => <Button variant="ghost" onClick={() => remove.run(c.id)}>{t('Delete')}</Button> },
          ]}
        />
      </Card>
      <Card title={t('New company')}>
        <form onSubmit={submit} className="grid">
          <Field label={t('Name')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label={t('Website')}>
            <Input value={form.website} onChange={(e) => setForm({ ...form, website: e.target.value })} />
          </Field>
          <Field label={t('Notes')}>
            <Input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </Field>
          <ErrorText error={add.error} />
          <Button disabled={add.busy}>{t('Add company')}</Button>
        </form>
      </Card>
    </div>
  )
}
