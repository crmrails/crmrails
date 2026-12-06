// Team and money events in the Activity log, in plain words and with who did it: invitations sent and accepted, roles
// changed, people removed, payments recorded and refunded, prices changed.
//   await logEvent(user, 'user', person.id, 'created', t('Invited {name} ({email}) as {role}', { … }))
// The log comes with the first table of the app (crmrails add entity: app/db/activity.ts); until then nothing is written.
// Writing the log never fails the action it records.
import * as schema from '../db/schema'
import { db } from '../db/client'
import { CURRENCY, LOCALE } from '../i18n'

type Action = 'created' | 'updated' | 'deleted'

export async function logEvent(user: { id: number; orgId?: number }, entity: string, entityId: number, action: Action, summary: string) {
  const activities = (schema as Record<string, unknown>).activities
  if (!activities) return
  try {
    const row = { userId: user.id, entity, entityId, action, summary, ...(user.orgId !== undefined ? { orgId: user.orgId } : {}) }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any).insert(activities).values(row)
  } catch (e) {
    console.error(`activity log: ${(e as Error).message}`)
  }
}

/** An amount of money as people read it: amount(12345) → '$123.45' (LOCALE, CURRENCY of app/i18n.ts). */
export const amount = (cents: number, currency = CURRENCY) => new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(cents / 100)
