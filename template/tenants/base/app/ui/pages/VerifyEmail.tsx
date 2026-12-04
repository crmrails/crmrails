// The link from the sign-up e-mail (/verify/:token): confirms the address once, then goes on to the app.
import { useEffect } from 'react'
import { client, call } from '../api'
import { AuthCard, ErrorText, useAction } from '../kit'
import { useParams } from '../App'
import { t } from '../../i18n'

export function VerifyEmail() {
  const { token } = useParams<{ token: string }>()
  const verify = useAction(async () => {
    await call(client.api.auth.verify.$post({ json: { token } }))
    window.location.hash = '#/'
  })
  useEffect(() => {
    verify.run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])
  return (
    <AuthCard title={t('Confirm your e-mail')}>
        {verify.error ? (
          <div className="cr-stack">
            <ErrorText error={verify.error} />
            <a href="#/">{t('Back to sign-in')}</a>
          </div>
        ) : (
          <p className="cr-muted">{t('Loading…')}</p>
        )}
    </AuthCard>
  )
}
