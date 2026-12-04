---
title: Deploy a crmrails app: server, HTTPS, e-mail, backups
description: Put a crmrails app online with crmrails ship: server requirements, rough cost, DNS and HTTPS, mail provider, backups, rollback and the first-deploy caveat.
h1: Deploy
order: 11
llms: ship to your own server: requirements, cost, DNS/HTTPS, mail, backups, rollback
---

This page explains how to put a crmrails {{version}} app online with `crmrails ship`, for the person who owns the app and the agent who runs the commands. crmrails deploys to **your own** Debian or Ubuntu server over SSH, and rolls back when a new release fails its health check. There is no hosted crmrails service.

## What you need

- **A server** running Debian or Ubuntu with systemd, reachable as `root` (or a user with the same rights) by SSH key. `ship init` installs Bun with the official installer, `unzip` and `curl`, and Caddy with `apt` when you give a domain. Size: see [Which server](#server).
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

{{readme: `crmrails ship`: deploy to your own server}}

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
- Backups stay **on the same server** unless pulled. Copying them off the server (S3-compatible storage) is planned, not built.

## Rollback

- Automatic: a release that fails its health check after the switch is replaced by the previous one, and the database is restored from the pre-deploy backup (`rolledBack: true`).
- By hand: `bunx crmrails ship rollback` goes back to the previous release, code only. `ship rollback --data` also restores the data and **loses what was entered since the deploy**: the agent must ask the person first.
- `bunx crmrails ship status` shows the current and previous release, health and the newest backups. Five releases are kept.

## The first deploy has nothing to roll back to

If the very first deploy fails its health check, there is no previous release: the service is left stopped, `rolledBack` is `false`, and the output carries the last log lines. Fix the error and run `ship` again.

## Try it on your machine

`bunx crmrails ship init local:/absolute/folder` deploys into a folder on this machine with the same steps (no systemd), to see what `ship` does before you rent a server.

## What crmrails does not manage

OS updates, a firewall, monitoring and off-server backups are yours. A deploy restarts the service (a few seconds of downtime); data written by a failed release in those seconds is lost on rollback. Recipe: [deploy](https://crmrails.com/docs/recipes/deploy).
