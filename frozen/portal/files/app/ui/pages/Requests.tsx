// Staff page: requests customers sent from the portal. Managers see requests of their own contacts.
import { client, call } from '../api'
import { Card, ErrorText, Select, Table, date, link, useAction, useQuery } from '../kit'
import { REQUEST_STATUSES, type RequestStatus } from '../../db/portal'
import { t } from '../../i18n'

export function Requests() {
  const rows = useQuery(() => call(client.api.requests.$get()))
  const move = useAction(async (id: number, status: RequestStatus) => {
    await call(client.api.requests[':id'].$patch({ param: { id: String(id) }, json: { status } }))
    rows.reload()
  })
  return (
    <Card title={t('Customer requests')}>
      <ErrorText error={rows.error ?? move.error} />
      <Table
        rows={rows.data}
        empty={t('No requests yet. Invite a contact to the portal from their contact page.')}
        columns={[
          { key: 'title', title: t('Request'), render: (r) => r.title },
          { key: 'contact', title: t('Customer'), render: (r) => <a href={link('/contacts/:id', { id: r.contactId })}>{r.contactName}</a> },
          { key: 'when', title: t('Sent'), render: (r) => date(r.createdAt) },
          {
            key: 'status',
            title: t('Status'),
            render: (r) => <Select value={r.status} onChange={(e) => move.run(r.id, e.target.value as RequestStatus)} options={REQUEST_STATUSES.map((s) => ({ value: s, label: t(s.replace('_', ' ')) }))} />,
          },
        ]}
      />
    </Card>
  )
}
