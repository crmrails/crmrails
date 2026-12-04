---
title: Deploy a crmrails app: server, HTTPS, e-mail, backups
description: Put a crmrails app online with crmrails ship: server requirements, rough cost, DNS and HTTPS, mail provider, backups, rollback and the first-deploy caveat.
h1: Deploy
order: 11
llms: ship to your own server: requirements, cost, DNS/HTTPS, mail, backups, rollback
---

This page explains how to put a crmrails {{version}} app online with `crmrails ship`, for the person who owns the app and the agent who runs the commands. crmrails deploys to **your own** Debian or Ubuntu server over SSH, and rolls back when a new release fails its health check. There is no hosted crmrails service.

## What you need

- **A server** running Debian or Ubuntu with systemd, reachable as `root` (or a user with the same rights) by SSH key. `ship init` installs Bun with the official installer, `unzip` and `curl`, and Caddy with `apt` when you give a domain. crmrails has not published a measured minimum size; an app is one Bun process with a SQLite file, so a small VPS is the usual choice.
- **Rough cost:** a small VPS from the common providers usually costs a few dollars to about ten dollars a month; check the provider's current price. A domain costs extra. crmrails itself is free.
- **SSH key access**, set up once by the person: `ssh-copy-id root@<server ip>`. crmrails never handles passwords.
- **A domain** for HTTPS (optional): an `A` record (and `AAAA` for IPv6) pointing at the server. Without one the app answers on `http://<server>:<port>` (port 3000 by default).
- **A mail provider** to send real e-mail (optional): Resend or Postmark.

## First deploy

```bash
ssh-copy-id root@203.0.113.10                                  # once: SSH key access
bunx crmrails ship init root@203.0.113.10 --domain crm.example.com
bunx crmrails ship                                             # every update
```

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

## Backups

- `ship init` installs a daily backup of the database and uploads; 14 are kept by default.
- `ship` backs up the live database before every switch.
- `bunx crmrails ship backup` backs up now; `--pull` copies the newest backup to your machine.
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
