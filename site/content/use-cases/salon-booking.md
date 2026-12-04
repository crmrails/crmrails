---
title: Salon booking app with stylist schedules — crmrails
description: Online booking for a hair or beauty salon: stylists with their own hours, services, anyone free, cancel and move links, reminders. Real output.
h1: Salon booking with stylists' own schedules
og: use-cases
order: 2
llms: stylists with own hours, services, public booking page, cancel/move link, reminder
---

This page builds online booking for a hair, beauty or barber salon with crmrails {{version}}: stylists with their own working hours, which services each one does, a public booking page with "anyone free", a private link for clients to cancel or move, and a reminder e-mail. It is for salon owners working with an AI coding agent, and for the agent. The commands were run on {{released}}; the outputs are real and trimmed.

## The request

"Online booking for my salon: stylists with their own schedules, clients book and cancel themselves."

## Commands

```bash
npx crmrails create salon && cd salon
bunx crmrails add entity stylists name:text:required user:ref:users --shared
bunx crmrails add entity services name:text:required minutes:int:required --shared
bunx crmrails add booking appointments --resource stylists --service services --slot 30 --hours 10:00-20:00 --days mon-sat
bunx crmrails add reminder appointments.startsAt --before 1d --to clientEmail --when status=booked
bunx crmrails check
bunx crmrails try
```

The booking generator printed (trimmed):

```text
added booking appointments: stylists × services, a start every 30 min, default week mon,tue,wed,thu,fri,sat 10:00-20:00
  public GET /api/book/options · GET /api/book/slots?date=&stylistId=&serviceId= (free times only; no stylistId = anyone free) · POST /api/book (5 per 10 min per IP, honeypot "website") · GET /api/book/visit/:token · POST /api/book/visit/:token/cancel|move
  pages  /#/appointments (schedule, hours and days off), /#/book (public, no sign-in), /#/book/visit/<token> (the client's own booking)
front desk: everyone signed in reads and changes every booking — marked // crmrails:team-edit: appointments in app/db/appointments.ts; tell the user
stylists linked to an account (stylists.userId): that person sees and changes only their own bookings, and sets their own hours and days off
visitors now see the stylists.name and services.name: marked // crmrails:public-read in app/db/stylists.ts, app/db/services.ts; tell the user
```

## What you get

Working hours and days off per stylist, which services each stylist does, free slots computed from hours minus bookings, a public page `/#/book` ("anyone free" included), a staff schedule, and an e-mail to the client a day before. Clients need no account: every booking gets a private link (e-mailed when they give an address) to cancel or move it. A stylist linked to a staff account sees and changes only their own bookings and sets their own hours. Set `APP_TZ` in `.env` (times are stored as UTC).

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":9,"routes":50,…},"tests":{"ran":true,"files":5,"passed":29,"failed":0}}
```

```text
✓ stylists: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B reads, B edits get 403; signed-out 401
✓ services: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B reads, B edits get 403; signed-out 401
✓ booking /#/book: the admin sets hours (a manager gets 403 on hours and days off); two visitors race for one slot: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401
✓ exports: 2 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

The probe called all 50 routes without a session, as another manager and as a visitor; the public routes return free times only.

## Not generated

Write by hand in `app/api/_appointments.ts`, or pick Acuity Scheduling or Calendly: a cancellation cut-off (only a booking that has already started is refused), an e-mail to the stylist about a new booking (only the client gets one), buffers between visits, prepayment or prices on the public page (`add payments` takes money for rows of tables made by `add entity`, and refuses the bookings table), SMS reminders to clients who have no account (`add notifications` sends Telegram or SMS to staff and to client accounts that chose them and confirmed their number). "Anyone free" takes the first free stylist in id order, not the least busy. Moving off Acuity Scheduling: `bunx crmrails import --init acuity` (untested against a live account; there is no Calendly config).

Variants from the same generator: seats per slot (`--capacity 20`, a tour), whole-day rentals (`--multi-day`), a single resource without services. See the [booking recipe](https://crmrails.com/docs/recipes/booking).

## Recipes used

{{recipesFor_salon_booking}}

Related: [Clinic booking](https://crmrails.com/use-cases/clinic-booking) · [Deploy](https://crmrails.com/docs/deploy)
