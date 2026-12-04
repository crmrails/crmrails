---
title: Clinic booking app built by an AI agent — crmrails
description: Online booking for a therapy clinic: therapists see only their own patients and bookings, patients book online, e-mail reminders. Commands and real output.
h1: Clinic booking: therapists see only their own patients
og: use-cases
order: 1
llms: therapists as staff accounts, own patients and bookings only, online booking, reminders; what is hand-written
---

This page shows how to build a booking and patient app for a small therapy or medical practice with crmrails {{version}}: each therapist signs in and sees only their own patients, notes and bookings; patients book online without an account and get a reminder e-mail. It is for practice owners working with an AI coding agent, and for the agent. Every command below was run on {{released}}; outputs are real and trimmed.

> **Health data:** crmrails probes access rules, but it has no compliance features: no HIPAA or GDPR tooling, no field-level encryption, no audit export, no signed agreements with any host. If you store medical records, get advice on what your jurisdiction requires before going live.

## The request

"Online booking for our clinic. Each therapist has their own schedule and sees only their own patients and session notes. Patients book online and get a reminder the day before. The front desk sees all bookings and patients, but not the notes."

## Commands

```bash
npx crmrails create clinic && cd clinic
bunx crmrails add entity therapists name:text:required user:ref:users --shared
bunx crmrails add entity services name:text:required minutes:int:required --shared
bunx crmrails add booking appointments --resource therapists --service services --slot 30 --hours 09:00-18:00 --days mon-fri
bunx crmrails add reminder appointments.startsAt --before 1d --to clientEmail --when status=booked
bunx crmrails add entity patients name:text:required email:email phone:text birthDate:date --assign
bunx crmrails add entity notes text:text:required patient:ref:patients:required
bunx crmrails add role frontDesk --can patients:read:all --can appointments:write:all --can therapists:read:all --can services:read:all
bunx crmrails check
bunx crmrails try
```

How the pieces map to the request:

- **Therapists are staff accounts.** The admin invites each therapist from the Team page (role manager) and links their `therapists` row to the account (`user:ref:users`). The booking generator printed: `therapists linked to an account (therapists.userId): that person sees and changes only their own bookings, and sets their own hours and days off`.
- **Own patients only.** `patients` is an owned table: managers see their own rows, admins all. `--assign` lets whoever adds a patient pick the therapist as the owner (`ownerId id of a user (the assignee; default whoever adds it)`).
- **Own notes only.** A note belongs to its patient's owner: `a new row belongs to its patient's owner`.
- **Front desk.** The `frontDesk` role reads every patient, therapist and service, books and changes every appointment, and gets 403 on notes: `added role frontDesk: patients read, all rows; appointments read+write, all rows; therapists read, all rows; services read, all rows; 403 on notes`.
- **Online booking.** `/#/book` (public, no sign-in) shows free times only; every booking gets a private link to cancel or move it.
- **Reminder.** An e-mail a day before, once per booking, `only when status=booked`.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":11,"routes":62,"seeded":["patients","notes"],…,"roles":["frontDesk"],…},"tests":{"ran":true,"files":8,"passed":49,"failed":0}}
```

```text
✓ patients: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ notes: A creates, lists (a page, a search by text), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's patients is A's; B gets 404, B cannot link to A's patients; signed-out 401
✓ role frontDesk: signs in; 403 on notes; reads patients, therapists, services but its writes there get 403
✓ booking /#/book: the admin sets hours (a manager gets 403 on hours and days off); two visitors race for one slot: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401
✓ exports: 4 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

In `try`, managers A and B stand for two therapists: B gets 404 on A's patients and notes, and cannot attach a note to A's patient.

## What you have to tell the person

The generators print these and the agent should pass them on:

- Visitors see therapist and service **names** on the booking page (`marked // crmrails:public-read`).
- The bookings table is a **front desk** table: staff who are not linked to a therapist row (the admin, the front desk) see and change every booking. A therapist linked to a row sees only their own.
- Without `MAIL_PROVIDER` and a Resend or Postmark key, confirmation and reminder e-mails stay in the `mail_outbox` table. See [Deploy](https://crmrails.com/docs/deploy#e-mail).

## Hand-written code this needs

- **An online booking does not create a patient record.** The public booking stores the visitor's name, phone and e-mail on the appointment (`clientName`, `clientPhone`, `clientEmail`); it is not linked to `patients`. To file each booking under a patient, write it in `saveAppointment()` in `app/api/_appointments.ts`: look up the patient by e-mail among the booked therapist's patients (owner = the therapist row's `userId`), create one if none, and store the link (add `patient:ref:patients` to `appointments` by hand, then `bunx crmrails db`). Add a test in `app/test/appointments.test.ts` that a booking with a known e-mail does not create a second patient; then `check` and `try`.
- **A therapist's view of a patient's past bookings** follows from that link; without it, bookings and patients are separate lists.
- **Intake forms, consent forms and clinical templates** are fields you add with `add entity` or by hand; nothing medical is built in.

## Not generated

A cancellation cut-off (only a booking that has already started is refused), an e-mail to the therapist about a new booking, buffers between sessions, prepayment, SMS reminders, video calls, insurance billing. For a ready product instead, look at practice-management or scheduling SaaS (Acuity Scheduling, Calendly) and the compliance terms they offer.

## Recipes used

{{recipesFor_clinic_booking}}

Related: [Salon booking](https://crmrails.com/use-cases/salon-booking) · [Internal tool with roles](https://crmrails.com/use-cases/internal-tool-with-roles) · [When to use crmrails](https://crmrails.com/docs/when-to-use)
