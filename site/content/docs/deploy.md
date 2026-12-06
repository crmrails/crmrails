---
title: Deploy a crmrails app: Fly.io or a server, HTTPS, backups
description: Put a crmrails app online with ship: on Fly.io with no server, or your own Debian/Ubuntu server; cost, HTTPS, e-mail, S3 backups, rollback.
h1: Deploy
order: 11
llms: ship to Fly.io or your own server: requirements, cost, DNS/HTTPS, mail, backups (also to S3), rollback, other Docker hosts
---

This page explains how to put a crmrails {{version}} app online with `crmrails ship`, for the person who owns the app and the agent who runs the commands. There are two targets, and both roll back by themselves when a new release fails its health check: **Fly.io**, with no server of your own (`ship fly`, {{since: 0.6.0}}), and **your own** Debian or Ubuntu server over SSH. There is no hosted crmrails service.

## No server: Fly.io {#fly}

{{since: 0.6.0}}. Fly.io runs the app's `Dockerfile` on one machine with a disk (a volume) for the data. Why Fly and not Railway: every step `ship` needs is a documented `flyctl` command (create the app and the volume, staged secrets, a deploy of an image tagged with the release, the same image again for a rollback, a command inside the running machine for the backup and the health check, a volume snapshot, a certificate), and the person signs in with `fly auth login` in a browser. For Railway we did not find CLI commands for deploying a chosen earlier image again or snapshotting a volume, so the automatic rollback would have needed its API; Railway gets the [Docker recipe](#docker) instead.

1. **The person** installs `flyctl` once (on a Mac `brew install flyctl`; on Linux or WSL `curl -L https://fly.io/install.sh | sh`) and runs `fly auth login`: a browser opens, they sign up or sign in there (Fly may ask for a payment card). The agent never sees a password or a token.
2. Secrets (mail key, Stripe…) go in `.env.production` next to the app, typed by the person.
3. **The agent** runs `bunx crmrails ship fly`. Once, it creates the Fly app (`--app name`; the default is the folder name plus four random characters, since names are global on Fly), a 1 GB volume (`--region ams` by default), `fly.toml` (one machine, always on, health check `/api/health`), the secrets (sent on stdin, never printed) and HTTPS on `https://<app>.fly.dev`. Then it deploys.
4. Every update: `bunx crmrails ship`.
5. A machine with more or less memory: `bunx crmrails ship fly --memory 1gb` (`256mb`, `512mb`, `1gb` or `2gb`; the default is `512mb`, and Fly bills by it). It changes the `memory` line of `fly.toml` and applies with that deploy.
6. Your own domain: `bunx crmrails ship fly --domain crm.example.com` the first time (or `fly certs add` later), then the DNS record Fly prints (`fly certs show crm.example.com`).

Each deploy runs the full `check` first (nothing is uploaded if it fails), copies the database inside the running machine (`/data/backups/pre-<release>.db`, or `.dump` for Postgres) and takes a volume snapshot, runs `fly deploy` with the image tagged by the release (Fly builds it), then asks the machine itself whether the new release answers with every migration applied and `GET /` serves the page. If Fly's own health check or this one fails, `ship` deploys the previous release's image again with the data from before the deploy and prints `rolledBack: true`. If the build fails before the machine was replaced, nothing was changed.

What runs where: the SQLite file, the uploads and the backups live on the volume at `/data`; the reminders and jobs run inside the app's process, which is why `fly.toml` keeps exactly one machine and never stops it (`check` fails if `fly.toml` says otherwise). A Postgres app needs `DATABASE_URL=postgres://…` of a managed Postgres in `.env.production`.

Tested how: against a fake `flyctl` in the smoke test (the app really runs from the image folder, the volume is a folder, a release that fails the health check is really rolled back). It was **not** run against a real Fly.io account; Fly's prices are on fly.io/docs/about/pricing (one small always-on machine and a 1 GB volume).

## Your own server: what you need

- **A server** running Debian or Ubuntu with systemd, reachable as `root` (or a user with the same rights) by SSH key. `ship init` installs Bun with the official installer, `unzip` and `curl`, and Caddy with `apt` when you give a domain. Size: see [Which server](#server). No server yet: [let crmrails create one](#provider).
- **Money:** see [What it costs](#cost). crmrails itself is free.
- **SSH key access**, set up once by the person: `ssh-copy-id root@<server ip>`. crmrails never handles passwords.
- **A domain** for HTTPS (optional): an `A` record (and `AAAA` for IPv6) pointing at the server. Without one the app answers on `http://<server>:<port>` (port 3000 by default).
- **A mail provider** to send real e-mail (optional): Resend or Postmark.

## For non-programmers: the whole path

You (the person) do the steps that need an account, money or a password; the agent runs the `crmrails` commands.

1. **Rent a server** ([which one](#server)): Debian 12 or Ubuntu 24.04, the smallest plan with 1 GB of memory or more. Add your SSH key when the provider asks (most offer it in the order form); otherwise run `ssh-copy-id root@<server ip>` once with the password the provider e-mails you.
2. **Buy a domain** (or use one you have) and point a name such as `crm.yourclinic.com` at the server's IP with an `A` record ([DNS and HTTPS](#dns-and-https)).
3. **Lock the server down** once: [firewall and updates](#firewall-and-updates), four commands.
4. **Set up e-mail**: a Resend or Postmark account and a verified sending domain ([Resend, step by step](#resend-step-by-step)). Put the key in `.env.production` yourself; the agent never needs to see it.
5. **Let the agent deploy**: `bunx crmrails ship init root@<server ip> --domain crm.yourclinic.com`, then `bunx crmrails ship`. Open `https://crm.yourclinic.com`; the first account you create is the admin.
6. **Keep a copy of the data off the server**: `bunx crmrails ship backup --pull` copies the newest backup to your computer ([Backups](#backups)).

## A server from a Hetzner or DigitalOcean token {#provider}

{{since: 0.6.0}}. Instead of renting a server by hand and setting up SSH:

1. **The person** makes an API token: Hetzner Console → the project → Security → API tokens → Generate (Read & Write); or DigitalOcean → API → Tokens → Generate New Token. They paste it into `.env` of the app as `HCLOUD_TOKEN=…` or `DIGITALOCEAN_TOKEN=…` (not into the chat).
2. This computer needs an SSH key; if it has none, the person runs `ssh-keygen -t ed25519` and presses Enter three times.
3. **The agent** runs `bunx crmrails ship init --provider hetzner --domain crm.example.com` (or `--provider digitalocean`). It uploads the public key, creates the server (Hetzner `cx22` with Ubuntu 24.04 in `nbg1`; DigitalOcean `s-1vcpu-1gb` with Ubuntu 24.04 in `fra1`; `--size` and `--region` change them), waits until it answers over SSH and sets it up as below. Run again, it finds the same server by name instead of making another. The token is never printed.

Tested against a fake API only, not against real Hetzner or DigitalOcean accounts. It does not set up the [firewall](#firewall-and-updates) for you.

## What it costs {#cost}

Rough monthly figures for a small practice; prices change, so check each provider's page before you buy.

| Item | Rough cost | Notes |
|---|---|---|
| VPS (1 vCPU, 1-2 GB memory) | a few dollars to about ten dollars a month | Hetzner Cloud's cheapest shared plan started at €5.49 a month without VAT on 2026-12-04 (hetzner.com/cloud) |
| Domain | a yearly fee at the registrar | depends on the ending (.com, .de, …); check current pricing |
| E-mail: Resend | free up to 3,000 e-mails a month and 100 a day; Pro $20 a month for 50,000 | resend.com/pricing on 2026-12-04 |
| E-mail: Postmark | free Developer plan: 100 e-mails a month; Basic $15 a month for 10,000 | postmarkapp.com/pricing on 2026-12-04 |
| HTTPS certificate | free | Caddy gets it from Let's Encrypt |
| crmrails | free | MIT license |

A practice with about 15 bookings a day sends a confirmation and a reminder for each: about 30 e-mails a day, inside Resend's free daily limit; Postmark's free 100 a month would last a few days.

## Which server {#server}

- **Operating system:** Debian 12 or Ubuntu 24.04 LTS. `ship init` needs `apt` and systemd, so any current Debian or Ubuntu works; these two are the current long-term releases.
- **Size:** 1 vCPU and 1 GB of memory is enough for one small app; take 2 GB if you build other things on the same server. Measured: during `crmrails try` the app process of the [clinic example](https://crmrails.com/use-cases/clinic-booking) (5 tables, a booking page, a reminder) peaked at about 94 MB of memory (96,384 KB RSS, Bun 1.3.14 on macOS, 2026-12-04). This is one measurement, not a load test.
- **Disk:** the server keeps five releases and 14 daily backups of the database and uploads; uploaded files and their backups are what grow. `bunx crmrails ship status` lists the newest backups.

## Firewall and updates {#firewall-and-updates}

crmrails does not manage these; run them once on the server as `root` (Debian 12 or Ubuntu 24.04), before `ship init`:

```bash
apt-get update && apt-get install -y ufw unattended-upgrades
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp   # SSH, HTTP (certificates), HTTPS
ufw --force enable                                          # then check that ssh still works from a second terminal
printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades   # security updates every day
```

Without `--domain` the app answers on port 3000 instead, so you would also need `ufw allow 3000/tcp`; use a domain and keep 3000 closed. Reboots after kernel updates are yours: `unattended-upgrades` installs them but does not restart the server unless you set `Unattended-Upgrade::Automatic-Reboot "true";` in `/etc/apt/apt.conf.d/50unattended-upgrades`.

## First deploy

{{readme: `crmrails ship`: deploy, with or without a server}}

## DNS and HTTPS

1. At your DNS provider, point the domain (`crm.example.com`) at the server's IP with an `A` record.
2. Run `ship init … --domain crm.example.com`. It writes a Caddy site that proxies to the app; Caddy gets and renews the certificate itself once DNS points at the server. The output says `caddy: https://crm.example.com -> 127.0.0.1:3000 (the certificate arrives once DNS points here)`.
3. If you proxy through Cloudflare, keep the record "DNS only" until the first certificate is issued.

## E-mail

Without a provider every message (invites, password resets, reminders, booking links) stays in the `mail_outbox` table. To send:

```bash
# in .env.production next to the app (ship uploads it and never prints it)
MAIL_PROVIDER=resend            # or postmark
MAIL_FROM=Clinic <hello@example.com>
RESEND_API_KEY=…                # or POSTMARK_TOKEN=…
APP_URL=https://crm.example.com # links in e-mails point here
APP_TZ=Europe/Berlin            # bookings, reminders and jobs use this zone
```

The provider asks you to verify the sending domain with DNS records it gives you; e-mail from an unverified domain is refused or lands in spam.

### Resend, step by step {#resend-step-by-step}

1. Sign up at resend.com. Pick a sending subdomain, for example `mail.yourclinic.com` (Resend recommends a subdomain over the bare domain).
2. Dashboard → **Domains** → **Add Domain**; enter the subdomain and the region closest to your patients.
3. Open the **Records** tab and add every record it shows (TXT, and MX or CNAME for DKIM and SPF) at your DNS provider, copying the values exactly. On Cloudflare, set CNAME records to "DNS only".
4. Wait for **Verified**: often within 15 minutes, up to 72 hours. Then add a DMARC record as Resend suggests.
5. Dashboard → **API Keys** → create a key with sending access; put it in `.env.production` as `RESEND_API_KEY`, with `MAIL_PROVIDER=resend` and `MAIL_FROM=Clinic <hello@mail.yourclinic.com>` on the verified subdomain.
6. After `ship`, send yourself a password reset from the sign-in page; it should arrive, and its row in `mail_outbox` should read `sent`.

## Backups

- `ship init` installs a daily backup of the database and uploads; 14 are kept by default.
- `ship` backs up the live database before every switch.
- `bunx crmrails ship backup` backs up now; `--pull` copies the newest backup to your machine.
- A Postgres app ({{since: 0.5.0}}) is backed up with `pg_dump` instead of a file copy: `backups/pre-<release>.dump` before each deploy, a daily `db-<day>.dump`. Put the `DATABASE_URL` of a managed Postgres in `.env.production`, or let `ship init --with-postgres` install Postgres on the server. Recipe: [Database](https://crmrails.com/docs/recipes/database).
- On Fly the same backups live on the volume (`/data/backups`), and `ship` also takes a volume snapshot before each deploy.

### Off the server: S3-compatible storage {#s3}

{{since: 0.6.0}}. Without a bucket the backups stay on the same disk as the app. With these lines in `.env.production` (then `ship`), every daily backup and the copy before each deploy also go to a bucket of Cloudflare R2, Backblaze B2, AWS S3 or another S3-compatible store:

```bash
BACKUP_S3_BUCKET=clinic-backups
BACKUP_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com   # B2: https://s3.<region>.backblazeb2.com
BACKUP_S3_REGION=auto                                              # B2 or AWS: the bucket's region
BACKUP_S3_ACCESS_KEY_ID=…
BACKUP_S3_SECRET_ACCESS_KEY=…                                      # a key that may only use this bucket
```

The app's `deploy/s3.ts` signs requests with AWS Signature V4 over `fetch` (no SDK); its signatures match AWS's published examples, and the smoke test runs it against a fake S3 that checks every signature, not against a real bucket. The newest 30 daily copies are kept there (`BACKUP_S3_KEEP`), under the folder `<app name>/` (`BACKUP_S3_PREFIX`). Files are uploaded whole, not in parts, so very large uploads folders are a limit. The backups are not encrypted by crmrails; use the provider's encryption at rest.

### Restore

`bunx crmrails ship restore <backup>` puts one back: `db-2026-01-31.db`, `pre-<release>.db` or `uploads-<day>.tgz` (`.dump` in a Postgres app). It takes it from the target's disk, else from the bucket, stops the app while it replaces the data, keeps the replaced data as `backups/replaced-<time>`, and checks the app again. Everything entered after that backup is gone, so the agent asks first. After losing a server: set up a new one (or `ship fly`), `ship`, then `ship restore` the newest copy from the bucket.

## Rollback

- Automatic: a release that fails its health check after the switch is replaced by the previous one, and the database is restored from the pre-deploy backup (`rolledBack: true`).
- By hand: `bunx crmrails ship rollback` goes back to the previous release, code only. `ship rollback --data` also restores the data and **loses what was entered since the deploy**: the agent must ask the person first.
- `bunx crmrails ship status` shows the current and previous release, health, the newest backups and the problems seen since the current release went out (see below). Five releases are kept.

## Errors in production {#problems}

{{since: 0.10.0}}. Every app keeps an error log: a page or action that failed with an error, a scheduled job or reminder that failed, a message that could not be sent after its last try, a payment confirmation that was refused, an update of the database that failed at start; slow pages and slow queries as warnings. The same error again counts on the same row. What people typed is never stored, and messages are cleaned of e-mails, phone numbers, tokens and secret settings.

- **For the owner:** the Problems page (`/#/problems`, admins only) says in plain words what happened, since when, how often, to whom and what to do ("Messages by E-mail could not be sent: the service rejects the key. Ask your developer to check the settings…"). The owner gets one message when a new problem appears, then at most one a day, never at night (`PROBLEMS_TO`, `PROBLEMS_QUIET` in `.env.production`).
- **For the agent:** `bunx crmrails logs --json --target prod` reads the log of the deployed app over the same channel as `ship` (ssh, or `fly ssh console` on Fly): route, error, the line of code, the role, how many times. `bunx crmrails logs` without `--target` reads this computer's database.
- **On deploy:** a release that records a new problem while it is checked (a job that fails at start) is flagged in the output (`newProblems`). It stays live, because the automatic rollback follows the health check; the agent looks and runs `ship rollback` if it matters.

Recipe: [problems](https://crmrails.com/docs/recipes/problems).

## The first deploy has nothing to roll back to

If the very first deploy fails its health check, there is no previous release: the service is left stopped, `rolledBack` is `false`, and the output carries the last log lines. Fix the error and run `ship` again.

## Try it on your machine

`bunx crmrails ship init local:/absolute/folder` deploys into a folder on this machine with the same steps (no systemd), to see what `ship` does before you rent a server.

## Other Docker hosts: Coolify, Render, Railway, a VPS with Docker {#docker}

{{since: 0.6.0}}. Every app has a `Dockerfile` (`oven/bun` slim; older apps get it with their next `add` or `ship`): one instance, every piece of data on a volume mounted at `/data`, port 3000, health check `GET /api/health`, the app run as the user `bun`, not root. `crmrails try` builds it when Docker runs on your computer, and notes it when Docker is missing. On any host that runs a Dockerfile with a persistent volume:

```bash
docker build -t clinic .
docker run -d --name clinic -p 3000:3000 -v clinic-data:/data --env-file .env.production --restart unless-stopped clinic
```

Visitors' addresses (rate limits of sign-in and public forms): the `Dockerfile` trusts no `X-Forwarded-For`, so nobody picks the address their limit counts; on Fly the app reads `Fly-Client-IP` by itself. Behind a host's proxy on a private address (Render, Railway, Coolify, a Kubernetes ingress), set `TRUST_PROXY` to that proxy's range in the host's environment settings, e.g. `TRUST_PROXY=10.0.0.0/8`. Without it every visitor counts as the proxy's one address and shares its rate limits, so one person can lock everyone out of signing in; the app leaves a warning on the Problems page when it sees this. On a VPS of your own with Caddy or nginx in front, publish the port on 127.0.0.1 only and trust Docker's gateway range:

```bash
docker run -d --name clinic -p 127.0.0.1:3000:3000 -e TRUST_PROXY=172.16.0.0/12 -v clinic-data:/data --env-file .env.production --restart unless-stopped clinic
```

nginx must write the header itself (`proxy_set_header X-Forwarded-For $remote_addr;`), or the visitor's own header passes through; Caddy does this by default. Other containers on the same bridge are in that range too: with neighbours you do not control, trust the gateway alone (`TRUST_PROXY=172.17.0.1`, or your network's gateway). A container published straight on a public port keeps `TRUST_PROXY` unset, whatever the Problems page suggests.

Keep one instance (each would have its own database and run the jobs again). Those hosts redeploy by themselves, so `ship`'s rollback does not apply there: run `crmrails check` before you push, and use the host's own rollback. The daily backup runs inside the app (and goes to the bucket when one is set up); `DAILY_BACKUP=off` turns it off.

## What crmrails does not manage

OS updates, a firewall and monitoring are yours. A deploy restarts the service (a few seconds of downtime); data written by a failed release in those seconds is lost on rollback. Recipe: [deploy](https://crmrails.com/docs/recipes/deploy).
