// The Source tab of a record that can come from a public form or a webhook: which one, UTM, referrer, page.
// crmrails add form / add embed / add hook put it on the record's page.
import { client, call } from '../api'
import { DetailList, ErrorText, dateTime, useQuery } from '../kit'
import { t } from '../../i18n'

export function LeadSource({ entity, id }: { entity: string; id: number }) {
  const q = useQuery(() => call(client.api['lead-sources'][':entity'][':id'].$get({ param: { entity, id: String(id) } })), [entity, id])
  const s = q.data?.source
  if (q.error) return <ErrorText error={q.error} />
  if (!q.data) return null
  if (!s) return <p>{t('Added by the team, not through a form or a webhook')}</p>
  const items = [
    { label: t('Came through'), value: s.via },
    { label: t('When'), value: dateTime(s.createdAt) },
    { label: 'utm_source', value: s.utmSource },
    { label: 'utm_medium', value: s.utmMedium },
    { label: 'utm_campaign', value: s.utmCampaign },
    { label: 'utm_content', value: s.utmContent },
    { label: 'utm_term', value: s.utmTerm },
    { label: t('Referrer'), value: s.referrer },
    { label: t('Page'), value: s.page },
  ]
  return <DetailList items={items.filter((i) => i.value)} />
}
