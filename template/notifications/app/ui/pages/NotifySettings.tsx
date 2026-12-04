// "Where to notify me" (crmrails add notifications): a channel per kind, Connect Telegram, a phone number for SMS.
// Staff open it from My account (/#/account/notifications); outside accounts from their cabinet (<kind>/notifications),
// with the same panel on their own API (app/ui/pages/<Kind>Notify.tsx).
import { useEffect, useState, type FormEvent } from 'react'
import { client, call } from '../api'
import { Badge, Button, Card, ErrorText, Field, Input, PageHeader, Select, Table, useAction, useQuery } from '../kit'
import { t } from '../../i18n'

// The calls the panel makes; the staff and the account routes have the same ones (app/api/_notify.ts), on other paths.
type Routes = typeof client.api.notify
type NotifyApi = {
  $get: Routes['$get']
  $put: Routes['$put']
  telegram: { $post: Routes['telegram']['$post']; $delete: Routes['telegram']['$delete'] }
  phone: { $post: Routes['phone']['$post']; $delete: Routes['phone']['$delete']; confirm: { $post: Routes['phone']['confirm']['$post'] } }
}
type ChannelName = 'email' | 'telegram' | 'sms'

const channelLabel = (c: string) => (c === 'telegram' ? t('Telegram') : c === 'sms' ? t('SMS') : t('E-mail'))

export function NotifySettings() {
  return <NotifyPanel api={client.api.notify} />
}

export function NotifyPanel({ api }: { api: NotifyApi }) {
  const settings = useQuery(() => call(api.$get()))
  const s = settings.data
  const [choices, setChoices] = useState<Record<string, ChannelName>>({})
  const [saved, setSaved] = useState(false)
  useEffect(() => setChoices(s?.choices ?? {}), [s])
  const save = useAction(async () => {
    await call(api.$put({ json: { choices } }))
    setSaved(true)
    settings.reload()
  })
  if (!s) return <ErrorText error={settings.error} />
  const usable = s.channels.filter((c) => c === 'email' || (c === 'telegram' && s.telegram.connected) || (c === 'sms' && s.phone?.verified && !s.phone.stopped))
  return (
    <div className="cr-stack">
      <PageHeader title={t('Where to notify me')} description={t('E-mail goes to {email}. Pick another channel for each kind; when it does not work, e-mail is used.', { email: s.email })} />
      <Card title={t('What goes where')} flush>
        <Table
          rows={s.kinds.map((k) => ({ id: k.key, ...k }))}
          columns={[
            { key: 'kind', title: t('About'), render: (k) => k.label },
            {
              key: 'channel',
              title: t('Channel'),
              render: (k) => (
                <Select
                  aria-label={k.label}
                  value={choices[k.key] ?? 'email'}
                  onChange={(e) => {
                    setSaved(false)
                    setChoices({ ...choices, [k.key]: e.target.value as ChannelName })
                  }}
                  options={usable.map((c) => ({ value: c, label: channelLabel(c) }))}
                />
              ),
            },
          ]}
        />
        <div className="cr-row" style={{ padding: 'var(--space-4)' }}>
          <Button busy={save.busy} onClick={() => save.run()}>
            {t('Save')}
          </Button>
          {saved && <span className="cr-muted">{t('Saved')}</span>}
        </div>
        <ErrorText error={save.error} />
      </Card>
      {s.channels.includes('telegram') && <TelegramCard api={api} connected={s.telegram.connected} onChange={settings.reload} />}
      {s.channels.includes('sms') && <PhoneCard api={api} phone={s.phone} onChange={settings.reload} />}
    </div>
  )
}

function TelegramCard({ api, connected, onChange }: { api: NotifyApi; connected: boolean; onChange: () => void }) {
  const [waiting, setWaiting] = useState(false)
  const connect = useAction(async () => {
    const { url } = await call(api.telegram.$post())
    window.open(url, '_blank', 'noopener')
    setWaiting(true)
  })
  const disconnect = useAction(async () => {
    await call(api.telegram.$delete())
    onChange()
  })
  // After the link is opened: look every 3 s, for 3 minutes, whether the bot got "/start".
  useEffect(() => {
    if (!waiting || connected) return
    const every = setInterval(onChange, 3000)
    const stop = setTimeout(() => setWaiting(false), 180_000)
    return () => {
      clearInterval(every)
      clearTimeout(stop)
    }
  }, [waiting, connected, onChange])
  return (
    <Card title={t('Telegram')} actions={connected ? <Badge tone="good">{t('connected')}</Badge> : null}>
      {connected ? (
        <Button variant="secondary" busy={disconnect.busy} onClick={() => disconnect.run()}>
          {t('Disconnect Telegram')}
        </Button>
      ) : (
        <div className="cr-stack">
          <p className="cr-muted">{waiting ? t('Press Start in the bot; this page updates by itself.') : t('Opens the bot in Telegram; press Start there.')}</p>
          <Button icon="message-square" busy={connect.busy} onClick={() => connect.run()}>
            {t('Connect Telegram')}
          </Button>
        </div>
      )}
      <ErrorText error={connect.error ?? disconnect.error} />
    </Card>
  )
}

function PhoneCard({ api, phone, onChange }: { api: NotifyApi; phone: { number: string; verified: boolean; stopped: boolean } | null; onChange: () => void }) {
  const [number, setNumber] = useState('')
  const [code, setCode] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const send = useAction(async () => {
    const res = await call(api.phone.$post({ json: { phone: number } }))
    setSentTo(res.sentTo)
  })
  const confirm = useAction(async () => {
    await call(api.phone.confirm.$post({ json: { code } }))
    setSentTo(null)
    setCode('')
    onChange()
  })
  const forget = useAction(async () => {
    await call(api.phone.$delete())
    onChange()
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (sentTo) confirm.run()
    else send.run()
  }
  return (
    <Card title={t('SMS')} actions={phone?.verified ? <Badge tone={phone.stopped ? 'warn' : 'good'}>{phone.stopped ? t('stopped') : t('confirmed')}</Badge> : null}>
      {phone?.verified && (
        <div className="cr-stack">
          <p>{phone.number}</p>
          {phone.stopped && <p className="cr-muted">{t('You replied STOP: no SMS until you send START to the same number.')}</p>}
          <Button variant="secondary" busy={forget.busy} onClick={() => forget.run()}>
            {t('Remove the number')}
          </Button>
        </div>
      )}
      {!phone?.verified && (
        <form onSubmit={submit} className="cr-form-grid">
          {!sentTo ? (
            <Field label={t('Phone number')} help={t('With the country code, e.g. +49 170 1234567. We send a code to confirm it.')}>
              <Input type="tel" value={number} onChange={(e) => setNumber(e.target.value)} autoComplete="tel" required />
            </Field>
          ) : (
            <Field label={t('The code from the SMS to {phone}', { phone: sentTo })}>
              <Input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required />
            </Field>
          )}
          <Button busy={send.busy || confirm.busy}>{sentTo ? t('Confirm') : t('Send a code')}</Button>
        </form>
      )}
      <ErrorText error={send.error ?? confirm.error ?? forget.error} />
    </Card>
  )
}
