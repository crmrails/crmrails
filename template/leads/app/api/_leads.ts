// Leads from public forms, forms on other sites and webhooks (recipe: bunx crmrails help leads).
//   const owner = assignLead({ entity: 'contacts', ownerColumn: contacts.ownerId, values: data, source, mode: assignMode(process.env.FORM_ASSIGN, 'first-admin') })
//   recordSource('contacts', row.id, 'form:contact-us', source)   — UTM, referrer and page, shown on the record's page
//   notifyOwner(owner, `New contact: ${row.name}`, `/contacts/${row.id}`, source)   — an e-mail through _mail.ts
// LEAD_RULES go first: the first rule whose `when` matches gives the lead to that person; otherwise the mode decides
// (round-robin: the manager with the fewest rows of this table). LEAD_NOTIFY=off in .env stops the e-mails.
import { eq } from 'drizzle-orm'
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core'
import { z } from 'zod'
import { db } from '../db/client'
import { leadSources, users } from '../db/schema'
import { pickAssignee, type AssignMode } from './_assign'
import type { SessionUser } from './_guard'
import { sendMail } from './_mail'
import { appLink } from './_signin'

const short = z.string().trim().max(300).optional()
const long = z.string().trim().max(2000).optional()

/** Where the visitor came from, as a form or a webhook tells it. Every key is optional. */
export const leadSource = z.object({
  utm_source: short,
  utm_medium: short,
  utm_campaign: short,
  utm_content: short,
  utm_term: short,
  referrer: long,
  page: long,
})
export type LeadSource = z.infer<typeof leadSource>
export const LEAD_SOURCE_KEYS = Object.keys(leadSource.shape) as (keyof LeadSource)[]

export type LeadRule = { entity?: string; when: Record<string, string | string[]>; to: string }

/**
 * Who gets which lead, checked in order before the mode. `when`: a field of the new record (city) or a key of the
 * source (utm_source) → a value or a list of values (any of them, case ignored). `to`: the e-mail of a user of this app;
 * when nobody has it, the next rule is tried. `entity` limits a rule to one table. Examples:
 *   { when: { utm_source: 'google' }, to: 'anna@example.com' },
 *   { entity: 'contacts', when: { city: ['München', 'Munich'] }, to: 'boris@example.com' },
 */
export const LEAD_RULES: LeadRule[] = []

const person = { id: users.id, email: users.email, name: users.name, role: users.role }

/** The person a new lead goes to: the first matching rule, else the mode (first-admin, round-robin, contact-owner). */
export function assignLead({
  entity,
  ownerColumn,
  values,
  source,
  mode,
  rules = LEAD_RULES,
}: {
  entity: string
  ownerColumn: SQLiteColumn
  values: Record<string, unknown>
  source?: LeadSource
  mode: AssignMode
  rules?: LeadRule[]
}): SessionUser {
  const facts: Record<string, unknown> = { ...values, ...source }
  for (const rule of rules) {
    if (rule.entity && rule.entity !== entity) continue
    const hit = Object.entries(rule.when).every(([key, want]) => [want].flat().some((w) => String(facts[key] ?? '').trim().toLowerCase() === w.trim().toLowerCase()))
    if (!hit) continue
    const user = db.select(person).from(users).where(eq(users.email, rule.to.trim().toLowerCase())).get()
    if (user) return user
  }
  return pickAssignee(mode, { ownerColumn })
}

/** Store where the record came from. Empty values are stored as null. */
export function recordSource(entity: string, rowId: number, via: string, source: LeadSource = {}) {
  const v = (s: string | undefined) => s?.trim() || null
  db.insert(leadSources)
    .values({
      entity,
      rowId,
      via,
      utmSource: v(source.utm_source),
      utmMedium: v(source.utm_medium),
      utmCampaign: v(source.utm_campaign),
      utmContent: v(source.utm_content),
      utmTerm: v(source.utm_term),
      referrer: v(source.referrer),
      page: v(source.page),
    })
    .run()
}

/** An e-mail to the person who got the lead, with a link to the record and where it came from. */
export function notifyOwner(owner: SessionUser, subject: string, path: string, source: LeadSource = {}) {
  if (process.env.LEAD_NOTIFY === 'off') return
  const from = LEAD_SOURCE_KEYS.filter((k) => source[k]).map((k) => `${k}: ${source[k]}`)
  sendMail({ to: owner.email, subject, text: [subject, ...from, '', appLink(path)].join('\n') })
}

/**
 * Origins that may post a form from another site: the ones listed in the embed file, plus EMBED_ORIGINS in .env
 * (comma-separated full origins, e.g. https://staging.example.com). An entry with * is never accepted.
 */
export function embedOrigins(listed: readonly string[]): string[] {
  const extra = (process.env.EMBED_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/$/, ''))
  return [...listed, ...extra].filter((o) => /^https?:\/\/[^*/\s]+$/.test(o))
}

/** The Origin of a request when it may post: a listed site, or this app itself (the iframe page). Else null. */
export function allowedOrigin(origin: string | undefined, listed: readonly string[], requestUrl: string): string | null {
  if (!origin) return null
  if (embedOrigins(listed).includes(origin)) return origin
  try {
    const host = new URL(origin).host
    const own = [new URL(requestUrl).host, process.env.APP_URL ? new URL(process.env.APP_URL).host : '']
    return own.includes(host) ? origin : null
  } catch {
    return null
  }
}
