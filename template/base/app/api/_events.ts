// Team and money events in the Activity log, in plain words and with who did it: invitations sent and accepted, roles
// changed, people removed, payments recorded and refunded, prices changed.
//   await logEvent(user, 'user', person.id, 'updated', t('Changed the role of {name}: {from} → {to}', { … }))
// A part only some people may read (an amount, an e-mail) goes in as onlyFor(need, full, without): the line keeps both,
// and GET /api/activity shows each READER the one their own rights allow (forReader), whoever did it.
//   onlyFor('payments.amountCents', lineWithTheAmount, theSameLineWithout)   (app/api/payments.ts paidLine)
// The log comes with the first table of the app (crmrails add entity: app/db/activity.ts); until then nothing is written.
// Writing the log never fails the action it records.
import * as schema from '../db/schema'
import { db } from '../db/client'
import { CURRENCY, LOCALE } from '../i18n'
import { rightOf } from './_rights'
import { logError } from './_clean'

type Action = 'created' | 'updated' | 'deleted'

export async function logEvent(user: { id: number; orgId?: number }, entity: string, entityId: number, action: Action, summary: string) {
  const activities = (schema as Record<string, unknown>).activities
  if (!activities) return
  try {
    const row = { userId: user.id, entity, entityId, action, summary, ...(user.orgId !== undefined ? { orgId: user.orgId } : {}) }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any).insert(activities).values(row)
  } catch (e) {
    logError('[activity] could not write the log:', e)
  }
}

// A guarded part as stored: MARK need PART full PART without MARK (two control characters nobody types; taken out of
// the parts, so a name cannot open or close one).
const MARK = '\u001e'
const PART = '\u001f'
const plain = (s: string) => s.replace(/[\u001e\u001f]/g, '')
const GUARDED = /\u001e([^\u001e\u001f]*)\u001f([^\u001e\u001f]*)\u001f([^\u001e\u001f]*)\u001e/g

/**
 * A line, or a part of one, that only readers allowed `need` see in full; the others see `without`. need: 'table.field'
 * (the reader's role reads the table and app/rights.ts does not hide the field from it) or 'table' (reads it: 'users'
 * for e-mails, which only admins see); several, comma-separated, must all hold.
 */
export const onlyFor = (need: string, full: string, without: string) => `${MARK}${plain(need)}${PART}${plain(full)}${PART}${plain(without)}${MARK}`

/**
 * Whether this reader may see what `need` names (see onlyFor): the role reads the table and the field, and reads its rows
 * as the line needs: every row ('all'), or, under any other rows rule ('own', a team…), only lines of the reader's own
 * doing (`by`, who wrote the line; unknown: not theirs).
 */
function mayRead(user: { id?: number; role: string }, need: string, by?: number | null) {
  return need.split(',').every((n) => {
    const [table = '', field] = n.trim().split('.')
    const right = rightOf(user.role, table)
    if (!right || right.rows === 'none' || !right.can.includes('read') || (field && right.hide?.includes(field))) return false
    return right.rows === 'all' || (by != null && by === user.id)
  })
}

/** A stored line as this reader may read it: each onlyFor part in full or without. by: who wrote the line (activities.userId). */
export function forReader(user: { id?: number; role: string }, summary: string, by?: number | null): string {
  if (!summary.includes(MARK)) return summary
  return plain(summary.replace(GUARDED, (_all, need: string, full: string, without: string) => (mayRead(user, need, by) ? full : without)))
}

/** An amount of money as people read it: amount(12345) → '$123.45' (LOCALE, CURRENCY of app/i18n.ts). */
export const amount = (cents: number, currency = CURRENCY) => new Intl.NumberFormat(LOCALE, { style: 'currency', currency }).format(cents / 100)
