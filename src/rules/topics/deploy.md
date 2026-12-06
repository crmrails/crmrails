# Putting the app online

Every way below does the same on each update: the full `check` before anything leaves this computer, a snapshot of code
and local data, a copy of the live data, the release, a health check, and by itself a rollback of code and data if anything
fails (it prints why). Passwords and tokens never go through the chat: the person types them in a browser or in a file.

## No server: Fly.io (the simplest)

1. The person installs flyctl once: on a Mac `brew install flyctl`, on Linux or WSL `curl -L https://fly.io/install.sh | sh`.
2. The person runs `fly auth login`: a browser opens, they sign in or sign up (Fly may ask for a payment card).
3. Server secrets (mail keys, Stripe…) go in `.env.production` here; ship sends them to Fly and never prints them.
4. `bunx crmrails ship fly` — creates the app (`--app name`, default `<folder>-xxxx`), a 1 GB volume, `fly.toml`, the
   secrets, HTTPS on `https://<app>.fly.dev`, then deploys. `--region ams` (default), `--domain crm.example.com` adds a
   certificate; the person then adds the DNS record it prints. One machine, always on (jobs and reminders run in it).
   `--memory 256mb|512mb|1gb|2gb`: the machine's memory (default 512mb; Fly bills by it); given again later, it changes
   the `memory` line of `fly.toml` and applies with that deploy.
5. Every update after that: `bunx crmrails ship`.

Data lives on the volume at `/data` (SQLite `data.db`, `uploads/`, `backups/`). Before each deploy: `pre-<release>.db` on
the volume and a volume snapshot. Postgres apps need `DATABASE_URL=postgres://…` in `.env.production` (crmrails help database).

## Own server (Debian/Ubuntu)

- Have none? Put `HCLOUD_TOKEN=…` (Hetzner: project → Security → API tokens, Read & Write) or `DIGITALOCEAN_TOKEN=…`
  (API → Tokens) in `.env` — the person pastes it into the file, not the chat — then
  `bunx crmrails ship init --provider hetzner|digitalocean [--domain d]`: makes the server (`--region`, `--size`), puts this
  computer's SSH key on it (no key: the person runs `ssh-keygen -t ed25519`), then sets it up as below.
- Have one: the person runs `ssh-copy-id root@<ip>` once, then `bunx crmrails ship init root@<ip> --domain <domain>`
  (bun, a systemd service, a daily backup timer, Caddy with HTTPS). Point the domain's A record at the server.
- Every update: `bunx crmrails ship` (`--dry-run` prints the commands only). Uploaded files live in `shared/uploads`.
- The first admin account of a deployed app (Fly or a server) needs the setup code ship writes to `.env.production` (`SETUP_CODE`) and prints with a link (`firstAdmin`): give the person that link; whoever opens the app first without it gets 403. `bun run dev` needs no code.

## Backups off the server (every target)

Without a bucket the backups stay on the same disk as the app. Add to `.env.production` and ship:

    BACKUP_S3_BUCKET=acme-backups
    BACKUP_S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com   # B2: https://s3.<region>.backblazeb2.com
    BACKUP_S3_REGION=auto                                              # B2 / AWS: the bucket's region
    BACKUP_S3_ACCESS_KEY_ID=…
    BACKUP_S3_SECRET_ACCESS_KEY=…                                      # a key for this bucket only

Then the daily backup and the copy before each deploy also go to the bucket (newest 30 daily copies kept, `BACKUP_S3_KEEP`).
Values may be quoted ('…' or "…") as Bun reads them; ship writes each to the server as one line it reads back unchanged.
Backups are named by UTC time (`db-2026-01-31T1430Z.db`) and readable by their owner only (mode 600).

## After it is online

- `bunx crmrails ship status` — what runs, its health, the newest backups (and the bucket's: `bucket`, with sizes and
  times), `problems` seen since the live release went out
  (`crmrails logs --target <name>` lists them; `crmrails help problems`). A deploy whose new release records a new problem
  while it is checked ends with `newProblems` and a warning; it stays live (rollback follows the health check).
- `bunx crmrails ship backup [--pull]` — back up now (`--pull` copies it to `.crmrails/backups/` here).
- `bunx crmrails ship rollback` — the previous release, code only. `ship rollback --data` also puts back the data from
  before the current deploy and LOSES what was entered since: ask the person first, in plain words.
- `bunx crmrails ship restore <backup>` — puts a backup back (`db-2026-01-31T1430Z.db`, `pre-<release>.db`,
  `uploads-<time>.tgz`; `.dump` in Postgres apps), from the target or the bucket. Everything entered after that backup is
  gone: ask first. The replaced data is kept as `backups/replaced-<time>`. A backup made by another version of the app
  (other migrations) is refused: restore it into the code it came from; `--force` puts it back anyway. After losing a
  server: set up a new one, ship, then restore.

## Visitors' addresses (rate limits)

Rate limits count each visitor by address (`clientIp` in `app/api/_guard.ts`). `X-Forwarded-For` is read only from a
proxy the app trusts, so nobody picks their own address. `ship` with a domain: Caddy on the server, the app listening on
127.0.0.1 only (`HOST`, `TRUST_PROXY=1`); without a domain the app answers on its port and the caller's own address
counts. Fly: `Fly-Client-IP`, nothing to set. `TRUST_PROXY=1` trusts a proxy on the same machine (127.0.0.1, ::1); a
proxy elsewhere is listed by address or range (`TRUST_PROXY=10.0.0.0/8,fd00::/8`). The `Dockerfile` sets none.

Behind a host's proxy on a private address, set `TRUST_PROXY` to that proxy's range in the host's environment settings
(not in the `Dockerfile`): Render, Railway, Coolify, a Kubernetes ingress: `TRUST_PROXY=10.0.0.0/8` (or the range the
host documents). Without it every visitor counts as the proxy's one address: they share each rate limit, so one person
can lock everyone out of sign-in and the public forms. The app notices: requests from a private address carrying
`X-Forwarded-For` for several visitors leave one warning on the Problems page (`crmrails logs`) naming `TRUST_PROXY`.
Cloudflare straight to the app: list Cloudflare's ranges (cloudflare.com/ips) in `TRUST_PROXY`, or put Caddy in front.
Cloudflare in front of Caddy or Fly: visitors count by Cloudflare's address, coarser but safe.

## Other Docker hosts (Coolify, Render, Railway, a VPS with Docker)

The app's `Dockerfile` runs anywhere: one instance, a persistent volume mounted at `/data`, port 3000, health check
`GET /api/health`, secrets as environment variables (`APP_URL` too; `TRUST_PROXY` on a host with a proxy, above).
`crmrails try` builds it when Docker runs here. On a VPS of your own, with Caddy or nginx on the host in front:

    docker build -t acme .
    docker run -d --name acme -p 127.0.0.1:3000:3000 -e TRUST_PROXY=172.16.0.0/12 -v acme-data:/data --env-file .env.production --restart unless-stopped acme

The proxy reaches the container through Docker's gateway (172.17.0.1, in 172.16.0.0/12); `-p 127.0.0.1:` keeps
everyone else out, so only it is trusted. nginx must write the header itself (`proxy_set_header X-Forwarded-For
$remote_addr;`), or the visitor's own header passes through; Caddy does this by default. Other containers on the
same bridge are in that range too: with neighbours you do not control, trust the gateway alone (`TRUST_PROXY=172.17.0.1`,
or your network's gateway). Straight on a public port, with no proxy, leave `TRUST_PROXY` unset:

    docker run -d --name acme -p 3000:3000 -v acme-data:/data --env-file .env.production --restart unless-stopped acme

Never more than one instance (each would have its own database). These hosts redeploy by themselves: run `crmrails check`
before pushing, and use their own rollback; the daily backup (and the bucket) runs inside the app (`DAILY_BACKUP=off` stops it).
`check` fails if `.dockerignore` lets in `.env*` or `data.db*`, if data is outside the volume, if the app runs as root, or if
`fly.toml` lets Fly stop the machine or run more than one.
