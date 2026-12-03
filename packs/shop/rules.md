## Pack: shop

| What | Where |
|---|---|
| Tables `products` (shared, `createdBy`), `productImages`, `orders` (ownerId = handling manager), `orderItems` (name and price copied at order time), `stockMoves`; `ORDER_STATUSES` | `app/db/shop.ts` |
| Rules: `placeOrder`, `cancelOrder`, `expireUnpaid`, `markPaid`, `setOrderStatus`, `formatMoney` | `app/api/_shop.ts` |
| Payment providers (`manual`, `stripe`, `yookassa`; `PaymentProvider`) | `app/api/_payments.ts` |
| Staff endpoints: catalog (`/api/products`, writes admin only), orders (`/api/orders`, `?status=&contactId=`, `PATCH /:id/status`, `POST /:id/mark-paid`) | `app/api/products.ts`, `app/api/orders.ts` |
| Visitor API: `/api/shop/config`, `/products`, `/products/:slug`, `/images/:name`, `POST /checkout`, `/orders/:token`, `POST /webhook/:provider` | `app/api/shop.ts` (`// crmrails:public`) |
| Storefront pages `/shop`, `/shop/p/<slug>`, `/shop/cart`, `/shop/order/<token>`, `/sitemap.xml` (server-rendered, `hono/html`) | `app/site/shop.ts`, wired in `server.ts` |
| Staff pages | `Products.tsx` (`/#/products`), `Orders.tsx`, `OrderCard.tsx` (`/#/orders/<id>`), `ContactOrders.tsx` (tab on the contact page) |
| Tests | `app/test/shop.test.ts` |
| Settings (`.env`) | `SHOP_CURRENCY` (USD), `SITE_URL`, `SHOP_ASSIGN` (`first-admin` default \| `round-robin` \| `contact-owner`), `SHOP_RESERVE_MIN` (30), `SHOP_PAYMENTS` (`manual` \| `stripe` \| `yookassa`) with `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` or `YOOKASSA_SHOP_ID` + `YOOKASSA_SECRET_KEY` |

Rules for shop code:

- Prices, totals and stock are computed on the server inside placeOrder; never accept a price from the client.
- Stock changes only through placeOrder/cancelOrder/stock endpoint, each writing stockMoves.
- Payment status changes only via verifyWebhook or staff mark-paid (manual); never from a redirect URL.
- A new provider = one object implementing PaymentProvider in _payments.ts.
- Storefront pages are in app/site/shop.ts (server-rendered for search engines); the check calls them as a visitor.
- Customers land in contacts by email; to show orders in the portal follow the portal recipe with orders.contactId.
- Unpaid orders hold their stock for `SHOP_RESERVE_MIN` minutes; `expireUnpaid()` runs at the start of every shop request (no scheduler).
- Refunds are made in the payment provider's dashboard; the `refunded` status only records it.
- Everything a visitor sees uses explicit columns (`publicProduct`); an order is found only by the hash of its secret token, and its page never shows the e-mail, phone or address.
- In `app/site/*.ts` write HTML only with `html\`...\`` from `hono/html` (it escapes values); `raw()` only for text you wrote yourself.

### Recipe: a new payment provider

1. In `app/api/_payments.ts` write `export const myPay: PaymentProvider = { name: 'mypay', createPayment, verifyWebhook }` with `payHttp.fetch`. `verifyWebhook` returns `null` when the call is not genuine (bad signature), `'ignored'` for events that do not change an order, else `{ paymentId, orderId, status, amountCents, currency }`. Do not trust amounts in the webhook body unless it is signed; when it is not, fetch the payment back from the provider (as `yookassa` does).
2. Add it to `paymentProviders`. Webhook URL: `/api/shop/webhook/mypay`.
3. A test in `app/test/shop.test.ts`: replace `payHttp.fetch`, post a webhook, check the order.

### Recipe: let customers see their orders in the portal (pack `portal`)

Follow the portal recipe with `orders.contactId`: a file `app/api/portal-orders.ts` with `// crmrails:portal`, `.use('*', requirePortal)`, every query `.where(mine(c.get('account'), orders.contactId))`, explicit columns (never `tokenHash`).
