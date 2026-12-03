// Shop: a catalog (shared: every staff member sees it, admins edit it), stock with a movement log,
// and orders. An order belongs to the customer's contact and is handled by one manager (ownerId).
// The storefront shows the catalog to visitors:
// crmrails:public-read: products, product_images
import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core'
import { users } from './auth'
import { contacts } from './crm'

export const ORDER_STATUSES = ['pending_payment', 'paid', 'shipped', 'completed', 'cancelled', 'refunded'] as const
export type OrderStatus = (typeof ORDER_STATUSES)[number]
export const STOCK_REASONS = ['order', 'cancel', 'restock', 'adjust'] as const

const createdAt = () =>
  integer('created_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())

export const products = sqliteTable('products', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  createdBy: integer('created_by')
    .notNull()
    .references(() => users.id),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description'),
  priceCents: integer('price_cents').notNull(),
  // Changed only by placeOrder / cancelOrder / the stock endpoint, each writing a stockMoves row.
  stock: integer('stock').notNull().default(0),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: createdAt(),
  updatedAt: integer('updated_at', { mode: 'timestamp' })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date()),
})

export const productImages = sqliteTable(
  'product_images',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    position: integer('position').notNull().default(0),
  },
  (t) => [index('product_images_product').on(t.productId)],
)

export const orders = sqliteTable(
  'orders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    // The manager handling the order (SHOP_ASSIGN, default first-admin).
    ownerId: integer('owner_id')
      .notNull()
      .references(() => users.id),
    contactId: integer('contact_id')
      .notNull()
      .references(() => contacts.id, { onDelete: 'restrict' }),
    status: text('status', { enum: ORDER_STATUSES }).notNull().default('pending_payment'),
    totalCents: integer('total_cents').notNull(),
    currency: text('currency').notNull(),
    // SHA-256 of the customer's order link token; the token itself is never stored.
    tokenHash: text('token_hash').notNull().unique(),
    provider: text('provider').notNull(),
    paymentId: text('payment_id'),
    shipName: text('ship_name').notNull(),
    shipPhone: text('ship_phone').notNull(),
    shipAddress: text('ship_address').notNull(),
    comment: text('comment'),
    createdAt: createdAt(),
    paidAt: integer('paid_at', { mode: 'timestamp' }),
  },
  (t) => [index('orders_owner').on(t.ownerId), index('orders_contact').on(t.contactId), index('orders_status').on(t.status)],
)

/** name and priceCents are copies taken when the order was placed: later catalog edits do not change old orders. */
export const orderItems = sqliteTable(
  'order_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    orderId: integer('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    priceCents: integer('price_cents').notNull(),
    qty: integer('qty').notNull(),
  },
  (t) => [index('order_items_order').on(t.orderId)],
)

export const stockMoves = sqliteTable(
  'stock_moves',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    delta: integer('delta').notNull(),
    reason: text('reason', { enum: STOCK_REASONS }).notNull(),
    orderId: integer('order_id').references(() => orders.id, { onDelete: 'set null' }),
    createdBy: integer('created_by').references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [index('stock_moves_product').on(t.productId)],
)
