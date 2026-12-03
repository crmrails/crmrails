// "Invite to portal" on the contact card: makes a one-time link (valid 7 days) to send to the customer.
import { useState } from 'react'
import { client, call } from './api'
import { Button, ErrorText, useAction } from './kit'
import { t } from '../i18n'

export function PortalInvite({ contactId }: { contactId: number }) {
  const [link, setLink] = useState<string | null>(null)
  const invite = useAction(async () => {
    const r = await call(client.api['portal-invites'].$post({ json: { contactId } }))
    setLink(window.location.origin + '/' + r.link.replace(/^\//, ''))
  })
  if (link) {
    return (
      <span className="row">
        <input className="input" readOnly value={link} onFocus={(e) => e.target.select()} style={{ width: 280 }} />
        <Button variant="ghost" onClick={() => navigator.clipboard?.writeText(link)}>
          {t('Copy')}
        </Button>
      </span>
    )
  }
  return (
    <span className="row">
      <ErrorText error={invite.error} />
      <Button variant="ghost" disabled={invite.busy} onClick={() => invite.run()}>
        {t('Invite to portal')}
      </Button>
    </span>
  )
}
