# Reminders and scheduled jobs

    bunx crmrails add reminder matters.deadline --before 2d --to owner --when stage=open
    bunx crmrails add reminder visits.startsAt --before 2h --to client
    bunx crmrails add job monthlyRent --every 1mo --day 1 --at 09:00

- They run inside the app process: `server.ts` calls `startScheduler()` (`app/jobs/index.ts`), which checks at start and then every minute. With `bunx crmrails ship` that is the app's own systemd service, so nothing else is installed; it restarts with the app. Off in one process with `SCHEDULER=off`; off in tests (`NODE_ENV=test`), where tests call `runDue(now)`, `sendReminders(list, now)` or `runJobs(list, now)` with a clock of their own.
- Times are local to `APP_TZ` in `.env` (UTC when unset); moments are stored as UTC.
- `add reminder <table>.<date or datetime field> --before 30m|2h|1d|1w --to …`: an e-mail through `sendMail` (stored in `mail_outbox`, delivered by `MAIL_PROVIDER`). `--to owner` (the row's owner; on a `--shared` table whoever added it), an email field of the row, or a link field whose table has an email field. `--when stage=open`, `stage=open,review`, `stage!=closed`, `paid=false` (repeatable). A datetime goes out `--before` ahead of it; a date (a whole day) `--before` ahead of `--at` (default 09:00) on that day. If the app was off then, it goes out when it is back, until the moment (the day) has passed. Rows without an address are skipped until they get one.
- Once per row and date: `reminders_sent` (reminder, row, date) is written in the same transaction as the outbox row, under a unique index. A second tick, a restart or a second process sends nothing more; a date that moves gets its own reminder. The text, the rows and the rules are in `app/jobs/<name>.ts`; renaming its `name` sends the pending ones again.
- `add job <name> --every 15m|2h|1d|1w|1mo [--at 09:00] [--day n]`: put the work in `run({ now, slot })` of `app/jobs/<name>.ts`. Minutes and hours count from local midnight; 1d, 1w, 1mo run at `--at` (1w on `--day` 1 = Monday … 7, 1mo on day 1 … 28). `job_runs` (job, slot) is claimed before `run()`, so each moment runs once, also across restarts. Moments before the job was added (`startsAt`) never run. If the app was off, only the latest missed moment runs. A `run()` that throws keeps its error in `job_runs.error` and is not retried for that moment.
- So make the work safe for one moment at a time: monthly rent adds one charge per tenant and month (look for it before adding), named by `localDate(slot).slice(0, 7)` from `app/api/_zone.ts`.
- Each reminder and job has a test in `app/test/` (not earlier, once, again for a moved date; on schedule with a clock of its own). Add a test of what `run()` does.
- `check` fails when a file in `app/jobs` is not listed in `app/jobs/index.ts`, or `server.ts` does not call `startScheduler()`: either way it would never run.
- Not here: SMS, Telegram, retries of a failed job run, more than one moment per missed period.
