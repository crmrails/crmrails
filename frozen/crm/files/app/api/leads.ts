// crmrails:public — the web form for visitors: creates a contact and a new "lead" deal.
// Who owns it: LEAD_ASSIGN = first-admin (default) | round-robin | contact-owner (see _assign.ts).
// Rate-limited and with a hidden honeypot field against bots.
import { Hono } from 'hono'
import { z } from 'zod'
import { notInArray } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, deals, users } from '../db/schema'
import { assignMode, pickAssignee } from './_assign'
import { rateLimit } from './_guard'
import { body } from './_validate'
import { logActivity } from './_crm'

const form = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.union([z.email(), z.literal('')]).optional(),
  phone: z.string().trim().max(50).optional(),
  message: z.string().trim().max(5000).optional(),
  website: z.string().optional(), // honeypot: hidden in the form, only bots fill it
})

export const leadRoutes = new Hono().post('/', rateLimit({ max: 5, windowSec: 600 }), body(form), (c) => {
  const { website, ...lead } = c.req.valid('json')
  if (website) return c.json({ ok: true }) // bot: pretend success, store nothing
  if (!lead.email && !lead.phone) return c.json({ ok: false, problem: 'leave an email or a phone number' })

  if (!db.select({ id: users.id }).from(users).get()) return c.json({ ok: false, problem: 'the form is not open yet' })
  const owner = pickAssignee(assignMode(process.env.LEAD_ASSIGN, 'first-admin'), { ownerColumn: deals.ownerId, openWhere: notInArray(deals.stage, ['won', 'lost']) })

  db.transaction((tx) => {
    const contact = tx
      .insert(contacts)
      .values({ name: lead.name, email: lead.email || null, phone: lead.phone || null, notes: lead.message || null, ownerId: owner.id })
      .returning({ id: contacts.id })
      .get()
    const deal = tx
      .insert(deals)
      .values({ title: `Web form: ${lead.name}`, stage: 'lead', contactId: contact.id, ownerId: owner.id })
      .returning({ id: deals.id })
      .get()
    logActivity(owner, 'deal', deal.id, 'created', `web form from ${lead.name}`)
  })
  return c.json({ ok: true })
})
