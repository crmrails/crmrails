// Staff catalog: everyone signed in reads it; only admins change products, images and stock.
// Stock changes go through POST /:id/stock (restock or adjust), each writing a stockMoves row.
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db/client'
import { productImages, products, stockMoves, users } from '../db/schema'
import { requireRole, requireUser, type Env } from './_guard'
import { body } from './_validate'
import { notFound } from './_owned'
import { removeStored, saveUpload, sendStored } from './_files'

const input = z.object({
  name: z.string().trim().min(1).max(200),
  slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'lowercase letters, digits and -')
    .max(120)
    .optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  priceCents: z.number().int().min(0),
  active: z.boolean().optional(),
})

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'product'

function product(id: number) {
  const row = db.select().from(products).where(eq(products.id, id)).get()
  if (!row) notFound('product')
  return row
}

function uniqueSlug(slug: string, exceptId?: number) {
  const taken = db.select({ id: products.id }).from(products).where(eq(products.slug, slug)).get()
  if (taken && taken.id !== exceptId) throw new HTTPException(409, { message: `the address ${slug} is already used by another product` })
  return slug
}

export const productRoutes = new Hono<Env>()
  .use('*', requireUser)
  .get('/', (c) => {
    const rows = db.select().from(products).orderBy(desc(products.id)).all()
    const images = db.select().from(productImages).orderBy(asc(productImages.position), asc(productImages.id)).all()
    return c.json(rows.map((p) => ({ ...p, images: images.filter((i) => i.productId === p.id).map((i) => ({ id: i.id, position: i.position })) })))
  })
  .get('/:id', (c) => c.json(product(Number(c.req.param('id')))))
  .get('/:id/moves', (c) => {
    const id = product(Number(c.req.param('id'))).id
    const rows = db
      .select({ id: stockMoves.id, delta: stockMoves.delta, reason: stockMoves.reason, orderId: stockMoves.orderId, createdAt: stockMoves.createdAt, userName: users.name })
      .from(stockMoves)
      .leftJoin(users, eq(users.id, stockMoves.createdBy))
      .where(eq(stockMoves.productId, id))
      .orderBy(desc(stockMoves.id))
      .limit(200)
      .all()
    return c.json(rows)
  })
  .get('/:id/images/:imageId', (c) => {
    const img = db
      .select()
      .from(productImages)
      .where(and(eq(productImages.id, Number(c.req.param('imageId'))), eq(productImages.productId, Number(c.req.param('id')))))
      .get()
    if (!img) notFound('image')
    const name = img.path.split('/').pop()!
    return sendStored(c, img.path, { name, mime: name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg', inline: true })
  })
  .post('/', requireRole('admin'), body(input), (c) => {
    const { slug, ...data } = c.req.valid('json')
    const row = db
      .insert(products)
      .values({ ...data, slug: uniqueSlug(slug ?? slugify(data.name)), createdBy: c.get('user').id })
      .returning()
      .get()
    return c.json(row)
  })
  .patch('/:id', requireRole('admin'), body(input.partial()), (c) => {
    const id = product(Number(c.req.param('id'))).id
    const data = c.req.valid('json')
    if (data.slug) uniqueSlug(data.slug, id)
    const row = db.update(products).set(data).where(eq(products.id, id)).returning().get()
    return c.json(row)
  })
  // Restock (+) or adjust (+/-, e.g. damaged goods). Stock never goes below zero.
  .post('/:id/stock', requireRole('admin'), body(z.object({ delta: z.number().int().refine((d) => d !== 0, 'not 0'), reason: z.enum(['restock', 'adjust']) })), (c) => {
    const id = product(Number(c.req.param('id'))).id
    const { delta, reason } = c.req.valid('json')
    const row = db.transaction((tx) => {
      const updated = tx
        .update(products)
        .set({ stock: sql`${products.stock} + ${delta}` })
        .where(and(eq(products.id, id), sql`${products.stock} + ${delta} >= 0`))
        .returning()
        .get()
      if (!updated) throw new HTTPException(409, { message: 'stock cannot go below zero' })
      tx.insert(stockMoves).values({ productId: id, delta, reason, createdBy: c.get('user').id }).run()
      return updated
    })
    return c.json(row)
  })
  // multipart: file (jpeg, png or webp, up to 5 MB)
  .post('/:id/images', requireRole('admin'), async (c) => {
    const id = product(Number(c.req.param('id'))).id
    const form = await c.req.parseBody()
    if (!(form.file instanceof File)) throw new HTTPException(400, { message: 'file: choose an image' })
    const stored = await saveUpload(form.file, { area: 'products', maxBytes: 5 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'image/webp'] })
    const position = db.select({ n: sql<number>`count(*)` }).from(productImages).where(eq(productImages.productId, id)).get()?.n ?? 0
    return c.json(db.insert(productImages).values({ productId: id, path: stored.path, position }).returning({ id: productImages.id, position: productImages.position }).get())
  })
  .delete('/:id/images/:imageId', requireRole('admin'), (c) => {
    const img = db
      .delete(productImages)
      .where(and(eq(productImages.id, Number(c.req.param('imageId'))), eq(productImages.productId, Number(c.req.param('id')))))
      .returning()
      .get()
    if (!img) notFound('image')
    removeStored(img.path)
    return c.json({ ok: true })
  })
