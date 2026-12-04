import { Card, EmptyState, PageHeader } from '../kit'
import { useUser } from '../App'
import { t } from '../../i18n'

export function Home() {
  const user = useUser()
  return (
    <>
      <PageHeader title={t('Hello, {name}', { name: user.name })} />
      <Card>
        <EmptyState icon="house" title={t('Pick a section on the left.')} />
      </Card>
    </>
  )
}
