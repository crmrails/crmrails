# Notifications: e-mail, Telegram, SMS, by each person's choice

    bunx crmrails add notifications --channels telegram,sms

Every app has `notify()` in app/api/_notify.ts; without `add notifications` it sends e-mail only.

    await notify(user, { kind: 'assignment', subject: t('A task for you: {title}', { title }), text, link: `/tasks/${row.id}` })
    await notify(row.clientEmail, { kind: 'booking', subject, text })
    await notify({ account: 'client', id: account.id }, { kind: 'reminder', text })

- `to`: a user (`c.get('user')`, a users row, `{ userId }`), an outside account (`{ account: '<kind>', id }`), or an e-mail address. An address that belongs to a user or an account reaches them their way; anyone else gets e-mail.
- `kind`: what it is about. `KINDS` in app/api/_notify.ts lists the ones people choose for (reminder, booking, assignment); add one there and pass it. `link`: a page of the app, made absolute with `APP_URL`.
- Already on notify(): reminders (`add reminder`, `add tasks --remind`), booking and class confirmations, a task given to someone else, form leads to their owner. Sign-in links (invites, password resets, account invites) stay e-mail through `sendMail`, on purpose.
- Only notify people of rows the caller may see: load the row with `visibleTo`/`assertVisible` (accounts: `mine()`) first.

After `add notifications`:
- One outbox for every channel: `mail_outbox` (`channel` email|telegram|sms, `kind`, `to` = address, chat id or +phone). Stored first, sent after the response with one fetch, tried 5 times 1, 2, 4, 8 minutes apart (`OUTBOX_BACKOFF_MS`), at start, on the next message and once a minute. In tests and without a provider: status `logged`, nothing leaves the machine. Admins see every row and the errors on /#/outbox ("Send again"); the text is not shown there.
- "Where to notify me": /#/account/notifications (linked from My account) and /#/<kind>/notifications in each account cabinet. A channel per kind; Telegram only once connected; SMS only from a confirmed number. When the chosen channel does not work for the person now, e-mail is used. A Telegram or SMS message that fails is not re-sent by e-mail; it shows as failed on /#/outbox.
- API: `GET|PUT /api/notify` (`{ choices: { reminder: 'telegram' } }`), `POST|DELETE /api/notify/telegram`, `POST /api/notify/phone {phone}`, `POST /api/notify/phone/confirm {code}`, `DELETE /api/notify/phone`; the same under `/api/<kind>-notify` for accounts. Each acts on the session's own person only.
- Telegram (app/api/_telegram.ts, app/api/telegram.ts): "Connect Telegram" opens `t.me/<TELEGRAM_BOT_USERNAME>?start=<code>` (one use, 15 minutes, only its SHA-256 stored); the bot's webhook `POST /api/telegram/webhook/<TELEGRAM_WEBHOOK_SECRET>` must carry the header `X-Telegram-Bot-Api-Secret-Token` with the same secret (else 404), binds the chat on `/start <code>`, unbinds on `/stop`. A blocked bot (403) disconnects the chat. Set up: a bot from @BotFather, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET` (16+ letters and digits), `APP_URL`; after deploy run `bun app/api/_telegram.ts` once (setWebhook).
- SMS (app/api/_sms.ts, app/api/sms.ts): Twilio, `SMS_PROVIDER=twilio`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` (+number or MG… service). A number gets SMS only after its code came back (6 digits, 10 minutes, 5 tries, 5 codes a day). Limits in 24 hours: `SMS_DAILY_PER_PERSON` (10, per number, codes included) and `SMS_DAILY_MAX` (200, the whole app); past them the message goes by e-mail and the outbox keeps a `limited` row. STOP: set `<APP_URL>/api/sms/inbound/<SMS_WEBHOOK_SECRET>` as the number's incoming-message webhook; it checks Twilio's signature, STOP/UNSUBSCRIBE stops SMS to that number, START allows them again; Twilio error 21610 (opted out) stops it too.
- Cost: every SMS is paid per part (160 Latin or 70 Cyrillic characters; texts are cut at 320) and differs by country; Telegram is free. Keep the daily limits low enough that a misused form cannot cost much.
- Vonage (or another provider) instead of Twilio: one more entry in `PROVIDERS` of app/api/_sms.ts with `ready()` (its keys are set) and `send(row)` (one fetch; throw on failure, `{ permanent: true }` when trying again cannot help), then `SMS_PROVIDER=<name>`. Vonage: POST `https://rest.nexmo.com/sms/json` form `api_key`, `api_secret`, `from`, `to` (without +), `text`; `messages[0].status` other than "0" is a failure. Inbound STOP for it needs its own route and signature check.
- Tests: app/test/notify*.test.ts; read the code of an SMS back from the outbox (`kind = 'verify'`), post to the webhooks with `api.request`. `telegramApi.fetch` / `smsApi.fetch` / `mailer.fetch` can be replaced; `TELEGRAM_API_URL`, `TWILIO_API_URL` point the adapters at a fake server.

`crmrails check`: no GET route shows the outbox to a manager, an account or a visitor; while manager B (or account B) calls routes, no message goes to an account of manager A's records; the Telegram webhook refuses a wrong path, a wrong or missing secret header; a connect code asked for by B with A's id in the body binds B only, once, and not after it expired; the phone-code route and notify() stop at the per-number limit, notify() at the per-app limit.

Not built: browser push (VAPID, service worker), WhatsApp, incoming replies (a Telegram message or SMS landing on a record), organizations (`--tenants` apps).
