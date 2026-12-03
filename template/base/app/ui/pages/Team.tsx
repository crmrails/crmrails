import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, Select, Table, date, useAction, useQuery } from '../kit'
import { ROLES, type Role } from '../../db/auth'
import { t } from '../../i18n'

export function Team() {
  const team = useQuery(() => call(client.api.users.$get()))
  const [form, setForm] = useState({ name: '', email: '', password: '', role: 'manager' as Role })
  const add = useAction(async () => {
    await call(client.api.users.$post({ json: form }))
    setForm({ name: '', email: '', password: '', role: 'manager' })
    team.reload()
  })
  const remove = useAction(async (id: number) => {
    await call(client.api.users[':id'].$delete({ param: { id: String(id) } }))
    team.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    add.run()
  }
  return (
    <div className="stack">
      <Card title={t('Team')}>
        <ErrorText error={team.error ?? remove.error} />
        <Table
          rows={team.data}
          columns={[
            { key: 'name', title: t('Name'), render: (u) => u.name },
            { key: 'email', title: t('Email'), render: (u) => u.email },
            { key: 'role', title: t('Role'), render: (u) => <Badge tone={u.role === 'admin' ? 'info' : 'neutral'}>{t(u.role)}</Badge> },
            { key: 'since', title: t('Since'), render: (u) => date(u.createdAt) },
            { key: 'x', title: '', render: (u) => <Button variant="ghost" onClick={() => remove.run(u.id)}>{t('Remove')}</Button> },
          ]}
        />
      </Card>
      <Card title={t('Add a person')}>
        <form onSubmit={submit} className="grid">
          <Field label={t('Name')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          </Field>
          <Field label={t('Temporary password')}>
            <Input value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} minLength={8} required />
          </Field>
          <Field label={t('Role')}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })} options={ROLES.map((r) => ({ value: r, label: t(r) }))} />
          </Field>
          <ErrorText error={add.error} />
          <Button disabled={add.busy}>{t('Add')}</Button>
        </form>
      </Card>
    </div>
  )
}
