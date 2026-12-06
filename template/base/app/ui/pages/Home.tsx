// The first page after signing in: what needs this person today (cards the generators add at the markers: add invoices,
// add booking, add tasks, add report), then the sections this person may open. A card shows only to a role that may read
// its table (app/rights.ts); its numbers come from the table's own API, so they count only the rows this person sees.
import type { ReactNode } from 'react'
import { useUser } from '../App'
import { pages } from '../pages'
import { Card, Icon, PageHeader, iconFor } from '../kit'
import { RIGHTS, pageOpens, type Rights } from '../../rights'
import { t } from '../../i18n'
// crmrails:home-imports

/**
 * How much of a table a role reads (app/rights.ts): 'all' rows, 'some' (its own, a rule), or null: no card for it. With a
 * column, null as well when the role has it hidden (a sum of it is not theirs to see).
 */
export function reads(role: string, table: string, column?: string): 'all' | 'some' | null {
  const rights = (RIGHTS as Record<string, Rights | undefined>)[role]
  const right = rights?.[table] ?? rights?.['*']
  if (!right || right.rows === 'none' || !right.can.includes('read') || (column && right.hide?.includes(column))) return null
  return right.rows === 'all' ? 'all' : 'some'
}

export function Home() {
  const user = useUser()
  // Each card: reads(user.role, '<table>') && <TheCard key="<table>" />, so a role without that table gets none.
  const cards: ReactNode[] = [
    // crmrails:home-cards
  ]
  const sections = pages.filter((p) => !p.public && !p.portal && !p.hidden && p.path !== '/' && !p.path.includes(':') && (!p.role || p.role === user.role) && pageOpens(user.role, p.path))
  return (
    <div className="cr-stack">
      <PageHeader title={t('Hello, {name}', { name: user.name })} description={t('What needs you today, and your sections.')} />
      {cards.some(Boolean) && <div className="cr-home">{cards}</div>}
      <Card title={t('Sections')}>
        {sections.length ? (
          <nav className="cr-home__links" aria-label={t('Sections')}>
            {sections.map((p) => (
              <a key={p.path} href={`#${p.path}`}>
                <Icon name={p.icon ?? iconFor(p.path)} />
                {p.title}
              </a>
            ))}
          </nav>
        ) : (
          <p className="cr-muted">{t('Nothing here yet')}</p>
        )}
      </Card>
    </div>
  )
}
