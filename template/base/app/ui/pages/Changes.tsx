// Changes, for admins: what every change to the app since it was created did, in plain words (who may now see or change
// what, money, messages, public pages, deleted data), newest first, and Undo for the latest one (code and data together).
import { client, call } from '../api'
import { Alert, Badge, Card, ConfirmButton, EmptyState, ErrorText, PageHeader, dateTime, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

const TONE = { risky: 'bad', attention: 'warn', info: 'neutral' } as const
const MARK = { risky: t('Check this'), attention: t('Worth a look'), info: t('For information') } as const

export function Changes() {
  const list = useQuery(() => call(client.api.changes.$get()))
  const undo = useAction(async (snapshot: string) => {
    await call(client.api.changes.undo.$post({ json: { snapshot } }))
    // The code and the data are back as they were; the app reloads with them.
    setTimeout(() => window.location.reload(), 1500)
    list.reload()
  })
  const entries = list.data?.entries ?? []
  return (
    <div className="cr-stack">
      <PageHeader title={t('Changes')} count={entries.length} description={t('What each change to the app did, newest first. Items marked "Check this" give someone new access or delete data.')} />
      <ErrorText error={list.error ?? undo.error} />
      {list.data && !entries.length && <EmptyState icon="history" title={t('No changes yet')}>{t('Each change to the app appears here, newest first.')}</EmptyState>}
      {entries.map((e, i) => (
        <Card
          key={`${e.snapshot}${e.created ? '-created' : ''}`}
          title={dateTime(e.at)}
          actions={
            i === 0 && list.data?.undo === e.snapshot ? (
              <ConfirmButton small title={t('Undo this change?')} text={t('The app goes back to how it was before this change: its code and its data together.')} confirm={t('Undo')} onConfirm={() => undo.run(e.snapshot)} disabled={undo.busy}>
                {t('Undo')}
              </ConfirmButton>
            ) : null
          }
        >
          {e.items.length ? (
            <ul className="cr-stack" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
              {e.items.map((x, k) => (
                <li key={k} className="cr-row">
                  <Badge tone={TONE[x.risk] ?? 'neutral'}>{MARK[x.risk] ?? MARK.info}</Badge>
                  <span>{x.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="cr-muted">{t('Nothing that matters to people changed.')}</p>
          )}
        </Card>
      ))}
      {list.data && list.data.undo === null && entries.length > 0 && <Alert tone="info" title={t('Undo works on the computer where the app is built.')} />}
    </div>
  )
}
