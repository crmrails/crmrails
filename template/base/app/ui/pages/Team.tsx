import { useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ConfirmButton, ErrorText, Field, Input, PageHeader, Select, Table, date, useAction, useQuery, valueLabel } from '../kit'
import { ROLES, type Role } from '../../db/auth'
import { useUser } from '../App'
import { t } from '../../i18n'

export function Team() {
  const me = useUser()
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
  // A role is changed by another admin, never one's own; the Activity log records who changed it.
  const setRole = useAction(async (id: number, role: Role) => {
    await call(client.api.users[':id'].$patch({ param: { id: String(id) }, json: { role } }))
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
    <div className="cr-stack">
      <PageHeader title={t('Team')} count={team.data?.length} />
      <ErrorText error={team.error ?? remove.error ?? setRole.error} />
      <Table
          rows={team.data}
          columns={[
            { key: 'name', title: t('Name'), render: (u) => u.name },
            { key: 'email', title: t('Email'), render: (u) => u.email },
            {
              key: 'role',
              title: t('Role'),
              render: (u) =>
                u.id === me.id ? (
                  <Badge tone={u.role === 'admin' ? 'accent' : 'neutral'}>{valueLabel(u.role)}</Badge>
                ) : (
                  <Select aria-label={t('Role of {name}', { name: u.name })} value={u.role} disabled={setRole.busy} onChange={(e) => setRole.run(u.id, e.target.value as Role)} options={ROLES.map((r) => ({ value: r, label: valueLabel(r) }))} />
                ),
            },
            { key: '2fa', title: t('Phone code at sign-in'), render: (u) => (u.twoFactor ? t('on') : t('off')) },
            { key: 'since', title: t('Since'), render: (u) => date(u.createdAt) },
            { key: 'x', title: '', render: (u) => <ConfirmButton small title={t('Remove {name} from the team?', { name: u.name })} text={t('They can no longer sign in. Their rows stay.')} confirm={t('Remove')} onConfirm={() => remove.run(u.id)}>{t('Remove')}</ConfirmButton> },
          ]}
        />
      <Card title={t('Invite a person')}>
        <form onSubmit={submit} className="cr-form-grid">
          <Field label={t('Name')}>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </Field>
          <Field label={t('Email')}>
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
          </Field>
          <Field label={t('Role')}>
            <Select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as Role })} options={ROLES.map((r) => ({ value: r, label: valueLabel(r) }))} />
          </Field>
          <Button icon="mail" busy={invite.busy}>{t('Send the invite')}</Button>
        </form>
        <ErrorText error={invite.error} />
        {sent && (
          <div className="cr-stack" style={{ marginTop: 'var(--space-4)' }}>
            <p className="cr-muted">{t('An e-mail with a link went to {email}. The link works once, for 7 days; you can also pass it on yourself:', { email: sent.email })}</p>
            <code>{sent.link}</code>
          </div>
        )}
      </Card>
      {!!pending.data?.length && (
        <Card title={t('Invited, not joined yet')} flush>
          <ErrorText error={pending.error ?? revoke.error} />
          <Table
            rows={pending.data}
            columns={[
              { key: 'name', title: t('Name'), render: (i) => i.name },
              { key: 'email', title: t('Email'), render: (i) => i.email },
              { key: 'role', title: t('Role'), render: (i) => valueLabel(i.role) },
              { key: 'until', title: t('Link works until'), render: (i) => date(i.expiresAt) },
              { key: 'x', title: '', render: (i) => <Button variant="secondary" size="sm" onClick={() => revoke.run(i.id)}>{t('Cancel the invite')}</Button> },
            ]}
          />
        </Card>
      )}
    </div>
  )
}
