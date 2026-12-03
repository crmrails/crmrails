# Bookings: working hours, free slots, a public booking page

1. What is booked, and what is booked for, as `--shared` entities: `add entity masters name:text:required --shared`, `add entity services name:text:required minutes:int:required --shared`.
2. `bunx crmrails add booking appointments --resource masters --service services --slot 30 --hours 10:00-20:00 --days mon-sat`. Without `--service` a visit is one slot. `--hours 20:00-02:00` runs past midnight.
3. It marks the resource and service tables `// crmrails:public-read` (visitors see their names on `/#/book`): tell the user. Set `APP_TZ` in `.env` (e.g. `Europe/Moscow`); times are stored as UTC.
4. Rules live in `app/api/_appointments.ts`: `SLOT_MINUTES`, `DEFAULT_HOURS` (the week of a master without own hours), `DAYS_AHEAD`, `freeSlots`, `saveAppointment` (overlap check and write in one transaction, 409 on taken time). Change them there, not in the routes; add a test for each new rule in `app/test/appointments.test.ts`.
5. Admins set each master's week on `/#/appointments` (`PUT /api/appointments/hours/:masterId`, several rows a day = a break). Staff book, move and cancel there; a cancelled booking frees its time.
6. The public routes return free times only (`{ date, slots: [{ startsAt, time }] }`); never add client names, phones or booking ids to them. `check` calls them with `?date=<today>&masterId=<row>` and fails if a booking row comes back.
7. A form that needs a link (`requests master:ref:masters:required`): `add form requests name phone master` lets the visitor pick from the list once `masters` is public-read.
