# Group classes: a timetable with places, weekly series, a waitlist, a public schedule

    bunx crmrails add classes classes --capacity 12 --teacher ref:users --repeat weekly --waitlist --public

    bunx crmrails add entity teachers name:text:required user:ref:users --shared
    bunx crmrails add entity dancers name:text:required
    bunx crmrails add accounts parent --record dancers --reads teachers
    bunx crmrails add classes lessons --capacity spots --teacher teachers --accounts parent

1. A row of `<plural>` is one class on one day and time: `title`, `startsAt`/`endsAt` (UTC), places, teacher, `status` scheduled|cancelled. `--capacity 12` is the default of new classes; `--capacity spots` names the column, and each class gives it. Set `APP_TZ` in `.env` (dates people pick are local to it).
2. Places are rows of `<singular>Enrollments`. `enroll` in `app/api/_<plural>.ts` counts and writes in one IMMEDIATE transaction: 409 when full (with `--waitlist` the place goes on the waitlist instead); one place per person and class (the pairs class + e-mail and class + account record are unique; 409 on a second one; a cancelled place comes back when they join again). Nobody joins or cancels once the class has started; a cancelled class takes nobody. `cancelSpot` moves the first on the waitlist up and e-mails them; more places on a class do the same; fewer places than people enrolled answer 409.
3. `--teacher ref:users`: a staff user who teaches a class or series sees and changes only their own (`teachesOnly`). `--teacher <table>`: a `--shared` table; its row with a `user:ref:users` field is that person (without one, everyone sees everything). Admins and everyone who teaches nothing (the front desk) see all. A teacher who adds a class for someone else gets 403.
4. `--repeat weekly`: `POST /api/<plural>/series { title, weekday 1-7, time, minutes, from, until }` makes its classes `WEEKS_AHEAD` weeks ahead; the job `<singular>SeriesAhead` adds the next ones every day. A class changed on its own (`PATCH /api/<plural>/:id`) keeps its changes when the series changes; `PATCH /series/:id` moves the others (not the weekday or first date: end it and start another); `DELETE /series/:id` ends it today: later classes go, or are cancelled when someone has a place. A class of a series is cancelled (`{ status: 'cancelled' }`), never deleted.
5. Attendance for a whole class: `PUT /api/<plural>/:id/attendance { marks: [{ id, attendance: 'present' | 'absent' | null }] }` for its enrolled people, from `ATTENDANCE_OPENS_MS` (an hour) before the start. `/#/<plural>/<id>` shows the roster, the waitlist and the attendance grid.
6. `--public`: `/#/<path>` (default `schedule`) lists the next `DAYS_SHOWN` days with places left; `POST /api/<path>` (name, e-mail, phone; 5 per 10 min per IP, honeypot `website`) answers a private link `/#/<path>/spot/<token>` (only its hash is stored, also sent by e-mail) to see and cancel the place. It marks `<plural>` (and a teacher table) `// crmrails:public-read`: tell the user.
7. `--accounts <kind>` (make the accounts first): a page `/#/<kind>/<plural>` in their cabinet; `app/api/<kind>-<plural>.ts` takes and cancels places for the account's own record only (`mine()`), never one from the body.
8. Reminders: `bunx crmrails add reminder <singular>Enrollments.startsAt --before 1d --to email --when status=enrolled` (a place's `startsAt` moves with its class).
9. The three tables are `// crmrails:team-edit`: the front desk changes every class. Rules in `app/api/_<plural>.ts`; tests in `app/test/<plural>.test.ts`; add a test for each rule you add.

`check`: teacher B calls every route of `app/api/<plural>.ts` with teacher A's class, place and series: no answer may show them, no call may change them, no POST may add a class for teacher A. Public and account routes never return the name, e-mail or phone of someone with a place. Account B never sees or cancels account A's place. `try` races two people for the last place, cancels by the link, marks attendance as the teacher, and keeps a teacher to their classes and accounts to their places.

Not generated: payments, class passes or memberships; rooms; an e-mail to the people of a cancelled class; moving a place to another class (cancel it and take a new one); staff choosing an account's record for a place; apps with organizations.
