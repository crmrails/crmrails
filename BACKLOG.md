# Backlog

What AI judges named as missing when they chose another starting point over crmrails. Collected from the four latest measurements of the current version (two on the original 35 requests, two on a holdout set of 35 new ones; 12 judges, 70 requests). "Mentions" = in how many of the four measurements the topic came up. Work is taken from here as tournament challengers, two or three at a time, each one judged blind against `main` before it is merged.

Status: **building** = a challenger in the current tournament; **done** = merged; empty = not started.

| # | Missing | Mentions | Requests it affects | Status |
|---|---|---|---|---|
| 1 | **External sign-in and custom roles**: customer, partner, dealer, resident, student accounts that see only their own rows; staff roles beyond admin/manager (doctor, technician, team lead), "I see what is assigned to me", approval by a manager | 4 of 4, deal-breaker | client cabinets, partner and dealer portals, HR, clinic, residents' requests, school | done |
| 2 | **Notifications and scheduled jobs**: reminders before a booking, deadline, debt or vaccination; monthly charges; broadcasts. E-mail part and the scheduler are being built; **SMS and Telegram are not** | 4 of 4 | booking, clinic, rent, law firm, fleet, bot admin | done for e-mail and scheduled jobs; SMS and Telegram not built |
| 3 | **File field type**: contracts, photos, CVs, layouts; download with the row's access rules | 4 of 4 | law firm, print shop, hiring, CRM | done |
| 4 | **Reports and documents out**: charts and dashboards, CSV/Excel export, print forms and PDF (invoices, work orders, delivery notes, estimates) | 4 of 4 | sales dashboard, invoices, timesheets, warehouse, catering | done |
| 5 | **Online payments and line-item documents**: an order or invoice with several lines, a cart, a payment provider adapter, on the generator path (the shop pack is frozen) | 4 of 4, deal-breaker | shop, café orders, school fees, events, B2B catalog | |
| 6 | **Moving out of a SaaS, deeper**: ready import configs for HubSpot, Pipedrive, Salesforce, Zoho, Calendly/Acuity Scheduling, Zoho Inventory, Zendesk/Freshdesk; **owner per row mapped from the source's responsible user** (today every imported row gets one owner); POST-based list endpoints; OAuth token refresh; webhook tokens in the URL from `.env`; opening balances; importing history and comments | 4 of 4, deal-breaker in two | every "we are leaving a paid SaaS" request | done (example configs for HubSpot, Pipedrive, Acuity Scheduling, Zoho Inventory and Zendesk, not tested against live accounts; no Salesforce, Calendly or Freshdesk examples) |
| 7 | **Sign-in basics**: password reset, changing one's own password, invite by e-mail, two-factor sign-in, e-mail verification | 4 of 4 | almost every app | done |
| 8 | **Booking, deeper**: a master or doctor is a user with their own schedule; which services each resource does; "any free master"; **seat capacity per slot** (a tour for 20); customers cancel or move their booking; multi-day rental | 4 of 4 | salon, clinic, tours, rental, Calendly/Acuity Scheduling moves | done (no buffers between visits, no resource groups, no prices or payment on the public page) |
| 9 | **Comments and history per record** as a generator; e-mail in and out per ticket; SLA (on the generator path; the helpdesk pack is frozen) | 3 of 4 | helpdesk, repair service, law firm, residents | comments and history done with item 13 (`add comments`); e-mail per ticket and SLA not built |
| 10 | **Totals, deeper**: a bound against a column of the row (item quantity, tour capacity, visits on a pass), partial sums (issued minus returned), totals grouped by a second key (stock per warehouse) | 3 of 4 | rental, tours, pool passes, warehouse | |
| 11 | **Data modeling**: many-to-many links, unique pairs (a student once per lesson: 409, not 500), bulk grid entry (attendance for a group), an `add field` generator that updates API, pages and tests, a sensible record label (a lesson is named by its date) | 3 of 4 | school, events, pool, any change after the first build | |
| 12 | **Public status by number and secret code** as one command (repair receipt, gift certificate, order) | 2 of 4 | repair service, certificates, residents, workshop | the check already covers it; no generator yet |
| 13 | **Day-one CRM depth**: tasks, calendar, e-mail sync, telephony, saved views, bulk edit | 2 of 4 | moving off HubSpot or Pipedrive (Twenty wins there) | done for tasks, calendars, saved views, bulk edit, comments and history (`add tasks`, `add calendar`, `add views`, `add bulk`, `add comments`); e-mail sync and telephony not built; a task is seen by its assignee and admins, not by the owner of the record it is on |
| 14 | **Warehouse documents**: receipt and write-off documents, barcodes, several warehouses | 2 of 4 | Zoho Inventory move, warehouse, café supplies | |
| 15 | **Head-office view** across all organizations of a `--tenants` app | 2 of 4 | franchise | |
| 16 | **Russian done properly**: generators take Russian titles instead of leaving `// TODO translate`; `:label=` reaches page titles and enum values | 2 of 4 | every Russian-language app | |
| 17 | **Generator papercuts**: `price:money` silently becomes `priceCents`; ~~the booking path doubles (`/api/book/book`)~~ (fixed with item 8); `.default('')` next to `$defaultFn` makes Drizzle store `''` | 2 of 4 | — | |
| 18 | **Scale and maturity**: SQLite on one server only, a few seconds of downtime on deploy, little track record | 3 of 4, minor | multi-company SaaS, larger teams | not now, on purpose |
| 19 | Maps and route planning | 1 of 4 | water delivery, fleet | outside the niche |
| 20 | **Lead forms on any external site, and incoming webhooks**: `crmrails add embed <form> --allow mysite.com` gives a one-line snippet (script or iframe) and a CORS allowlist so a form on WordPress, Webflow, Wix, Squarespace or a landing page posts into the app; `crmrails add hook <source> --to <entity>` receives webhooks from form builders (Typeform, Webflow forms, Google Forms, Jotform) with field mapping by the same engine as import, a secret in the URL from `.env`, rate limit and de-duplication of repeated deliveries; UTM parameters and the source page are stored with the lead; check verifies every receiver has a secret and a rate limit and returns nothing private | owner's request | leads from the website, moving off HubSpot / Pipedrive | done (`add embed`, `add hook`, UTM, `LEAD_RULES` and round-robin; not in `--tenants` apps; forms with a pick list cannot be embedded; `crmrails try` does not post to embeds or webhooks; vendor examples not tested against live accounts) |

## Order after tournament 5

1. Sign-in basics (7) — cheap, every app needs it.
2. Reports and documents out (4) — mentioned in every measurement.
3. Moving out of a SaaS, deeper (6) — the "stop paying for a subscription" case; without a per-row owner a 10-manager CRM move breaks.
4. Next tournament: booking, deeper (8), data modeling (11) and lead forms on external sites with incoming webhooks (20) — finish the niches we already win, remove the most common hand-written code, and bring leads in from the website.
5. Totals, deeper (10) and public status by code (12).
6. Line-item documents and payments (5), comments and mail per record (9) — bring back shop and helpdesk as tools, not frozen packs.
7. Papercuts (16, 17) — alongside any tournament.

## Where other tools stay the better choice

Judges keep recommending a ready open-source product, and rightly, for: online shops (WooCommerce, Medusa), helpdesks (Zammad, FreeScout), dashboards over existing data (Metabase), task trackers (Plane), knowledge bases (Outline, BookStack), time tracking (Kimai), IT asset tracking (Snipe-IT), events with tickets (Pretix), freelancer invoicing (Invoice Ninja), a Telegram-bot admin next to a Python bot (Django admin). crmrails does not try to beat them at their own product; items 4, 5 and 9 only make the pieces available as tools.
