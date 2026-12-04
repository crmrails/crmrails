import { Hono } from 'hono'
import { z } from 'zod'
import { and, desc, eq, like, or, getTableColumns } from 'drizzle-orm'
import { db } from '../db/client'
import { companies, contacts } from '../db/schema'
import { requireUser, type Env } from './_guard'
import { body, query } from './_validate'
import { assertCompany, logActivity, notFound, visibleTo } from './_crm'
import { parseCsv, toCsv } from './_csv'

const input = z.object({
  name: z.string().trim().min(1),
  email: z.union([z.email(), z.literal('')]).optional(),
  phone: z.string().trim().optional(),
  companyId: z.number().int().nullable().optional(),
  notes: z.string().optional(),
})

const IMPORT_LIMIT = 5000

export const contactRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', query(z.object({ q: z.string().optional() })), async (c) => {
    const { q } = c.req.valid('query')
    const search = q ? or(like(contacts.name, `%${q}%`), like(contacts.email, `%${q}%`), like(contacts.phone, `%${q}%`)) : undefined
    const rows = await db
      .select({ ...getTableColumns(contacts), companyName: companies.name })
      .from(contacts)
      .leftJoin(companies, and(eq(companies.id, contacts.companyId), visibleTo(c.get('user'), companies.ownerId)))
      .where(and(visibleTo(c.get('user'), contacts.ownerId), search))
      .orderBy(desc(contacts.createdAt))
    return c.json(rows)
  })
  .post('/', body(input), async (c) => {
    const user = c.get('user')
    const data = c.req.valid('json')
    await assertCompany(user, data.companyId)
    const [row] = await db.insert(contacts).values({ ...data, ownerId: user.id }).returning()
    await logActivity(user, 'contact', row.id, 'created', row.name)
    return c.json(row)
  })
  // An empty body answers 400; drizzle cannot update a row with no columns.
  .patch('/:id', body(input.partial().refine((d) => Object.keys(d).length > 0, 'nothing to change: send at least one field')), async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const data = c.req.valid('json')
    await assertCompany(user, data.companyId)
    const [row] = await db
      .update(contacts)
      .set(data)
      .where(and(eq(contacts.id, id), visibleTo(user, contacts.ownerId)))
      .returning()
    if (!row) notFound('contact')
    await logActivity(user, 'contact', id, 'updated', row.name)
    return c.json(row)
  })
  .delete('/:id', async (c) => {
    const user = c.get('user')
    const id = Number(c.req.param('id'))
    const [row] = await db
      .delete(contacts)
      .where(and(eq(contacts.id, id), visibleTo(user, contacts.ownerId)))
      .returning()
    if (!row) notFound('contact')
    await logActivity(user, 'contact', id, 'deleted', row.name)
    return c.json({ ok: true })
  })
  // Download as a spreadsheet: <a href="/api/contacts/export.csv">
  .get('/export.csv', async (c) => {
    const rows = await db
      .select({ name: contacts.name, email: contacts.email, phone: contacts.phone, company: companies.name, notes: contacts.notes })
      .from(contacts)
      .leftJoin(companies, and(eq(companies.id, contacts.companyId), visibleTo(c.get('user'), companies.ownerId)))
      .where(visibleTo(c.get('user'), contacts.ownerId))
    const csv = toCsv(['name', 'email', 'phone', 'company', 'notes'], rows.map((r) => [r.name, r.email, r.phone, r.company, r.notes]))
    return c.body(csv, 200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="contacts.csv"' })
  })
  // Upload a CSV with a header row; recognised columns: name, email, phone, company, notes.
  .post('/import', body(z.object({ csv: z.string().max(5_000_000) })), async (c) => {
    const user = c.get('user')
    const [header = [], ...lines] = parseCsv(c.req.valid('json').csv)
    const col = (name: string) => header.findIndex((h) => h.trim().toLowerCase() === name)
    const at = { name: col('name'), email: col('email'), phone: col('phone'), company: col('company'), notes: col('notes') }
    if (at.name < 0) return c.json({ imported: 0, skipped: lines.length, problems: ['the file needs a "name" column'] })

    const problems: string[] = []
    let imported = 0
    await db.transaction(async (tx) => {
      // Existing companies by lower-cased name (done in JS: SQLite lower() ignores non-Latin letters).
      const companyIds = new Map<string, number>()
      for (const co of (await tx.select({ id: companies.id, name: companies.name }).from(companies).where(visibleTo(user, companies.ownerId)))) {
        companyIds.set(co.name.trim().toLowerCase(), co.id)
      }
      const companyFor = async (name: string) => {
        const key = name.trim().toLowerCase()
        if (!key) return null
        let id = companyIds.get(key)
        if (id === undefined) {
          id = (await tx.insert(companies).values({ name: name.trim(), ownerId: user.id }).returning({ id: companies.id }))[0].id
          companyIds.set(key, id)
        }
        return id
      }
      for (const [i, cells] of lines.slice(0, IMPORT_LIMIT).entries()) {
        const get = (k: keyof typeof at) => (at[k] >= 0 ? (cells[at[k]] ?? '').trim() : '')
        const name = get('name')
        if (!name) {
          problems.push(`row ${i + 2}: empty name`)
          continue
        }
        await tx
          .insert(contacts)
          .values({ name, email: get('email') || null, phone: get('phone') || null, notes: get('notes') || null, companyId: await companyFor(get('company')), ownerId: user.id })
        imported++
      }
    })
    if (lines.length > IMPORT_LIMIT) problems.push(`only the first ${IMPORT_LIMIT} rows were imported`)
    if (imported) await logActivity(user, 'contact', 0, 'imported', `${imported} contacts from CSV`)
    return c.json({ imported, skipped: lines.length - imported, problems: problems.slice(0, 20) })
  })
  // One contact (the contact card). Keep '/:id' routes after fixed paths like '/export.csv'.
  .get('/:id', async (c) => {
    const [row] = await db
      .select({ ...getTableColumns(contacts), companyName: companies.name })
      .from(contacts)
      .leftJoin(companies, and(eq(companies.id, contacts.companyId), visibleTo(c.get('user'), companies.ownerId)))
      .where(and(eq(contacts.id, Number(c.req.param('id'))), visibleTo(c.get('user'), contacts.ownerId)))
    if (!row) notFound('contact')
    return c.json(row)
  })
