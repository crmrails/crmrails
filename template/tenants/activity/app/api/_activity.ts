// The activity log of the user's organization: await logActivity(user, 'car', row.id, 'updated', 'Lada → sold') after a
// change (inside a transaction pass its tx last); changesOf(before, row) says what an edit changed.
import { db, type Tx } from '../db/client'
import { activities } from '../db/schema'
import type { SessionUser } from './_guard'
import { ACCOUNT_RIGHTS, RIGHTS, type Rights } from '../rights'

type Action = (typeof activities.$inferInsert)['action']

export async function logActivity(user: Pick<SessionUser, 'id' | 'orgId'>, entity: string, entityId: number, action: Action, summary: string, tx: Tx | typeof db = db) {
  await tx.insert(activities).values({ userId: user.id, orgId: user.orgId, entity, entityId, action, summary })
}

/** Columns of `table` (every table when not given) that a role or an account kind may not see: app/rights.ts hide. */
function hiddenColumns(table?: string): string[] {
  const all: Rights[] = [...Object.values(RIGHTS), ...Object.values(ACCOUNT_RIGHTS).map((a) => a.rights)].filter((g): g is Rights => !!g)
  return all.flatMap((g) => Object.entries(g).filter(([t]) => !table || t === table || t === '*').flatMap(([, r]) => [...(r.hide ?? [])]))
}

/**
 * What an edit changed, for the log: changesOf(before, row, 'deals') → ': stage lead → won, amount 100.00 → 250.00'
 * ('' when nothing did). Cents show as units, links and people as #id, moments in APP_TZ; files are left out, and so are
 * columns app/rights.ts hides from someone (whoever reads the log would see them).
 */
export function changesOf(before: Record<string, unknown>, after: Record<string, unknown>, table?: string): string {
  const skip = ['id', 'createdAt', 'updatedAt', 'orgId', 'externalSource', 'externalId', ...hiddenColumns(table)]
  const show = (key: string, v: unknown) => {
    if (v === null || v === undefined || v === '') return '—'
    if (v instanceof Date) {
      // A date field is its day (stored at UTC midnight); a moment is written in APP_TZ, as the pages show it.
      if (v.toISOString().endsWith('T00:00:00.000Z')) return v.toISOString().slice(0, 10)
      const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: process.env.APP_TZ || 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(v).map((x) => [x.type, x.value]))
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
    }
    if (typeof v === 'number' && key.endsWith('Cents')) return (v / 100).toFixed(2)
    if (typeof v === 'number' && key.endsWith('Id')) return `#${v}`
    const text = String(v)
    return text.length > 40 ? text.slice(0, 39) + '…' : text
  }
  const parts: string[] = []
  for (const [key, value] of Object.entries(after)) {
    if (skip.includes(key) || (typeof value === 'object' && value !== null && !(value instanceof Date))) continue
    const was = show(key, before[key])
    const now = show(key, value)
    if (was === now) continue
    const name = key.replace(/(Cents|Id)$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    parts.push(`${name} ${was} → ${now}`)
  }
  return parts.length ? `: ${parts.join(', ')}` : ''
}
