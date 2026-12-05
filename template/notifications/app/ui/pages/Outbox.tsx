// The outbox for admins (crmrails add notifications): what the app sent by e-mail, Telegram and SMS, what failed and why.
import { useState } from 'react'
import { client, call } from '../api'
import { Badge, Button, ErrorText, PageHeader, Pager, Select, Table, dateTime, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const PAGE = 50
const STATUSES = ['queued', 'sending', 'sent', 'logged', 'failed', 'limited'] as const
type Status = (typeof STATUSES)[number]
const tone = (s: string) => (s === 'sent' ? 'good' : s === 'failed' ? 'bad' : s === 'limited' ? 'warn' : 'neutral')

export function Outbox() {
  const [status, setStatus] = useState<Status | ''>('')
  const [channel, setChannel] = useState('')
  const [offset, setOffset] = useState(0)
  const list = useQuery(() => call(client.api.outbox.$get({ query: { ...(status ? { status } : {}), ...(channel ? { channel } : {}), limit: String(PAGE), offset: String(offset) } })), [status, channel, offset])
  const retry = useAction(async (id: number) => {
    await call(client.api.outbox[':id'].retry.$post({ param: { id: String(id) } }))
    list.reload()
  })
  return (
    <div className="cr-stack">
      <PageHeader
        title={t('Outbox')}
        count={list.data?.total}
        description={list.data?.failed ? t('{n} not delivered: see the error, fix the setting, then Send again.', { n: list.data.failed }) : t('Every e-mail, Telegram message and SMS the app sent.')}
      />
      <div className="cr-row">
        <Select
          aria-label={t('Status')}
          value={status}
          onChange={(e) => {
            setOffset(0)
            setStatus(e.target.value as Status | '')
          }}
          options={[{ value: '', label: t('All') }, ...STATUSES.map((s) => ({ value: s, label: t(s) }))]}
        />
        <Select
          aria-label={t('Channel')}
          value={channel}
          onChange={(e) => {
            setOffset(0)
            setChannel(e.target.value)
          }}
          options={[{ value: '', label: t('All') }, { value: 'email', label: t('E-mail') }, { value: 'telegram', label: t('Telegram') }, { value: 'sms', label: t('SMS') }]}
        />
      </div>
      <ErrorText error={list.error ?? retry.error} />
      <Table
        rows={list.data?.rows}
        empty={t('Nothing sent yet')}
        columns={[
          { key: 'when', title: t('When'), render: (r) => dateTime(r.createdAt) },
          { key: 'channel', title: t('Channel'), render: (r) => r.channel },
          { key: 'to', title: t('Recipient'), render: (r) => r.to },
          { key: 'subject', title: t('Subject'), render: (r) => r.subject || r.kind },
          { key: 'status', title: t('Status'), render: (r) => <Badge tone={tone(r.status)}>{t(r.status)}</Badge> },
          { key: 'error', title: t('Error'), render: (r) => (r.error ? <span className="cr-muted">{r.error}</span> : '') },
          {
            key: 'x',
            title: '',
            render: (r) =>
              r.status === 'failed' ? (
                <Button size="sm" variant="secondary" busy={retry.busy} onClick={() => retry.run(r.id)}>
                  {t('Send again')}
                </Button>
              ) : null,
          },
        ]}
      />
      <Pager offset={offset} limit={PAGE} total={list.data?.total} onMove={setOffset} />
    </div>
  )
}
