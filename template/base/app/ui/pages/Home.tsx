import { Card } from '../kit'
import { useUser } from '../App'
import { t } from '../../i18n'

export function Home() {
  const user = useUser()
  return (
    <Card title={t('Hello, {name}', { name: user.name })}>
      <p className="muted">{t('Pick a section on the left.')}</p>
    </Card>
  )
}
