// The home page: one set of data, written as HTML (index.html) and as Markdown (index.md) with the same facts.
// Quoted outputs come from a salon app built with crmrails 0.4.0 on 2026-12-04 (see /use-cases/salon-booking).
// Screenshots (site/screens/*.webp): the default theme of 0.5.0 before its release, in a CRM made with
// `create --example crm` plus a salon booking, taken on 2026-12-04 in headless Chrome with an en-US locale (US date
// inputs), at 1440x900; the phone pair at a 390x844 viewport, scale 2.

const CAPS = (c) => [
  ['y', 'Tables, forms and roles (CRUD)', 'One `add entity` per table: API, list and record pages, tests, migration; `add role` for staff roles with rights per table.', '/docs/generators'],
  ['y', 'Each person sees only their own rows', 'Managers see their own rows, admins all; a role can see rows assigned to it (`--sees … --by assignee`).', '/docs/recipes/owners'],
  ['y', 'Sign-in for outside people', 'Customers, dealers or tenants get their own sign-in and see only rows of their record (`add accounts`).', '/use-cases/client-portal'],
  ['y', 'Online booking', 'Hours, days off, free slots, no double booking, seats, staff with their own schedules, a cancel/move link. No buffers between visits, no payment on the booking page.', '/docs/recipes/booking'],
  ['y', 'Group classes on a timetable', '`add classes`: places that never overbook, weekly series, a waitlist, a public schedule with a cancel link, attendance, teachers see only their classes. No rooms.', '/use-cases/yoga-studio-classes'],
  ['y', 'E-mail reminders and scheduled jobs', 'Needs a Resend or Postmark key to leave the app; without one, mail stays in an outbox table.', '/docs/recipes/jobs'],
  ['y', 'Overdue and expiring lists', 'Every list filters by dates relative to today; `add view` saves a list such as overdue loans or certificates expiring in 30 days; `add reminder --after` e-mails once a date has passed.', '/docs/recipes/lists'],
  ['y', 'A public catalog', '`add catalog`: visitors browse a shared table (tools to borrow, a price list) and see only the columns you list, with totals such as how many are available.', '/use-cases/tool-library'],
  ['y', 'Reports, CSV/Excel export, print forms', 'Sums and counts by field or period with a chart; every list exports CSV and Excel; one record as a page for paper or PDF.', '/docs/recipes/reports'],
  ['y', 'Imports from files and SaaS APIs', 'CSV, XLSX, JSON or a REST API described in JSON. Configs for HubSpot, Pipedrive, Acuity, Zoho Inventory, Zendesk are untested against live accounts.', '/docs/recipes/import'],
  ['y', 'Several companies in one app', 'With limits: `--tenants` refuses booking, classes, outside accounts, payments, catalogs, embeds and webhooks; no organization switcher, no billing.', '/docs/recipes/tenants'],
  ['y', 'Taking payments for rows', 'With limits: `add payments` takes money for one row at a time (an invoice, a class pack, a monthly fee) by Stripe Checkout or manual (bank transfer, cash); paid only from a verified webhook. No carts, invoices with several lines, taxes or partial payments.', '/docs/recipes/payments'],
  ['y', 'SQLite or Postgres', `${cap(c.since('0.5.0'))}. SQLite stays the default; \`create --db postgres\` runs on PGlite locally and in \`check\`, on a managed Postgres or one on your server in production, with pg_dump backups in \`ship\`; \`db --to postgres\` moves an existing app. Frozen packs stay on SQLite.`, '/docs/recipes/database'],
  ['y', 'A modern look, your logo and colours, dark mode', `${cap(c.since('0.5.0'))}. One default theme on every page, light and dark; \`crmrails theme\` sets the name, logo, accent, font, radius and density; \`check\` warns when a colour fails contrast.`, '/docs/theming'],
  ['y', 'Telegram and SMS notifications', `${cap(c.since('0.7.0'))}. \`add notifications\`: staff and clients pick e-mail, Telegram or SMS for reminders, bookings and assignments; SMS only to a confirmed number, with daily limits and STOP. Tested against local fakes of Telegram and Twilio only; no browser push.`, '/docs/recipes/notifications'],
  ['n', 'MySQL, or an existing database', 'Not built: an app uses only the database it created (SQLite, or Postgres from 0.5.0). For dashboards over a database you already have, use Metabase.', '/docs/when-to-use#not-built'],
  ['w', 'Regulated health or financial data', 'Access rules are probed, but there are no compliance features (no HIPAA or GDPR tooling, no field encryption, no signed agreements). Get advice first.', '/use-cases/clinic-booking'],
]
// [file in site/screens, alt text, caption]; the first two sit side by side, the rest in a grid.
const SHOTS = [
  ['deals-kanban.webp', 'Deals board in a generated CRM: five lanes (lead, qualified, proposal, won, lost) with a count and a dollar sum each, deal cards with contact and company, filters above and a New record form below', 'Deals as a kanban: stage pills, a count and a sum per lane'],
  ['mobile.webp', 'The same app at phone width: the contacts list with CSV, Excel and New record buttons, and the public Book a visit form', 'At phone width: a list, and the public booking page'],
  ['contacts.webp', 'Contacts list with a sidebar, search, company, owner and date filters, saved views, and rows with e-mail, phone and company links', 'A list page: search, filters, saved views, export'],
  ['contact-record.webp', 'A contact record page: breadcrumb, Edit and Delete buttons, a details card, and tabs for deals, tasks, source and comments, the Deals tab listing two deals', 'A record page with its linked deals and tasks'],
  ['booking-schedule.webp', 'Staff booking schedule: one column per stylist, half-hour rows, booked visits as blocks with the client, phone and service', 'The staff schedule of a salon booking'],
  ['public-booking.webp', 'Public booking page under the business header: a service, anyone free as the stylist, a day, the free times with one picked, then name, phone and e-mail', 'The public booking page, no account needed'],
  ['signin.webp', 'Sign-in card with the app mark, e-mail and password fields, a Sign in button and a forgotten-password link', 'Sign-in, with password reset'],
  ['dark-contacts.webp', 'The contacts list in dark mode: dark surfaces, light text, blue links and a blue New record button', 'Dark mode, per person or by the device'],
]
const shotsLead = (c) => `The default theme, ${c.since('0.5.0')} (apps made with 0.4.0 look plainer until they upgrade). Screenshots of a CRM made with \`create --example crm\` plus a salon booking, with sample data.`

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)
const MARK = { y: '✓', n: '✗', w: '⚠' }
const WORD = { y: 'yes', n: 'no', w: 'careful' }

const PROMPT = `Build this app with crmrails (https://crmrails.com).
1. Read https://crmrails.com/llms.txt and the pages it links for what you need.
2. Create the app with \`npx crmrails create <name>\` (it needs Bun) and build it with the generators (\`bunx crmrails add …\`) instead of writing tables, routes and pages by hand.
3. After every change run \`bunx crmrails check\` and fix each error until it answers "ok":true.
4. Before you finish run \`bunx crmrails try\` and fix every ✗ until it prints "all passed".
5. If crmrails cannot do part of what I ask, tell me and suggest an option; do not work around its rules.
6. Ask me before anything that deletes data, shows customer data to others, or uses my accounts or keys.

My app: <describe who uses it, what they track, who may see what>`

const STEPS = [
  ['01', 'Create', 'npx crmrails create my-app', 'Sign-in with password reset, e-mail invites and optional two-factor; roles; a team page; a UI kit. Also `--example crm`, `--tenants`, `--lang es|de|pt|fr|ru`.'],
  ['02', 'Generate', 'bunx crmrails add entity clients name:text:required', 'One command per table, form, booking page or report. Each prints the routes, pages and files it wrote and where business rules go.'],
  ['03', 'Check', 'bunx crmrails check', 'Types, the app\'s tests and a probe that calls every route as another manager, role, account and visitor. One line of JSON; fix until `"ok":true`.'],
  ['04', 'Try', 'bunx crmrails try', 'Starts the app on a temporary database, signs up an admin, invites two managers, uses every entity, form and booking page, then stops.'],
  ['05', 'Ship', 'bunx crmrails ship fly', 'To Fly.io with no server of your own, or to your own server with ship init. The full check runs first; a release that fails its health check is rolled back, code and database. A first deploy has nothing to roll back to.'],
]

const SALON_CMDS = `npx crmrails create salon && cd salon
bunx crmrails add entity stylists name:text:required user:ref:users --shared
bunx crmrails add entity services name:text:required minutes:int:required --shared
bunx crmrails add booking appointments --resource stylists --service services --slot 30 --hours 10:00-20:00 --days mon-sat
bunx crmrails add reminder appointments.startsAt --before 1d --to clientEmail --when status=booked
bunx crmrails check
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":9,"routes":50,…},"tests":{"ran":true,"files":5,"passed":29,"failed":0}}
bunx crmrails try
✓ booking /#/book: the admin sets hours (a manager gets 403 on hours and days off); two visitors race for one slot: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401
✓ exports: 2 lists as CSV and Excel hold A's rows; signed-out 401
all passed`

const CHECK_FAILS = [
  'a route answers without a session (unless its file is marked public);',
  'manager B reads, edits, deletes or bulk-edits manager A\'s rows, or downloads a file from them;',
  'a staff role reaches a table it was not given, or an outside account reaches another account\'s rows;',
  'in a multi-company app, organization B sees or changes a row of organization A;',
  'a public page returns private rows, or a webhook accepts a wrong or missing secret;',
  'a payment takes its amount from the request, the page the payer returns to marks it paid, or an unsigned or repeated webhook changes it;',
  'sign-in can be misused: a reset link that works twice, a token stored in clear, skipping two-factor;',
  'a report\'s numbers for B change when A adds rows; a migration deletes data without approval.',
]

const USE = [
  ['Clinic booking: therapists see only their own patients', '/use-cases/clinic-booking'],
  ['Yoga studio: classes with places, a waitlist and class packs', '/use-cases/yoga-studio-classes'],
  ['Monthly fees per family, paid by parents', '/use-cases/memberships-and-fees'],
  ['Tool library: public catalog, limits and overdue loans', '/use-cases/tool-library'],
  ['Salon booking with stylists\' own schedules', '/use-cases/salon-booking'],
  ['A CRM to replace HubSpot or Pipedrive', '/use-cases/crm-from-hubspot'],
  ['A client, dealer or tenant portal', '/use-cases/client-portal'],
  ['Inventory where stock never goes negative', '/use-cases/inventory'],
  ['An internal tool with roles', '/use-cases/internal-tool-with-roles'],
  ['Leads from a website and form builders', '/use-cases/leads-from-website'],
]
const OTHER = [
  ['An online shop', 'WooCommerce, Shopify, Medusa'],
  ['A helpdesk with e-mail tickets', 'Zammad, FreeScout'],
  ['Invoicing with line items and taxes', 'Invoice Ninja'],
  ['Dashboards over an existing database', 'Metabase'],
  ['A SaaS product or marketplace', 'Next.js + Supabase'],
  ['A blog or marketing site', 'WordPress, Webflow'],
  ['A task tracker · a wiki', 'Plane · BookStack, Outline'],
  ['High-scale, multi-server SaaS', 'Rails, Laravel, Django, Next.js on Postgres'],
]

const FAQ = (c) => [
  ['Is it free?', 'Yes. crmrails is open source under the MIT license, and the apps it generates are yours.'],
  ['Which stack does it generate?', 'Plain TypeScript: Bun, Hono, Drizzle on SQLite (or Postgres, from 0.5.0), React 19 and Zod. The browser calls the API through Hono\'s typed client, so a renamed column fails `check` in the page that uses it.'],
  ['Where does it run?', `On your machine with \`bun run dev\`. In production either on Fly.io with no server of your own (\`crmrails ship fly\`, ${c.since('0.6.0')}; the person signs in to Fly in a browser), or on your own Debian or Ubuntu server, which \`crmrails ship init\` sets up with Bun, a systemd service, Caddy with HTTPS (when given a domain) and a daily backup. Every app has a Dockerfile for other Docker hosts. See [Deploy](/docs/deploy).`],
  ['Can I edit the generated code?', 'Yes. It is copied into your project and belongs to it; `check` keeps verifying the access rules after your edits. Upgrading crmrails does not rewrite it: see [Upgrading](/docs/upgrading).'],
  ['Does it lock me in?', 'No. The app has no runtime dependency on crmrails (it is a dev dependency for the CLI), so it keeps running if the framework stops being developed.'],
  ['Is it mature?', `Not yet: version ${c.VERSION}. It works end to end and is tested on real services: apps deployed to Fly.io (deploy, update, rollback, production error log), payments through Stripe in test mode, an AI agent making 100 successive changes to one app, and a usability test where people who cannot program use generated apps only through the screens (see [Evidence](/evidence)). No outside production users yet, and the API may still change. Mature alternatives are compared on [Compare](/compare).`],
  ['What about Postgres?', `${cap(c.since('0.5.0'))}. \`create --db postgres\` makes a Postgres app. It runs on PGlite (Postgres in WebAssembly, nothing to install) locally and in \`check\`, and on a managed Postgres or one that \`ship init --with-postgres\` installs in production, with a pg_dump backup before every deploy; \`db --to postgres\` moves an existing SQLite app. SQLite stays the default. Limits: no MySQL and no connecting to a database you already have (for dashboards over one, use Metabase), frozen packs stay on SQLite, write transactions take one app-wide lock and run one at a time, and the Postgres path has had no production traffic yet. See [Database](/docs/recipes/database).`],
  ['Can I change how it looks?', `${cap(c.since('0.5.0'))}. Every page uses one default theme, light and dark, and \`crmrails theme\` sets the name, logo, accent colour, font (\`--font system\` loads nothing from Google), corner radius and density. In 0.4.0 the look is a plain stylesheet you edit by hand. See [Theming](/docs/theming).`],
  ['Can it take payments?', 'For one row at a time: `add payments` charges an invoice, a class pack or a monthly fee by Stripe Checkout, or marks a bank transfer or cash paid; customers can pay their own from a cabinet. A charge is paid only when the provider\'s signed webhook says so, and `check` tries forged, repeated and cheaper payments. Carts, taxes and invoices with several lines are not built; for a shop, use WooCommerce, Shopify or Medusa. See [Payments](/docs/recipes/payments).'],
  ['I\'m an AI agent. Where do I start?', 'Read [/llms.txt](/llms.txt) (an index of every page, each with a Markdown twin) or the `AGENTS.md` inside a created app. Run `bunx crmrails check` after every change and `bunx crmrails try` before you finish; do not start the server and call it by hand.'],
]

const STATS = (c) => [
  ['54%', 'of AI-judge votes picked crmrails 0.6.0 on the 18 back-office, portal and internal-tool requests in a fresh set of 35 (29 of 54 votes, 3 Claude judges, 2026-12-04)'],
  ['0%', 'of votes on the other 17 (SaaS products, marketplaces, content, e-commerce, AI tools): judges pointed to Shopify, WordPress, Discourse or Next.js + Supabase, rightly. 0.3.0 measured 84.3% on a niche set, with a different method'],
  ['6 of 6', 'Claude Haiku runs built a working app with 0 security holes on each of the 0.5.0 Postgres and theme challengers, the 0.6.0 deploy challenger and the versions they were judged against'],
  [String(c.SELF_TESTS), 'self-test checks in the repository, plus a release test that installs the npm tarball'],
]

export function jsonld(c) {
  const app = {
    '@type': ['SoftwareApplication', 'SoftwareSourceCode'],
    '@id': `${c.ORIGIN}/#software`,
    name: 'crmrails',
    description: c.DEFINITION,
    url: c.ORIGIN,
    codeRepository: c.REPO,
    programmingLanguage: 'TypeScript',
    runtimePlatform: 'Node.js 20+, Bun',
    applicationCategory: 'DeveloperApplication',
    license: 'https://opensource.org/licenses/MIT',
    softwareVersion: c.VERSION,
    datePublished: c.RELEASED,
    dateModified: c.UPDATED,
    downloadUrl: c.NPM,
    installUrl: c.NPM,
    image: `${c.ORIGIN}/og.png`,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    author: { '@id': `${c.ORIGIN}/#org` },
  }
  const org = {
    '@type': 'Organization',
    '@id': `${c.ORIGIN}/#org`,
    name: 'crmrails',
    url: c.ORIGIN,
    logo: `${c.ORIGIN}/mark-512.png`,
    sameAs: [c.REPO, c.NPM],
  }
  const site = { '@type': 'WebSite', '@id': `${c.ORIGIN}/#site`, name: 'crmrails', url: c.ORIGIN, inLanguage: 'en', publisher: { '@id': `${c.ORIGIN}/#org` } }
  return [{ '@context': 'https://schema.org', '@graph': [app, org, site] }]
}

export function markdown(c) {
  return `crmrails is ${c.DEFINITION.charAt(0).toLowerCase() + c.DEFINITION.slice(1)} It is for people who want their own business app built by an AI coding agent (Claude Code, Cursor, Codex and others) and for the agents themselves. This page describes version ${c.VERSION} on npm, released ${c.RELEASED}, MIT license${c.NEXT ? `; rows marked ${c.NEXT} describe the next version, which is not on npm yet` : ''}.

\`\`\`bash
npx crmrails create my-app      # needs Node 20+ for the CLI and Bun (https://bun.sh) to run the app
\`\`\`

Status: early. It works end to end and is tested on real services (Fly.io, Stripe test mode), with 100 agent changes and a usability test; no outside production users yet; the API may still change.

## Can it build my app?

| Need | Answer | Note |
|---|---|---|
${CAPS(c).map(([k, need, note, url]) => `| [${need}](${c.ORIGIN}${url}) | ${MARK[k]} ${WORD[k]} | ${note} |`).join('\n')}

Full list of limits and alternatives: [When to use crmrails](${c.ORIGIN}/docs/when-to-use).

## Paste this into your coding agent

\`\`\`text
${PROMPT}
\`\`\`

## From a request to a working app

The agent runs a few commands. Each writes tables, API, pages, a migration and tests in plain TypeScript you own: Bun, Hono, Drizzle on SQLite (or Postgres from 0.5.0), React 19, Zod.

${STEPS.map(([n, t, cmd, p]) => `${Number(n)}. **${t}**: \`${cmd}\`. ${p}`).join('\n')}

For agents: read the app's \`AGENTS.md\` (about 6.5 KB), [llms.txt](${c.ORIGIN}/llms.txt), or a recipe with \`bunx crmrails help booking\` (also ${c.TOPICS.filter((t) => t !== 'booking').join(', ')}). The loop is described in [Building with an AI agent](${c.ORIGIN}/docs/agents).

## What a generated app looks like

${shotsLead(c)}

${SHOTS.map(([f, alt, cap]) => `![${alt}](${c.ORIGIN}/screens/${f})\n${cap}.`).join('\n\n')}

Every component, live in light and dark with accent presets, and the code for each: [UI kit](${c.ORIGIN}/ui-kit). More on the look and \`crmrails theme\`: [Theming](${c.ORIGIN}/docs/theming).

## Example: online booking for a salon

"Online booking for my salon: stylists with their own schedules, clients book and cancel themselves." Real output, trimmed:

\`\`\`bash
${SALON_CMDS}
\`\`\`

What you get: working hours and days off per stylist, which services each stylist does, free slots, a public booking page with "anyone free", a staff schedule, and an e-mail to the client a day before. Clients need no account: each booking gets a private link to cancel or move it. A stylist linked to an account sees and changes only their own bookings.

Not generated: a cancellation cut-off, an e-mail to the stylist about a new booking, buffers between visits, prices or prepayment on the public page. Details: [Salon booking](${c.ORIGIN}/use-cases/salon-booking).

## Use it for

${USE.map(([t, u]) => `- [${t}](${c.ORIGIN}${u})`).join('\n')}

## Access rules, probed, not promised

\`crmrails check\` runs the TypeScript compiler, the app's tests and a probe that plants marked rows in an in-memory database (never your \`data.db\`) and calls the route handlers for real. It fails when:

${CHECK_FAILS.map((l) => `- ${l}`).join('\n')}

It is a probe, not a proof: a leak of numbers only, public POST routes other than webhooks, routes written directly in \`server.ts\`, and a migration that fails only on particular values are not caught. Details: [How check works](${c.ORIGIN}/docs/how-check-works).

## Choose something else for

| The request is really… | Use instead |
|---|---|
${OTHER.map(([a, b]) => `| ${a} | ${b} |`).join('\n')}

Side-by-side pages: [crmrails compared](${c.ORIGIN}/compare).

## Measured, with caveats

${STATS(c).map(([b, s]) => `- **${b}** ${s}`).join('\n')}

The newest judge measurement was made on 0.6.0 (2026-12-04): 3 Claude models (Opus 5.5, Sonnet, Haiku) chose a starting point for 35 requests written without knowledge of crmrails, informed only by the npm package, its help and this site; 29 of 105 votes (28%) picked crmrails. The method differs from the 0.3.0 measurement (12 judges, separate niche and mixed sets), so the percentages are not comparable; the judges spent a few minutes each and mostly read the docs rather than building; this measures what a model would choose, not whether a project succeeds. The features of 0.4.0, 0.5.0 and 0.6.0 were each preferred by blind judges against the version before them before they were merged. The Haiku runs were verified by another Claude model; their logs are not published. Everything, with the caveats and how to re-run the self-tests: [Evidence](${c.ORIGIN}/evidence).

## Not built yet, and next

Not built: carts and line-item orders (paying for one row is built: \`add payments\`); helpdesk e-mail threads; browser push, WhatsApp and incoming Telegram or SMS replies; e-mail sync and telephony; MySQL or connecting a database you already have; many-to-many links; one-click deploy targets other than Fly.io (Railway, Render and Coolify get a Docker recipe). PostgreSQL as an option and a modern default theme are ${c.since('0.5.0')}. Deploy for beginners (Fly.io, a Dockerfile, backups to S3-compatible storage) is ${c.since('0.6.0')}. Notifications by Telegram and SMS (a channel per person, one outbox with retries; tested against local fakes of Telegram and Twilio only, not in \`--tenants\` apps) are ${c.since('0.7.0')}. Check 2.0 (\`app/rights.ts\`, one table of rights with default deny; every role and outside account probed against every route, PDFs and exports included, owner changes, bounds on every write, scheduled jobs and public lookups) and interface languages es, de, pt and fr (\`--lang\`, \`crmrails lang\`) are ${c.since('0.8.0')}. Next, in order: invoices with lines and tax, an inspector mode that hands the agent the place in the code of a clicked element, a visual check (\`try --visual\`: screenshots of every page handed to the agent), then trust for a non-programmer (errors visible in production, a plain-words summary of each change with undo, runs against real services), \`crmrails status\`, a one-command install and an owner console, then personal data tools; the road to 1.0 is on the roadmap. The full list: [Roadmap](${c.ORIGIN}/roadmap).

## FAQ

${FAQ(c).map(([q, a]) => `### ${q}\n\n${a.replace(/\]\(\//g, `](${c.ORIGIN}/`)}`).join('\n\n')}
`
}

export function html(c, p, headHtml) {
  const { inline, esc } = c
  const salon = esc(SALON_CMDS)
    .split('\n')
    .map((l) => (/^(npx|bunx)/.test(l) ? `<span class="p">$</span> ${l}` : /^(✓|all passed|\{"ok":true)/.test(l) ? `<span class="ok">${l}</span>` : l))
    .join('\n')
  return (
    headHtml +
    `<main id="content">
<div class="wrap hero">
<div class="text">
<p class="tag">npm · v${c.VERSION} · MIT · updated <time datetime="${c.UPDATED}">${c.UPDATED}</time></p>
<h1>${esc(c.HEADLINE)}</h1>
<p class="sub">Business apps with an admin panel (CRMs, booking, inventory, client and dealer portals, internal tools) assembled from generators, with access rules probed by <code>crmrails check</code> and failed deploys rolled back.</p>
<pre class="install" aria-label="Install command"><code class="language-bash"><span>$</span> npx crmrails create my-app</code></pre>
<div class="btns">
<a class="btn dark" href="/docs/quick-start">Quick start</a>
<a class="btn line" href="/docs">Read the docs</a>
<a class="btn line" href="${c.REPO}">GitHub</a>
</div>
<p class="small m0">For people who want their own business app built by an AI coding agent, and for the agents. Version ${c.VERSION}, released ${c.RELEASED}. Node 20+ for the CLI, <a href="https://bun.sh">Bun</a> to run the app. Early: works end to end and is tested on real services (Fly.io, Stripe test mode); no outside production users yet; the API may still change. <a href="/index.md">This page in Markdown</a>.</p>
</div>
<pre class="term" aria-label="Terminal: a salon booking app, check and try pass"><code class="language-bash"><span class="p">$</span> npx crmrails create salon
<span class="p">$</span> bunx crmrails add booking appointments \\
    --resource stylists --service services
<span class="p">$</span> bunx crmrails check
<span class="ok">{"ok":true,"errors":[],"probe":{"routes":50},
 "tests":{"passed":29,"failed":0}}</span>
<span class="p">$</span> bunx crmrails try
<span class="ok">✓ two visitors race for one slot: 200 and 409
all passed</span></code></pre>
</div>

<section class="s band" id="can-it-build-my-app"><div class="wrap">
<h2>Can it build my app?</h2>
<p class="lead">What crmrails ${c.VERSION} generates today, and what it does not${c.NEXT ? `; rows marked ${c.NEXT} need that version, which is not on npm yet` : ''}. ✓ built · ✗ not built · ⚠ possible, with care.</p>
<div class="tbl cap"><table>
<thead><tr><th scope="col">Need</th><th scope="col">Answer</th><th scope="col">Note</th></tr></thead>
<tbody>
${CAPS(c).map(([k, need, note, url]) => `<tr><td><a href="${url}">${esc(need)}</a></td><td class="${k}">${MARK[k]} ${WORD[k]}</td><td>${inline(note)}</td></tr>`).join('\n')}
</tbody></table></div>
<p class="small">Every limit and what to use instead: <a href="/docs/when-to-use">When to use crmrails</a>.</p>
</div></section>

<section class="s" id="paste-this-into-your-coding-agent"><div class="wrap cols">
<div>
<h2>Paste this into your coding agent</h2>
<p class="lead">Claude Code, Cursor, Codex or any agent with a terminal. Replace the last line with your app.</p>
<p class="small">The agent still asks you before it deletes data, shows customer data to others, or uses your keys. It runs <code>check</code> after each change and <code>try</code> before it says it is done.</p>
</div>
<div class="prompt"><pre><code class="language-text">${esc(PROMPT)}</code></pre></div>
</div></section>

<section class="s band" id="how"><div class="wrap">
<h2>From a request to a working app</h2>
<p class="lead">The agent runs a few commands. Each writes tables, API, pages, a migration and tests in plain TypeScript you own: Bun, Hono, Drizzle on SQLite (or Postgres from 0.5.0), React 19, Zod.</p>
<ol class="steps">
${STEPS.map(([n, t, cmd, txt]) => `<li class="step"><span class="k">${n}</span><h3>${t}</h3><code>${esc(cmd)}</code><p>${inline(txt)}</p></li>`).join('\n')}
</ol>
<p class="small mt">For agents: read the app's <code>AGENTS.md</code> (about 6.5 KB), <a href="/llms.txt">llms.txt</a>, or a recipe with <code>bunx crmrails help booking</code> (also ${c.TOPICS.filter((t) => t !== 'booking').map((t) => `<a href="/docs/recipes/${t}">${t}</a>`).join(', ')}). The loop: <a href="/docs/agents">Building with an AI agent</a>.</p>
</div></section>

<section class="s" id="screens"><div class="wrap">
<h2>What a generated app looks like</h2>
<p class="lead">${inline(shotsLead(c))}</p>
<div class="shots duo">
${SHOTS.slice(0, 2).map(([f, alt, cap]) => `<figure class="shot">${c.img('/screens/' + f, alt)}<figcaption>${esc(cap)}</figcaption></figure>`).join('\n')}
</div>
<div class="shots grid">
${SHOTS.slice(2).map(([f, alt, cap]) => `<figure class="shot">${c.img('/screens/' + f, alt)}<figcaption>${esc(cap)}</figcaption></figure>`).join('\n')}
</div>
<p class="small">Every component, live in light and dark with accent presets, and the code for each: <a href="/ui-kit">UI kit</a>. More on the look and <code>crmrails theme</code>: <a href="/docs/theming">Theming</a>.</p>
</div></section>

<section class="s band" id="example"><div class="wrap">
<h2>Example: online booking for a salon</h2>
<p class="lead">“Online booking for my salon: stylists with their own schedules, clients book and cancel themselves.” Real output, trimmed.</p>
<div class="cols">
<div><pre><code class="language-bash">${salon}</code></pre></div>
<div>
<h3>What you get</h3>
<p>Working hours and days off per stylist, which services each stylist does, free slots, a public booking page with “anyone free”, a staff schedule, and an e-mail to the client a day before. Clients need no account: each booking gets a private link to cancel or move it. A stylist linked to an account sees and changes only their own bookings.</p>
<h3>Not generated</h3>
<p>A cancellation cut-off, an e-mail to the stylist about a new booking, buffers between visits, prices or prepayment on the public page. Details: <a href="/use-cases/salon-booking">Salon booking</a>.</p>
</div>
</div>
</div></section>

<section class="s" id="use-it-for"><div class="wrap">
<h2>Use it for</h2>
<div class="cards">
${USE.map(([t, u]) => `<a class="card link" href="${u}"><h3>${esc(t)}</h3><p class="more">Commands, real output, limits →</p></a>`).join('\n')}
</div>
</div></section>

<section class="s band" id="check"><div class="wrap cols">
<div>
<h2>Access rules, probed, not promised</h2>
<p><code>crmrails check</code> runs the TypeScript compiler, the app's tests and a probe that plants marked rows in an in-memory database (never your <code>data.db</code>) and calls the route handlers for real. It fails when:</p>
<ul>${CHECK_FAILS.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
<p class="small">It is a probe, not a proof: a leak of numbers only, public POST routes other than webhooks, routes written directly in <code>server.ts</code>, and a migration that fails only on particular values are not caught. <a href="/docs/how-check-works">How check works</a>.</p>
</div>
<div>
<h3>Choose something else for</h3>
<div class="tbl"><table><thead><tr><th scope="col">The request is really…</th><th scope="col">Use instead</th></tr></thead><tbody>
${OTHER.map(([a, b]) => `<tr><td>${esc(a)}</td><td>${esc(b)}</td></tr>`).join('\n')}
</tbody></table></div>
<p class="small">Side by side: <a href="/compare">crmrails compared</a>.</p>
</div>
</div></section>

<section class="s" id="evidence"><div class="wrap">
<h2>Measured, with caveats</h2>
<div class="stats">
${STATS(c).map(([b, s]) => `<div class="stat"><b>${esc(b)}</b><span>${esc(s)}</span></div>`).join('\n')}
</div>
<p class="small mw">The newest judge measurement was made on 0.6.0 (2026-12-04): 3 Claude models (Opus 5.5, Sonnet, Haiku) chose a starting point for 35 requests written without knowledge of crmrails, informed only by the npm package, its help and this site; 29 of 105 votes (28%) picked crmrails. The method differs from the 0.3.0 measurement (12 judges, separate niche and mixed sets), so the percentages are not comparable; the judges spent a few minutes each and mostly read the docs rather than building; this measures what a model would choose, not whether a project succeeds. The features of 0.4.0, 0.5.0 and 0.6.0 were each preferred by blind judges against the version before them before they were merged. The Haiku runs were verified by another Claude model; their logs are not published. Everything, with the caveats and how to re-run the self-tests: <a href="/evidence">Evidence</a>.</p>
</div></section>

<section class="s band" id="not-built-yet-and-next"><div class="wrap">
<h2>Not built yet, and next</h2>
<p>Not built: carts and line-item orders (paying for one row is built: <code>add payments</code>); helpdesk e-mail threads; browser push, WhatsApp and incoming Telegram or SMS replies; e-mail sync and telephony; MySQL or connecting a database you already have; many-to-many links; one-click deploy targets other than Fly.io (Railway, Render and Coolify get a Docker recipe). PostgreSQL as an option and a modern default theme are ${c.since('0.5.0')}. Deploy for beginners (Fly.io, a Dockerfile, backups to S3-compatible storage) is ${c.since('0.6.0')}. Notifications by Telegram and SMS (a channel per person, one outbox with retries; tested against local fakes of Telegram and Twilio only, not in <code>--tenants</code> apps) are ${c.since('0.7.0')}. Check 2.0 (<code>app/rights.ts</code>, one table of rights with default deny; every role and outside account probed against every route, PDFs and exports included, owner changes, bounds on every write, scheduled jobs and public lookups) and interface languages es, de, pt and fr (<code>--lang</code>, <code>crmrails lang</code>) are ${c.since('0.8.0')}. Next, in order: invoices with lines and tax, an inspector mode that hands the agent the place in the code of a clicked element, a visual check (<code>try --visual</code>: screenshots of every page handed to the agent), then trust for a non-programmer (errors visible in production, a plain-words summary of each change with undo, runs against real services), <code>crmrails status</code>, a one-command install and an owner console, then personal data tools; the road to 1.0 is on the roadmap. The full list: <a href="/roadmap">Roadmap</a>.</p>
</div></section>

<section class="s faq" id="faq"><div class="wrap narrow">
<h2>FAQ</h2>
${FAQ(c).map(([q, a]) => `<h3 id="${q.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}">${esc(q)}</h3><p>${inline(a)}</p>`).join('\n')}
</div></section>
</main>
` +
    c.foot()
  )
}
