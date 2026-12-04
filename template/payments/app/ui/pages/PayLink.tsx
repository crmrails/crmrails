// A pay link (crmrails add payments): /#/pay/<token>, open to anyone who has the link. It shows the amount and the status
// of one charge; Pay sends the payer to the provider, who brings them back here. Coming back changes nothing: the
// payment shows as paid once the provider's webhook confirmed it.
import { useState } from 'react'
import { client, call } from '../api'
import { useParams } from '../App'
import { Badge, Button, Card, DetailList, ErrorText, money, useAction, useQuery } from '../kit'
import { statusTone, goPay, isOpen } from '../PaymentsTab'
import { t } from '../../i18n'

export function PayLink() {
  const { token } = useParams<{ token: string }>()
  const charge = useQuery(() => call(client.api.pay.link[':token'].$get({ param: { token } })), [token])
  const [manual, setManual] = useState(false)
  const pay = useAction(async () => {
    const started = await call(client.api.pay.link[':token'].$post({ param: { token } }))
    setManual(!started.redirectUrl)
    goPay(started)
    charge.reload()
  })
  const c = charge.data
  if (!c) return <Card title={t('Payment')}>{charge.error ? <ErrorText error={charge.error} /> : <p className="cr-muted">{t('Loading…')}</p>}</Card>
  return (
    <Card title={c.title}>
      <DetailList
        items={[
          { label: t('Amount'), value: money(c.amountCents, c.currency) },
          { label: t('For'), value: c.period || '—' },
          { label: t('Status'), value: <Badge tone={statusTone(c.status)}>{t(c.status)}</Badge> },
        ]}
      />
      <ErrorText error={pay.error} />
      {isOpen(c.status) && (
        <div className="cr-row">
          <Button disabled={pay.busy} onClick={() => pay.run()}>
            {t('Pay {amount}', { amount: money(c.amountCents, c.currency) })}
          </Button>
          <Button variant="secondary" onClick={() => charge.reload()}>
            {t('Check again')}
          </Button>
        </div>
      )}
      {c.status === 'pending' && <p className="cr-muted">{t('Waiting for the payment provider to confirm the payment.')}</p>}
      {manual && c.status === 'due' && <p>{t('Pay by bank transfer or in cash; reference: #{id}.', { id: c.id })}</p>}
    </Card>
  )
}
