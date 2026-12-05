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
bunx crmrails add role frontDesk --can patients:write:all --can appointments:write:all --can therapists:read:all --can services:read:all
bunx crmrails check
bunx crmrails try
```

How the pieces map to the request:

- **Therapists are staff accounts.** The admin invites each therapist from the Team page (role manager; `POST /api/users/invites`). Once the therapist has set a password, the admin opens **Therapists** (`/#/therapists`), opens or adds the therapist's row, picks the person in the **User** field and saves; through the API that is `PATCH /api/therapists/:id` with `{ "userId": <the user's id> }` (`GET /api/users/names` lists the ids). The booking generator printed: `therapists linked to an account (therapists.userId): that person sees and changes only their own bookings, and sets their own hours and days off`. A therapist row with no user linked has bookings, but no patients of its own (see the hand-written code below).
- **Own patients only.** `patients` is an owned table: managers see their own rows, admins all. `--assign` lets whoever adds a patient pick the therapist as the owner (`ownerId id of a user (the assignee; default whoever adds it)`).
- **Own notes only.** A note belongs to its patient's owner: `a new row belongs to its patient's owner`.
- **Front desk.** The `frontDesk` role registers and edits every patient (and picks the therapist who owns the record), books and changes every appointment, reads therapists and services, and gets 403 on notes: `added role frontDesk: patients read+write, all rows; appointments read+write, all rows; therapists read, all rows; services read, all rows; 403 on notes`. It can also delete patients; to stop that, hand-write a 403 for `DELETE` by this role in `app/api/patients.ts`.
- **Online booking.** `/#/book` (public, no sign-in) shows free times only; every booking gets a private link to cancel or move it. The visitor must give a name and a phone; the **e-mail is optional**. Without one there is no confirmation e-mail and no reminder: the reminder skips rows without an address (the private link is still shown on screen after booking).
- **Statuses.** An appointment is `booked` or `cancelled` (`APPOINTMENT_STATUS` in `app/db/appointments.ts`). A cancelled booking frees its time; there is no "completed" or "no-show" status unless you add one there.
- **Time zone.** Set `APP_TZ` in `.env` (for example `APP_TZ=Europe/Berlin`): opening hours, the dates visitors pick and the reminder times use it. Without it everything is UTC.
- **Reminder.** An e-mail a day before, once per booking, `only when status=booked`.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":11,"routes":62,"seeded":["patients","notes"],…,"roles":["frontDesk"],…},"tests":{"ran":true,"files":8,"passed":49,"failed":0}}
```

```text
✓ patients: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B gets 404; signed-out 401
✓ notes: A creates, lists (a page, a search by text), reads, updates (empty PATCH 400), deletes; the admin reads; a row the admin links to A's patients is A's; B gets 404, B cannot link to A's patients; signed-out 401
✓ role frontDesk: signs in; 403 on notes; reads therapists, services but its writes there get 403
✓ booking /#/book: the admin sets hours (a manager gets 403 on hours and days off); two visitors race for one slot: 200 and 409; free times carry no names or phones; the client's link opens the booking; staff see it and cancel it, the time is free again; signed-out 401
✓ exports: 4 lists as CSV and Excel hold A's rows; signed-out 401
all passed
```

In `try`, managers A and B stand for two therapists: B gets 404 on A's patients and notes, and cannot attach a note to A's patient. `try` does not exercise the front desk's writes to patients; the last test in the hand-written file below does (it registers a patient for a therapist, edits it, books them, and gets 403 on notes).

## What you have to tell the person

The generators print these and the agent should pass them on:

- Visitors see therapist and service **names** on the booking page (`marked // crmrails:public-read`).
- The bookings table is a **front desk** table: staff who are not linked to a therapist row (the admin, the front desk) see and change every booking. A therapist linked to a row sees only their own.
- Without `MAIL_PROVIDER` and a Resend or Postmark key, confirmation and reminder e-mails stay in the `mail_outbox` table. See [Deploy](https://crmrails.com/docs/deploy#e-mail).

## Hand-written code this needs

### A booking creates or links a patient

An online booking stores the visitor's name, phone and e-mail on the appointment (`clientName`, `clientPhone`, `clientEmail`); nothing links it to `patients`. The code below files every **new** booking (public page or staff, "anyone free" included) under a patient of the therapist it landed on: that therapist's patient with the same e-mail (case and spaces ignored), or a new patient owned by the therapist. Without an e-mail it adds a new patient each time, because a family phone must not merge two people's records. Another therapist's patient with the same e-mail is **not** reused, so one therapist's notes never reach another. Moving a booking keeps its patient.

1. In `app/db/appointments.ts`, import patients and add the column next to `note`:

```ts
import { patients } from './patients'
// …inside sqliteTable('appointments', { … }):
    // The patient this booking is filed under (hand-written: patientFor in app/api/_appointments.ts).
    patientId: integer('patient_id').references(() => patients.id),
```

2. Run `bunx crmrails db`. It wrote a migration with this line:

```text
ALTER TABLE `appointments` ADD `patient_id` integer REFERENCES patients(id);
```

3. In `app/api/_appointments.ts`, add `sql` to the `drizzle-orm` import and `patients` to the `../db/schema` import, add `patientFor()` above `type Values`, and two lines in `saveAppointment()`:

```ts
/**
 * The patient a new booking of therapist `therapistId` is filed under: that therapist's own patient with the client's e-mail
 * (case and spaces ignored), or a new patient owned by the therapist. Without an e-mail it always adds a new patient: a shared
 * family phone must not merge two people's records. null when the therapist row links to no account (a patient needs an owner).
 */
export function patientFor(therapistId: number, client: { clientName: string; clientPhone: string; clientEmail?: string | null }): number | null {
  const owner = db.select({ userId: therapists.userId }).from(therapists).where(eq(therapists.id, therapistId)).get()?.userId
  if (!owner) return null
  const email = client.clientEmail?.trim().toLowerCase() || null
  if (email) {
    const found = db
      .select({ id: patients.id })
      .from(patients)
      .where(and(eq(patients.ownerId, owner), sql`lower(trim(${patients.email})) = ${email}`))
      .orderBy(asc(patients.id))
      .get()
    if (found) return found.id
  }
  return db.insert(patients).values({ name: client.clientName, email, phone: client.clientPhone, ownerId: owner }).returning({ id: patients.id }).get().id
}
```

```ts
      // in saveAppointment(), after the generated line `const row = { ...values, therapistId: chosen, endsAt }`:
      // A new booking (public page or staff) is filed under a patient of the therapist it landed on, "anyone free" included.
      if (id === undefined && row.patientId == null) row.patientId = patientFor(chosen, row)
```

4. The test, `app/test/appointment-patients.test.ts` (a file of its own; `bun test` runs every file on one database, so the "anyone free" test gives its two therapists early hours no other test uses):

```ts
// Every new booking is filed under a patient of the therapist it lands on (hand-written: patientFor in app/api/_appointments.ts).
import { expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { db } from '../db/client'
import { appointments, patients, services, therapists } from '../db/schema'
import { SLOT_MINUTES } from '../api/_appointments'
import { addDays, localDate } from '../api/_zone'
import { anon, as, seed } from './harness'

const week = (opens: string, closes: string) => [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, opens, closes }))
const everyDay = week('10:00', '20:00')
let day = 2

/** Two therapists linked to the accounts of managers A and B, a service of one slot, and a fresh day of free times. */
async function setup() {
  const admin = as('admin')
  const a = as('manager')
  const b = as('manager')
  const ta = seed(therapists, { userId: a.user.id }).id
  const tb = seed(therapists, { userId: b.user.id }).id
  const serviceId = seed(services, { minutes: SLOT_MINUTES }).id
  for (const t of [ta, tb]) expect((await admin.request('PUT', `/appointments/hours/${t}`, { hours: everyDay })).status).toBe(200)
  const date = addDays(localDate(new Date()), day++)
  const slots: { startsAt: string }[] = (await anon().request('GET', `/book/slots?date=${date}&therapistId=${ta}&serviceId=${serviceId}`)).body.slots
  return { admin, a, b, ta, tb, serviceId, slots }
}

const book = (body: object) => anon().request('POST', '/book', { phone: '+1 555 0100', ...body })
const byClient = (name: string) => db.select().from(appointments).where(eq(appointments.clientName, name)).get()!
const patientsOf = (ownerId: number, email: string) => db.select().from(patients).where(and(eq(patients.ownerId, ownerId), eq(patients.email, email))).all()

test('a visitor booking creates a patient owned by the therapist; the same e-mail again links to that patient', async () => {
  const s = await setup()
  expect((await book({ therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[0].startsAt, name: 'Ann Lee', email: 'Ann@Example.com' })).status).toBe(200)
  expect((await book({ therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[1].startsAt, name: 'Ann L.', email: 'ANN@example.com' })).status).toBe(200)
  const first = byClient('Ann Lee')
  const second = byClient('Ann L.')
  expect(first.patientId).not.toBeNull()
  expect(second.patientId).toBe(first.patientId)
  expect(patientsOf(s.a.user.id, 'ann@example.com').length).toBe(1)
  expect((await s.a.request('GET', `/patients/${first.patientId}`)).status).toBe(200)
  expect((await s.b.request('GET', `/patients/${first.patientId}`)).status).toBe(404)
})

test("an existing patient with the same e-mail is linked, not duplicated; another therapist's patient is not", async () => {
  const s = await setup()
  const known = await s.a.request('POST', '/patients', { name: 'Bo Kim', email: 'bo@example.com' })
  expect(known.status).toBe(200)
  expect((await book({ therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[0].startsAt, name: 'Bo', email: 'BO@example.com' })).status).toBe(200)
  expect(byClient('Bo').patientId).toBe(known.body.id)
  expect(patientsOf(s.a.user.id, 'bo@example.com').length).toBe(1)
  // B's booking of the same person gets B's own record: A's notes stay out of B's sight.
  expect((await book({ therapistId: s.tb, serviceId: s.serviceId, startsAt: s.slots[0].startsAt, name: 'Bo at B', email: 'bo@example.com' })).status).toBe(200)
  const atB = byClient('Bo at B')
  expect(atB.patientId).not.toBe(known.body.id)
  expect(db.select().from(patients).where(eq(patients.id, atB.patientId!)).get()!.ownerId).toBe(s.b.user.id)
})

test('"anyone free" files the booking under the therapist it lands on', async () => {
  const s = await setup()
  // Early hours nobody else in the test database works (bun test runs every file on one database): the line is A's and B's only.
  for (const t of [s.ta, s.tb]) expect((await s.admin.request('PUT', `/appointments/hours/${t}`, { hours: week('05:00', '07:00') })).status).toBe(200)
  const date = addDays(localDate(new Date()), day++)
  const at = (await anon().request('GET', `/book/slots?date=${date}&therapistId=${s.ta}&serviceId=${s.serviceId}`)).body.slots[0].startsAt
  expect((await anon().request('GET', `/book/slots?date=${date}&serviceId=${s.serviceId}`)).body.slots.map((x: { startsAt: string }) => x.startsAt)).toContain(at)
  expect((await book({ serviceId: s.serviceId, startsAt: at, name: 'Any Cy', email: 'cy@example.com' })).status).toBe(200)
  expect((await book({ serviceId: s.serviceId, startsAt: at, name: 'Any Di', email: 'cy@example.com' })).status).toBe(200)
  const [first, second] = [byClient('Any Cy'), byClient('Any Di')]
  expect([first.therapistId, second.therapistId].sort()).toEqual([s.ta, s.tb].sort())
  const ownerOf = (r: typeof first) => db.select().from(patients).where(eq(patients.id, r.patientId!)).get()!.ownerId
  const userOf = (r: typeof first) => (r.therapistId === s.ta ? s.a : s.b).user.id
  expect(ownerOf(first)).toBe(userOf(first))
  expect(ownerOf(second)).toBe(userOf(second))
})

test('without an e-mail each booking adds a patient; a therapist with no account gets none', async () => {
  const s = await setup()
  expect((await book({ therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[3].startsAt, name: 'No Mail 1' })).status).toBe(200)
  expect((await book({ therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[4].startsAt, name: 'No Mail 2' })).status).toBe(200)
  expect(byClient('No Mail 1').patientId).not.toBe(byClient('No Mail 2').patientId)
  const unlinked = seed(therapists).id
  expect((await s.admin.request('PUT', `/appointments/hours/${unlinked}`, { hours: everyDay })).status).toBe(200)
  expect((await book({ therapistId: unlinked, serviceId: s.serviceId, startsAt: s.slots[0].startsAt, name: 'Nobody Owns' })).status).toBe(200)
  expect(byClient('Nobody Owns').patientId).toBeNull()
})

test('the front desk registers and edits patients for a therapist, books them, and never reaches notes', async () => {
  const s = await setup()
  const desk = as('frontDesk')
  const p = await desk.request('POST', '/patients', { name: 'Di Ross', email: 'di@example.com', ownerId: s.a.user.id })
  expect(p.status).toBe(200)
  expect((await desk.request('PATCH', `/patients/${p.body.id}`, { phone: '+1 555 0199' })).status).toBe(200)
  const booked = await desk.request('POST', '/appointments', { therapistId: s.ta, serviceId: s.serviceId, startsAt: s.slots[5].startsAt, clientName: 'Di Ross', clientPhone: '+1 555 0199', clientEmail: 'di@example.com' })
  expect(booked.status).toBe(200)
  expect(booked.body.patientId).toBe(p.body.id)
  expect((await s.a.request('GET', `/patients/${p.body.id}`)).status).toBe(200)
  const note = await s.a.request('POST', '/notes', { text: 'Session 1', patientId: p.body.id })
  expect(note.status).toBe(200)
  expect((await desk.request('GET', '/notes')).status).toBe(403)
  expect((await desk.request('GET', `/notes/${note.body.id}`)).status).toBe(403)
})
```

5. `bunx crmrails check`, then `bunx crmrails try`. With the code above `check` answered:

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":11,"routes":62,"seeded":["patients","notes"],…,"roles":["frontDesk"],…},"tests":{"ran":true,"files":9,"passed":54,"failed":0}}
```

and `try` printed the same lines as above, ending in `all passed`.

### Other hand-written parts

- **A therapist's view of a patient's past bookings** follows from `patientId`: list the appointments with that `patientId` on the patient's page. Without it, bookings and patients are separate lists.
- **Intake forms, consent forms and clinical templates** are fields you add with `add entity` or by hand; nothing medical is built in.

## Before real patient data

crmrails gives you access rules that `check` probes; the rest of running a system with health records is yours. Go through this list with the practice owner before the first real patient is entered.

- **Encrypted backups: not built.** `ship init` makes a daily backup on the server itself (14 kept), unencrypted, on the same disk as the app. From 0.6.0 `BACKUP_S3_*` in `.env.production` also copies each backup to S3-compatible storage ([Deploy](https://crmrails.com/docs/deploy#s3)), still unencrypted by crmrails: use a bucket with encryption at rest, or copy one off the server and encrypt it yourself before it goes anywhere:

```bash
bunx crmrails ship backup --pull        # copies the newest db-<day>.db and uploads-<day>.tgz into .crmrails/backups/ on this computer
gpg --symmetric --cipher-algo AES256 .crmrails/backups/db-2026-12-04.db      # asks for a passphrase, writes db-2026-12-04.db.gpg
gpg --symmetric --cipher-algo AES256 .crmrails/backups/uploads-2026-12-04.tgz
# copy the two .gpg files to storage you control (an external drive, or S3-compatible storage with rclone), then
rm .crmrails/backups/db-2026-12-04.db .crmrails/backups/uploads-2026-12-04.tgz   # the unencrypted copies hold patient data
```

  Keep the passphrase somewhere other than the backups, and restore one copy once to see that it opens.
- **Firewall and OS updates are yours**: [Deploy: firewall and updates](https://crmrails.com/docs/deploy#firewall-and-updates).
- **Who can read session notes.** A therapist reads the notes of their own patients; the front desk gets 403. **Every admin reads every note**: admins see all rows of every table, and `try` checks that they do. There is no setting that hides notes from admins, so keep admin accounts to the people allowed to read clinical records (the practice owner), and give everyone else the manager (therapist) or `frontDesk` role. Anyone with root on the server or a backup file can read everything.
- **Data export.** Every list exports CSV and Excel for whoever may see the rows (`GET /api/patients/export?format=csv` or `format=xlsx`, the same filters as the list; buttons on the list pages). Filter by the patient to answer a request for a copy of their data; their appointments are in the appointments list.
- **Erasure: by hand.** There is no "erase this person" command. Deleting a patient that still has notes or bookings answers `409 {"error":"this record still has linked records; remove or move them first"}`: delete the patient's notes, then delete their appointments (or clear `patientId` and the `clientName`, `clientPhone`, `clientEmail` fields), then the patient. Their name also stays in the activity log (`activities`) and their e-mail address and message text in `mail_outbox`; delete those rows by hand too. Backups taken earlier still hold the data until they age out (14 days by default on the server, however long you keep pulled copies).
- **Hosting jurisdiction.** Pick the server's country and the e-mail provider with your data-protection rules in mind: the database and backups live where the VPS is, and every reminder (patient's e-mail address, name and time) passes through Resend or Postmark. crmrails has no agreement with any host or provider; sign theirs yourself if your law requires one.

## Not generated

A cancellation cut-off (only a booking that has already started is refused), an e-mail to the therapist about a new booking, buffers between sessions, prepayment on the booking page, SMS reminders to patients who have no account (`add notifications` reaches staff and patient accounts by Telegram or SMS when they chose it), video calls, insurance billing. Payment for sessions: `add payments` works on tables made by `add entity` (it refuses the bookings table), so an `invoices` entity linked to the patient can be paid by a pay link or marked paid at the desk ([payments recipe](https://crmrails.com/docs/recipes/payments)), or `add invoices --customer patients` makes invoices with lines and tax per patient, paid in parts ([invoices recipe](https://crmrails.com/docs/recipes/invoices)); a package of 10 sessions is `add payments … --kind package --uses <table>`, as in the [yoga studio](https://crmrails.com/use-cases/yoga-studio-classes). For a ready product instead, look at clinic and physio practice-management software such as **Cliniko** or **Jane**, which come with online booking, reminders, clinical notes and the compliance terms of a vendor that stores health records; generic scheduling tools (Acuity Scheduling, Calendly) cover booking only.

## Recipes used

{{recipesFor_clinic_booking}}

Related: [Salon booking](https://crmrails.com/use-cases/salon-booking) · [Internal tool with roles](https://crmrails.com/use-cases/internal-tool-with-roles) · [When to use crmrails](https://crmrails.com/docs/when-to-use)
