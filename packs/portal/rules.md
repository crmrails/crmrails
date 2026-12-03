## Pack: portal

Customers (contacts) get their own accounts. They are **not** users: no role, a separate cookie (`psid`), a separate guard.

| What | Where |
|---|---|
| Tables `portalAccounts`, `portalSessions`, `portalInvites`, `requests`; `REQUEST_STATUSES` | `app/db/portal.ts` |
| Guard `requirePortal`, filter `mine(account, table.contactId)`, cookie `psid` | `app/api/_portal.ts` |
| Portal sign-in, invite redemption, logout, optional sign-up (`PORTAL_SIGNUP=open`) | `app/api/portal-auth.ts` (public, rate-limited) |
| Staff create invite links | `app/api/portal-invites.ts`, "Invite to portal" on the contact card |
| Customer's requests | `app/api/portal-requests.ts` (`// crmrails:portal`), page `/#/portal` |
| Staff side of requests | `app/api/requests.ts`, page `/#/requests` |

- Invites: staff press "Invite to portal" on a contact with an email → a link `/#/portal/join/<token>` (also e-mailed to the contact; set `APP_URL` so it is absolute), valid 7 days, works once. The contact's email becomes the login. A new invite for a contact that already has an account resets its password.
- Self sign-up is off. With `PORTAL_SIGNUP=open` in `.env`, anyone can create an account; it creates a contact owned by the first admin.
- Never add a "client" role to `ROLES`: every `requireUser` endpoint would let customers in.

### Recipe: something customers see after signing in (e.g. "their invoices")

1. The table has `contactId` (references `contacts.id`) — that is what ties a row to a customer. Keep `ownerId` too if staff should see it by owner.
2. A new endpoint file starting with `// crmrails:portal`: `new Hono<PortalEnv>().use('*', requirePortal)` from `./_portal`.
3. Every query: `.where(mine(c.get('account'), invoices.contactId))` (with `and(...)` for an id). Return only the fields a customer may see.
4. New rows take `contactId: c.get('account').contactId` — **never** a contactId from the request body.
5. Writes from customers are rate-limited: `rateLimit({ max, windowSec })`.
6. The staff side is a normal file with `requireUser` and `visibleTo(user, invoices.ownerId)`.
7. A page with `portal: true` in `app/ui/pages.ts` appears in the portal navigation, never in the staff app.
8. `crmrails check` calls every portal route without a session and with a staff session (both must be 401), and as another customer (no rows of customer A may appear).
