import { client, call } from '../api'
import { Badge, ErrorText, PageHeader, Table, dateTime, useQuery } from '../kit'
import { t } from '../../i18n'

const TONE = { created: 'good', updated: 'info', deleted: 'bad' } as const

export function Activity() {
  const log = useQuery(() => call(client.api.activity.$get({ query: {} })))
  return (
    <div className="cr-stack">
      <PageHeader title={t('Activity')} />
      <ErrorText error={log.error} />
      <Table
        rows={log.data}
        empty={t('No changes yet')}
        columns={[
          { key: 'when', title: t('When'), render: (a) => dateTime(a.createdAt) },
          { key: 'who', title: t('Who'), render: (a) => a.userName },
          { key: 'what', title: t('What'), render: (a) => <Badge tone={TONE[a.action]}>{`${a.entity} · ${t(a.action)}`}</Badge> },
          { key: 'summary', title: t('Details'), render: (a) => a.summary },
        ]}
      />
    </div>
  )
}
