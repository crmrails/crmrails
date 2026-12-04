// /#/hook-log (admins): what each incoming webhook got. A refused delivery shows why; its body helps fix imports/<source>.json.
import { client, call } from '../api'
import { Badge, ErrorText, PageHeader, Table, dateTime, useQuery } from '../kit'
import { t } from '../../i18n'

const TONE = { stored: 'good', duplicate: 'info', skipped: 'neutral', rejected: 'bad' } as const

export function HookLog() {
  const log = useQuery(() => call(client.api['hook-log'].$get({ query: {} })))
  return (
    <div className="cr-stack">
      <PageHeader title={t('Webhook log')} />
      <ErrorText error={log.error} />
      <Table
        rows={log.data}
        empty={t('No deliveries yet')}
        columns={[
          { key: 'when', title: t('When'), render: (d) => dateTime(d.createdAt) },
          { key: 'source', title: t('Source'), render: (d) => d.source },
          { key: 'status', title: t('Status'), render: (d) => <Badge tone={TONE[d.status]}>{t(d.status)}</Badge> },
          { key: 'row', title: t('Record'), render: (d) => (d.rowId ? <a href={`#/${d.entity}/${d.rowId}`}>{`${d.entity} #${d.rowId}`}</a> : d.entity) },
          { key: 'error', title: t('Details'), render: (d) => d.error ?? <code>{d.payload.slice(0, 200)}</code> },
        ]}
      />
    </div>
  )
}
