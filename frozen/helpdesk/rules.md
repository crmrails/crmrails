## Pack: helpdesk

| What | Where |
|---|---|
| Tables `tickets` (ownerId = assignee), `ticketMessages`, `ticketAttachments`; `TICKET_STATUSES`, `TICKET_PRIORITIES`, `SLA_MINUTES` | `app/db/helpdesk.ts` |
| Rules: `createTicket`, `addMessage`, `slaState`, `nextStatus`, `dueAt`, `readMessage`, `clock` | `app/api/_helpdesk.ts` |
| Staff endpoints (`/api/tickets`: list with `?status=&priority=&contactId=&sla=breached|due_soon&mine=1`, `/:id`, `PATCH /:id`, `/:id/messages`, `/:id/files/:fileId`) | `app/api/tickets.ts` |
| Customer endpoints (`/api/portal-tickets`) | `app/api/portal-tickets.ts` (`// crmrails:portal`) |
| E-mail in (`POST /api/helpdesk-inbound/<postmark|generic>?key=…`) | `app/api/helpdesk-inbound.ts` (`// crmrails:public`), `inboundProviders` |
| Pages | `Tickets.tsx` (`/#/tickets`), `TicketCard.tsx` (`/#/tickets/<id>`), `ContactTickets.tsx` (tab on the contact page), `PortalTickets.tsx`, `PortalTicket.tsx` (`/#/portal/tickets`) |
| Tests | `app/test/helpdesk.test.ts` |
| Settings (`.env`) | `HELPDESK_ASSIGN` = `contact-owner` (default) \| `round-robin` \| `first-admin`; `HELPDESK_REPLY_TO`; `HELPDESK_INBOUND_SECRET`; `APP_URL` (links in e-mails) |

Rules for helpdesk code:

- The assignee is ownerId: managers see tickets assigned to them, admins see all; reassign with PATCH ownerId.
- Internal notes never reach the portal: select messages with internal=false in every portal query.
- Emails go through sendMail (outbox); in tests and without MAIL_PROVIDER nothing is sent.
- Files are served only through an endpoint that checked access; never serve UPLOADS_DIR statically.
- SLA is calendar minutes in SLA_MINUTES; business hours are a change to dueAt() only.
- With helpdesk installed, customer issues go to tickets; the portal's requests stay for non-support asks. Moving requests into tickets is a data change: ask first.
- Tickets are never deleted (no DELETE endpoint); they are closed. A closed ticket takes no new messages.
- New tickets and replies go through `createTicket` / `addMessage`, so status, due times, activity and e-mails stay right.

### Recipe: e-mail in from another provider (e.g. Mailgun)

1. In `app/api/helpdesk-inbound.ts` add an entry to `inboundProviders`: `mailgun: (p) => ({ fromEmail, fromName, subject, text, messageId, inReplyTo })`, reading the provider's JSON. Return `null` when there is no sender.
2. Point the provider's inbound webhook to `https://<your app>/api/helpdesk-inbound/mailgun?key=<HELPDESK_INBOUND_SECRET>`. If it sends form data instead of JSON, parse `await c.req.parseBody()` for that provider.
3. A test in `app/test/helpdesk.test.ts` posts a sample payload and checks the ticket.

### Recipe: close solved tickets after N days

1. In `app/api/_helpdesk.ts` add `autoClose(days)`: `db.update(tickets).set({ status: 'closed' }).where(and(eq(tickets.status, 'solved'), lt(tickets.solvedAt, dueAt(clock.now(), -days * 1440))))`.
2. Call it at the start of `GET /tickets` (no scheduler needed), like the shop does with unpaid orders.
3. Test it by moving `clock.now`.
