# Sign-in: password reset, invites, password change, two-factor sign-in

Already in every app; nothing to generate.

| What | Route | Page |
|---|---|---|
| Forgot password: e-mail with a link (30 min, once) | `POST /api/auth/forgot` → `POST /api/auth/reset { token, password }` | `/#/forgot`, `/#/reset/<token>` |
| Invite (replaces a temporary password): admin only, link for 7 days, once | `POST /api/users/invites { email, name, role }` (answer has `link` too), `GET`, `DELETE /api/users/invites/:id` → `POST /api/auth/accept-invite { token, password }` | Team page, `/#/invite/<token>` |
| Own password: needs the current one, signs out other sessions | `POST /api/account/password { current, password }` | `/#/account` (the name in the menu) |
| Two-factor sign-in (authenticator app, TOTP) with 10 recovery codes | `POST /api/account/two-factor/start` → `/on { code }` (answers the codes once); `/off { current }`; `POST /api/auth/login { email, password, code? }` answers `{ needsCode: true }` until a code is sent | `/#/account` |
| Confirm the e-mail of a self sign-up (`--tenants` apps) | `POST /api/auth/verify { token }` (24 h, once), `POST /api/auth/verify/again` | banner in the app, `/#/verify/<token>` |

- Helpers in `app/api/_signin.ts`: `issueToken(userId, 'reset' | 'verify', ms)` / `takeToken(purpose, token)` for a new kind of link, `appLink(path)`, `endSessions(userId, keepSid?)`, `passwordOk`, `secondFactorOk`. Tables: `authTokens`, `invites`, and `users.emailVerifiedAt`, `totp*`, `recoveryCodes` in `app/db/auth.ts`. `sessions` keeps `hashToken(<cookie>)`, never the cookie: a copy of the database signs nobody in.
- Links in e-mails start with `APP_URL` (set it in `.env.production`, e.g. `https://crm.example.com`); without it they point at localhost. Mail goes through `sendMail` (outbox); with no `MAIL_PROVIDER` nothing leaves the machine, so pass invite links on by hand (the Team page shows them).
- Never select whole `users` rows into an answer: `passwordHash`, `totpSecret` and `recoveryCodes` are in them.
- A route that signs someone in or changes a password is public only in `auth.ts` and starts with `rateLimit(...)`.

What `check` tries for real (and `app/test/signin.test.ts` tests): `/forgot` answers the same for an unknown e-mail; a link's token is not stored as it is; a stored session does not work as a cookie; a reset, invite or verify link works once and not after it expired; A's reset link never sets B's password, even when the body names B; a reset and a password change end the other sessions; a password change without the right current password fails; with two-factor on, `/login` without a right code signs nobody in, and a code or a recovery code works once.

Accounts of `crmrails add accounts` (residents, dealers) have their own sign-in in `app/api/<kind>-auth.ts`: `POST /forgot` mails a 30-minute `/join` link that sets a new password (`crmrails help accounts`); the probe above runs on the staff routes only. Every password hash, staff or account, goes through `hashPassword` from `app/api/_password.ts`: cheap under `NODE_ENV=test`, so check stays fast.
