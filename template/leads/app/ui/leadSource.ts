// Where a visitor came from, sent with a public form (crmrails add form): UTM from the address (before or after #),
// the referrer and the page. Forms on other sites send the same from their script (crmrails add embed).
const UTM = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'] as const
type Source = Partial<Record<(typeof UTM)[number] | 'referrer' | 'page', string>>

export function pageSource(): Source {
  const search = new URLSearchParams(location.search)
  const hash = new URLSearchParams(location.hash.split('?')[1] ?? '')
  const s: Source = {}
  for (const k of UTM) {
    const v = search.get(k) ?? hash.get(k)
    if (v) s[k] = v.slice(0, 300)
  }
  if (document.referrer) s.referrer = document.referrer.slice(0, 2000)
  s.page = location.href.slice(0, 2000)
  return s
}
