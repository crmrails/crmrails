import { client, call } from '../api'
import { Badge, Card, ErrorText, Table, useQuery } from '../kit'

const TONE = { created: 'good', updated: 'info', deleted: 'bad', imported: 'neutral' } as const

export function Activity() {
  const log = useQuery(() => call(client.api.activity.$get({ query: {} })))
  return (
    <Card title="Activity">
      <ErrorText error={log.error} />
      <Table
        rows={log.data}
        empty="No changes yet"
        columns={[
          { key: 'when', title: 'When', render: (a) => new Date(a.createdAt).toLocaleString() },
          { key: 'who', title: 'Who', render: (a) => a.userName },
          { key: 'what', title: 'What', render: (a) => <Badge tone={TONE[a.action]}>{`${a.entity} ${a.action}`}</Badge> },
          { key: 'summary', title: 'Details', render: (a) => a.summary },
        ]}
      />
    </Card>
  )
}
