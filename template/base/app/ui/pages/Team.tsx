import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, Select, Table, date, useAction, useQuery } from '../kit'
import { ROLES, type Role } from '../../db/auth'
import { t } from '../../i18n'

export function Team() {
  const team = useQuery(() => call(client.api.users.$get()))
  const pending = useQuery(() => call(client.api.users.invites.$get()))
  const [form, setForm] = useState({ name: '', email: '', role: 'manager' as Role })
  const [sent, setSent] = useState<{ email: string; link: string } | null>(null)
  const invite = useAction(async () => {
    const res = await call(client.api.users.invites.$post({ json: form }))
    setSent({ email: res.email, link: res.link })
    setForm({ name: '', email: '', role: 'manager' })
    pending.reload()
  })
  const remove = useAction(async (id: number) => {
    await call(client.api.users[':id'].$delete({ param: { id: String(id) } }))
    team.reload()
  })
  const revoke = useAction(async (id: number) => {
    await call(client.api.users.invites[':id'].$delete({ param: { id: String(id) } }))
    pending.reload()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    invite.run()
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
            { key: '2fa', title: t('Two-factor sign-in'), render: (u) => (u.twoFactor ? t('on') : t('off')) },
            { key: 'since', title: t('Since'), render: (u) => date(u.createdAt) },
            { key: 'x', title: '', render: (u) => <Button variant="ghost" onClick={() => remove.run(u.id)}>{t('Remove')}</Button> },
          ]}
        />
      </Card>
      <Card title={t('Invite a person')}>
        <form onSubmit={submit} className="grid">
          <Field label={t('Name')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          </Field>
          <Field label={t('Role')}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })} options={ROLES.map((r) => ({ value: r, label: t(r) }))} />
          </Field>
          <Button disabled={invite.busy}>{t('Send the invite')}</Button>
        </form>
        <ErrorText error={invite.error} />
        {sent && (
          <div className="stack">
            <p className="muted">{t('An e-mail with a link went to {email}. The link works once, for 7 days; you can also pass it on yourself:', { email: sent.email })}</p>
            <code>{sent.link}</code>
          </div>
        )}
      </Card>
      {!!pending.data?.length && (
        <Card title={t('Invited, not joined yet')}>
          <ErrorText error={pending.error ?? revoke.error} />
          <Table
            rows={pending.data}
            columns={[
              { key: 'name', title: t('Name'), render: (i) => i.name },
              { key: 'email', title: t('Email'), render: (i) => i.email },
              { key: 'role', title: t('Role'), render: (i) => t(i.role) },
              { key: 'until', title: t('Link works until'), render: (i) => date(i.expiresAt) },
              { key: 'x', title: '', render: (i) => <Button variant="ghost" onClick={() => revoke.run(i.id)}>{t('Cancel the invite')}</Button> },
            ]}
          />
        </Card>
      )}
    </div>
  )
}
