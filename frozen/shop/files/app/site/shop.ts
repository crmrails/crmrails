// Server-rendered storefront for visitors and search engines: /shop, /shop/p/<slug>, /shop/cart,
// /shop/order/<token>, /sitemap.xml. Wired in server.ts. `html` escapes every ${value}; raw() only for our own constants.
// Nothing from .env reaches the page except SITE_URL and the currency. `crmrails check` calls these pages as a visitor.
import { Hono } from 'hono'
import { html, raw } from 'hono/html'
import { eq } from 'drizzle-orm'
import { db } from '../db/client'
import { contacts, orderItems, orders } from '../db/schema'
import { activeProduct, activeProducts } from '../api/shop'
import { expireUnpaid, formatMoney, hashToken, shopCurrency, siteUrl } from '../api/_shop'
import { LANG, LOCALE, t } from '../i18n'

const SHOP_NAME = t('Shop')

const css = raw(`
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; color: #1f2328; background: #fafafa; }
  header, main, footer { max-width: 960px; margin: 0 auto; padding: 16px; }
  header { display: flex; justify-content: space-between; align-items: center; }
  a { color: #0b57d0; text-decoration: none; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 16px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px; }
  .card img, .hero img { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 6px; background: #eee; }
  .hero { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 24px; }
  .price { font-weight: 600; font-size: 1.2em; }
  .muted { color: #6b7280; }
  button { font: inherit; background: #0b57d0; color: #fff; border: 0; border-radius: 6px; padding: 10px 16px; cursor: pointer; }
  button:disabled { opacity: .5; }
  input, textarea { font: inherit; width: 100%; box-sizing: border-box; padding: 8px; border: 1px solid #d1d5db; border-radius: 6px; }
  form { display: grid; gap: 10px; max-width: 480px; }
  table { width: 100%; border-collapse: collapse; } td, th { padding: 6px; border-bottom: 1px solid #eee; text-align: left; }
  @media (max-width: 640px) { .hero { grid-template-columns: 1fr; } }
`)

function page(opts: { title: string; description?: string; path: string; image?: string; head?: unknown; refresh?: number }, body: unknown) {
  return html`<!doctype html>
    <html lang="${LANG}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${opts.title}</title>
        ${opts.description ? html`<meta name="description" content="${opts.description}" />` : ''}
        <link rel="canonical" href="${siteUrl()}${opts.path}" />
        <meta property="og:title" content="${opts.title}" />
        <meta property="og:url" content="${siteUrl()}${opts.path}" />
        ${opts.image ? html`<meta property="og:image" content="${opts.image}" />` : ''}
        ${opts.refresh ? html`<meta http-equiv="refresh" content="${opts.refresh}" />` : ''}
        <style>
          ${css}
        </style>
        ${opts.head ?? ''}
      </head>
      <body>
        <header><a href="/shop"><strong>${SHOP_NAME}</strong></a><a href="/shop/cart">${t('Cart')} (<span id="cart-count">0</span>)</a></header>
        <main>${body}</main>
        <script>
          ${raw(cartScript())}
        </script>
      </body>
    </html>`
}

const imageUrl = (name: string | undefined) => (name ? `${siteUrl()}/api/shop/images/${name}` : undefined)
const short = (s: string | null, n = 160) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
/** JSON for a <script> tag: "<" is escaped so a product name cannot close the tag. */
const jsonForScript = (v: unknown) => raw(JSON.stringify(v).replace(/</g, '\\u003c'))

// The cart lives in localStorage: [{ productId, qty }]. Prices are never sent: the server computes the total.
// Texts come in as T (translated on the server, see app/i18n.ts).
const cartScript = () => `
(function () {
  var T = ${JSON.stringify({ added: t('Added'), failed: t('Something went wrong'), remove: t('Remove'), empty: t('Your cart is empty'), locale: LOCALE }).replace(/</g, '\\u003c')};
  var KEY = 'crmrails-cart';
  function read() { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { return []; } }
  function write(c) { localStorage.setItem(KEY, JSON.stringify(c)); count(); }
  function count() { var el = document.getElementById('cart-count'); if (el) el.textContent = read().reduce(function (s, i) { return s + i.qty; }, 0); }
  window.crmrailsCart = { read: read, write: write };
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-add]');
    if (!b) return;
    var id = Number(b.getAttribute('data-add')), c = read(), item = c.find(function (i) { return i.productId === id; });
    if (item) item.qty = Math.min(99, item.qty + 1); else c.push({ productId: id, qty: 1 });
    write(c);
    b.textContent = T.added;
  });
  var form = document.getElementById('checkout');
  if (form) form.addEventListener('submit', function (e) {
    e.preventDefault();
    var data = Object.fromEntries(new FormData(form));
    data.items = read();
    var out = document.getElementById('checkout-error');
    form.querySelector('button').disabled = true;
    fetch('/api/shop/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
      .then(function (r) {
        if (!r.ok) { out.textContent = r.body.error || T.failed; form.querySelector('button').disabled = false; return; }
        write([]);
        location.href = r.body.redirectUrl || r.body.orderUrl;
      });
  });
  var list = document.getElementById('cart-items');
  if (list) {
    var products = JSON.parse(document.getElementById('catalog').textContent), c = read(), rows = '', total = 0;
    c = c.filter(function (i) { return products[i.productId]; });
    c.forEach(function (i) {
      var p = products[i.productId]; total += p.priceCents * i.qty;
      rows += '<tr><td></td><td>' + i.qty + '</td><td><button type="button" data-remove="' + i.productId + '">' + T.remove + '</button></td></tr>';
    });
    list.innerHTML = rows || '<tr><td>' + T.empty + '</td></tr>';
    Array.prototype.forEach.call(list.querySelectorAll('tr'), function (tr, n) { if (c[n]) tr.firstChild.textContent = products[c[n].productId].name; });
    document.getElementById('cart-total').textContent = new Intl.NumberFormat(T.locale, { style: 'currency', currency: document.getElementById('catalog').getAttribute('data-currency') }).format(total / 100);
    list.addEventListener('click', function (e) { var id = e.target.getAttribute && e.target.getAttribute('data-remove'); if (id) { write(read().filter(function (i) { return i.productId !== Number(id); })); location.reload(); } });
    if (form && !c.length) form.style.display = 'none';
  }
  count();
})();
`

const STATUS_TEXT: Record<string, string> = {
  pending_payment: t('Waiting for payment'),
  paid: t('Paid — we are preparing your order'),
  shipped: t('Shipped'),
  completed: t('Completed'),
  cancelled: t('Cancelled'),
  refunded: t('Refunded'),
}

export const shopSite = new Hono()
  .use('*', async (_c, next) => {
    await expireUnpaid()
    await next()
  })
  .get('/shop', async (c) => {
    const items = await activeProducts()
    return c.html(
      page(
        { title: SHOP_NAME, description: t('{shop}: {n} products', { shop: SHOP_NAME, n: items.length }), path: '/shop', image: imageUrl(items[0]?.images[0]) },
        html`<h1>${SHOP_NAME}</h1>
          <div class="grid">
            ${items.map(
              (p) =>
                html`<a class="card" href="/shop/p/${p.slug}">
                  ${p.images[0] ? html`<img src="/api/shop/images/${p.images[0]}" alt="${p.name}" loading="lazy" />` : ''}
                  <div>${p.name}</div>
                  <div class="price">${formatMoney(p.priceCents)}</div>
                  ${p.inStock ? '' : html`<div class="muted">${t('Out of stock')}</div>`}
                </a>`,
            )}
          </div>`,
      ),
    )
  })
  .get('/shop/p/:slug', async (c) => {
    const p = await activeProduct(c.req.param('slug'))
    if (!p) return c.html(page({ title: t('Not found'), path: '/shop' }, html`<h1>${t('Not found')}</h1><p><a href="/shop">${t('Back to the shop')}</a></p>`), 404)
    const path = `/shop/p/${p.slug}`
    const ld = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: p.name,
      description: short(p.description, 5000),
      image: p.images.map((n) => imageUrl(n)),
      url: `${siteUrl()}${path}`,
      offers: { '@type': 'Offer', price: (p.priceCents / 100).toFixed(2), priceCurrency: shopCurrency(), availability: p.inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock' },
    }
    return c.html(
      page(
        { title: `${p.name} — ${SHOP_NAME}`, description: short(p.description) || p.name, path, image: imageUrl(p.images[0]), head: html`<script type="application/ld+json">${jsonForScript(ld)}</script>` },
        html`<p><a href="/shop">← ${t('All products')}</a></p>
          <div class="hero">
            <div>${p.images.map((n) => html`<img src="/api/shop/images/${n}" alt="${p.name}" />`)}</div>
            <div>
              <h1>${p.name}</h1>
              <p class="price">${formatMoney(p.priceCents)}</p>
              <p>${p.description ?? ''}</p>
              ${p.inStock ? html`<button type="button" data-add="${p.id}">${t('Add to cart')}</button>` : html`<p class="muted">${t('Out of stock')}</p>`}
            </div>
          </div>`,
      ),
    )
  })
  .get('/shop/cart', async (c) => {
    const catalog = Object.fromEntries((await activeProducts()).map((p) => [p.id, { name: p.name, priceCents: p.priceCents }]))
    return c.html(
      page(
        { title: `${t('Cart')} — ${SHOP_NAME}`, path: '/shop/cart' },
        html`<h1>${t('Cart')}</h1>
          <script type="application/json" id="catalog" data-currency="${shopCurrency()}">
            ${jsonForScript(catalog)}
          </script>
          <table>
            <tbody id="cart-items"></tbody>
          </table>
          <p>${t('Total')}: <strong id="cart-total"></strong></p>
          <form id="checkout">
            <input name="name" placeholder="${t('Name')}" required maxlength="200" />
            <input name="email" type="email" placeholder="${t('E-mail')}" required maxlength="200" />
            <input name="phone" placeholder="${t('Phone')}" required maxlength="50" />
            <textarea name="address" placeholder="${t('Delivery address')}" required maxlength="1000"></textarea>
            <textarea name="comment" placeholder="${t('Comment (optional)')}" maxlength="2000"></textarea>
            <input name="website" style="display:none" tabindex="-1" autocomplete="off" />
            <p id="checkout-error" class="muted"></p>
            <button>${t('Place order')}</button>
          </form>`,
      ),
    )
  })
  .get('/shop/order/:token', async (c) => {
    const [order] = await db.select().from(orders).where(eq(orders.tokenHash, hashToken(c.req.param('token'))))
    if (!order) return c.html(page({ title: t('Order not found'), path: '/shop' }, html`<h1>${t('Order not found')}</h1>`), 404)
    const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id))
    const [contact] = await db.select({ name: contacts.name }).from(contacts).where(eq(contacts.id, order.contactId))
    const waiting = order.status === 'pending_payment'
    c.header('x-robots-tag', 'noindex')
    return c.html(
      page(
        { title: `${t('Order #{id}', { id: order.id })} — ${SHOP_NAME}`, path: '/shop', refresh: waiting ? 15 : undefined },
        html`<h1>${t('Order #{id}', { id: order.id })}</h1>
          <p>${t('Thank you, {name}!', { name: (contact?.name ?? '').split(' ')[0] })}</p>
          <p><strong>${STATUS_TEXT[order.status] ?? order.status}</strong></p>
          <table>
            ${items.map((i) => html`<tr><td>${i.name}</td><td>${i.qty} ×</td><td>${formatMoney(i.priceCents, order.currency)}</td></tr>`)}
          </table>
          <p class="price">${t('Total')}: ${formatMoney(order.totalCents, order.currency)}</p>
          ${waiting ? html`<p class="muted">${t('This page updates every 15 seconds.')}</p>` : ''}`,
      ),
    )
  })
  .get('/sitemap.xml', async (c) => {
    const urls = [`${siteUrl()}/shop`, ...(await activeProducts()).map((p) => `${siteUrl()}/shop/p/${encodeURIComponent(p.slug)}`)]
    const body = html`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => html`  <url><loc>${u}</loc></url>
`)}</urlset>`
    c.header('content-type', 'application/xml; charset=utf-8')
    return c.body((await body).toString())
  })
