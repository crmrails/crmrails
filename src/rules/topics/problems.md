# Problems: errors in production, for the owner and for you

Every app keeps an error log, the table `errors` (`app/db/errors.ts`, written by `app/api/_errors.ts`). One row per
problem: the same error again only raises its count and its last time.

What goes in:
- a route that throws (an unhandled error, answered 500): method, route pattern (`POST /api/deals/:id`), status, error
  class, message, the stack's lines in app files, the person's role and user id; `HTTPException` (400, 403, 404, 409) is
  not a problem;
- a job or reminder that fails (`app/jobs/_scheduler.ts`), a message (e-mail, Telegram, SMS) that failed its last try,
  a payment webhook that is not verified again and again (`app/api/pay.ts`; a single one is a warning), a migration that fails at start (`server.ts`), a crash or a
  failed background promise;
- warnings: a request slower than `SLOW_REQUEST_MS` (1500) and a query slower than `SLOW_QUERY_MS` (500; its SQL with
  every inline value as `?`).

Never stored: request bodies, headers, cookies. Messages are cleaned of e-mails, phone numbers, tokens and the values of
secret settings, but a name your own code puts in a message stays: throw `new Error('deal ' + id + ' has no client')`, not
the client's name. Rows not seen for `ERRORS_KEEP_DAYS` (30) are removed. Writing never slows a request.
The console is the platform's log (`fly logs`, journalctl): print an error with `logError('[place] what failed:', e)`
(`app/api/_clean.ts`, the same cleaning), never `console.error(e)`.

For the owner:
- the Problems page (`/#/problems`, admins only: `ADMIN_ONLY` in `app/rights.ts`; `check` fails if any other role, an
  outside account or a visitor can read or change a row): each problem in plain words (`app/problems.ts`): what happened, since
  when, how many times, to whom, what to do; a fold with the details for you; "Mark as fixed" (it opens again if it
  happens again);
- one message (`notify()`, kind `problems`) when a new problem appears, then at most one a day for the new ones, never in
  quiet hours (`PROBLEMS_QUIET=22:00-08:00` in `APP_TZ`; `off`). It goes to `PROBLEMS_TO` (e-mails, comma separated) or the
  first admin; in an app with organizations only to `PROBLEMS_TO`, and each organization's admin sees its own people's
  problems. Slow pages are not messaged.

For you:

    bunx crmrails logs                      # this folder's database (stop bun run dev first on a PGlite app)
    bunx crmrails logs --json --since 1h    # one JSON object: problems with place, message, stack, roles, count
    bunx crmrails logs --target prod        # the deployed app, through ship (ssh, the local: folder, or fly ssh console)
    bunx crmrails logs --all                # with the ones marked fixed

Then reproduce it: the route and role from `logs` in a test (`await as('manager')`, the same input) or `crmrails try`;
fix it; `check`; `ship`. Ask the owner to mark it fixed, or leave it: a fixed one that comes back opens again.

`crmrails ship status` shows `problems`: how many were seen since the live release went out and how many are new with it.
A deploy whose new release records a new problem while it is checked (a job that fails at start) ends with `newProblems`
and a warning; it stays live, because rollback is decided by the health check. Look, and `ship rollback` if it matters.
When the owner already had a message about problems that day, the new one waits for the next daily message, and the
deploy says so in `ownerNotice`: tell the owner in plain words.

An app made before 0.10 gets the log from `bunx crmrails upgrade` (every `add` runs it first); a file changed by hand
(`app/db/client.ts`, `server.ts`, `app/api/index.ts`) is named with the lines to add.
