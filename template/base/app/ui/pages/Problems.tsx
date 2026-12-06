// Problems (admins): what went wrong in the app, in plain words, with what to do; the technical details are for the
// developer (crmrails logs prints the same). Data: app/api/problems.ts.
import { useState } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, DetailList, EmptyState, ErrorText, Loading, PageHeader, Select, dateTime, useAction, useQuery } from '../kit'
import { whoOf } from '../../problems'
import { t } from '../../i18n'

type Show = 'open' | 'fixed' | 'all'
type Row = { kind: string; place: string; status: number | null; errorClass: string | null; message: string; stack: string | null; release: string | null; lastRelease: string | null; fingerprint: string; detail: unknown }

/** The details for the developer, as `crmrails logs` prints them (technical, in English). */
function forDeveloper(p: Row) {
  const releases = p.lastRelease && p.lastRelease !== p.release ? `${p.release} … ${p.lastRelease}` : p.release
  return [`${p.kind} ${p.place}${p.status ? ` → ${p.status}` : ''}`, `${p.errorClass ?? 'Error'}: ${p.message}`, p.stack, `release ${releases} · ${p.fingerprint.slice(0, 12)}`, p.detail ? JSON.stringify(p.detail) : null, 'crmrails logs --json']
    .filter(Boolean)
    .join('\n')
}

export function Problems() {
  const [show, setShow] = useState<Show>('open')
  const list = useQuery(() => call(client.api.problems.$get({ query: { show } })), [show])
  const fixed = useAction(async (id: number) => {
    await call(client.api.problems[':id'].fixed.$post({ param: { id: String(id) } }))
    list.reload()
  })
  return (
    <div className="cr-stack">
      <PageHeader
        title={t('Problems')}
        count={list.data?.open}
        description={t('What went wrong in the app and what to do about it.')}
      />
      <div className="cr-row">
        <Select
          aria-label={t('Show')}
          value={show}
          onChange={(e) => setShow(e.target.value as Show)}
          options={[
            { value: 'open', label: t('Not fixed') },
            { value: 'fixed', label: t('Fixed') },
            { value: 'all', label: t('All') },
          ]}
        />
      </div>
      <ErrorText error={fixed.error} />
      {!list.data ? (
        <Loading error={list.error} />
      ) : list.data.rows.length === 0 ? (
        <EmptyState icon="circle-check" title={t('No problems')}>
          {t('When something fails, it shows here in plain words.')}
        </EmptyState>
      ) : (
        list.data.rows.map((p) => (
          <Card
            key={p.id}
            title={p.title}
            actions={
              p.fixedAt ? (
                <Badge tone="good">{t('Fixed')}</Badge>
              ) : (
                <>
                  {p.level === 'warning' && <Badge tone="warn">{t('Slow')}</Badge>}
                  <Button size="sm" variant="secondary" icon="check" busy={fixed.busy} onClick={() => fixed.run(p.id)}>
                    {t('Mark as fixed')}
                  </Button>
                </>
              )
            }
          >
            <div className="cr-stack">
              <p>{p.todo}</p>
              <DetailList
                items={[
                  { label: t('Since'), value: dateTime(p.firstSeen) },
                  { label: t('Last time'), value: dateTime(p.lastSeen) },
                  { label: t('How many times'), value: p.count },
                  { label: t('Who it happened to'), value: p.people ? `${whoOf(p.roles)} · ${t('People: {n}', { n: p.people })}` : whoOf(p.roles) },
                ]}
              />
              <details>
                <summary className="cr-muted">{t('Details for the developer')}</summary>
                <pre className="cr-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {forDeveloper(p)}
                </pre>
              </details>
            </div>
          </Card>
        ))
      )}
    </div>
  )
}
