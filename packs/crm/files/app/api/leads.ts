// crmrails:public — the web form for visitors: creates a contact and a new "lead" deal.
// Owned by the first admin; they can reassign it. Rate-limited and with a hidden honeypot field against bots.
import { Hono } from 'hono'
import { z } from 'zod'
import { asc, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, deals, users } from '../db/schema'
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

  const owner = db.select({ id: users.id, email: users.email, name: users.name, role: users.role }).from(users).where(eq(users.role, 'admin')).orderBy(asc(users.id)).get()
  if (!owner) return c.json({ ok: false, problem: 'the form is not open yet' })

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
