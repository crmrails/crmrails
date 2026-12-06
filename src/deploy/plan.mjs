// POSIX sh scripts for every remote step of `crmrails ship`. Both transports (ssh and local:) run these
// same scripts with `sh -s`, so what the smoke test runs against a local folder is what a server runs.
//
// Layout on the target (<dir>, default /srv/<app>):
//   releases/<id>/      one folder per deploy (the app's code + node_modules), newest 5 kept
//   current -> releases/<id>
//   shared/.env         secrets (mode 600), from the local .env.production
//   shared/release.env  CRMRAILS_RELEASE=<id>, read by the service
//   shared/live-since   "<id> <time>": when the current release went live (a deploy or a rollback), for ship status
//   shared/data.db      the database (SQLite); shared/uploads/ the uploaded files; shared/app.log (local: targets)
//   shared/database.env DATABASE_URL of a Postgres made on the server by ship init --with-postgres (Postgres apps)
//   backups/            pre-<id>.db before each deploy, db-<time>.db and uploads-<time>.tgz daily (Postgres apps: pg_dump
//                       files, pre-<id>.dump and db-<time>.dump); with BACKUP_S3_BUCKET in shared/.env each is also copied to
//                       that bucket by the release's deploy/backup.ts (deploy/s3.ts)
//   etc/                the systemd units and the Caddyfile, as written (installed only on a real server)
//   bin/svc             local: targets only — start/stop/restart/status instead of systemctl

/** A value as one sh word. */
export const q = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`

export const KEEP_RELEASES = 5
/** Never copied to the server: local data, secrets, dependencies (installed there), crmrails' own files. */
export const UPLOAD_EXCLUDES = ['node_modules', 'data.db*', 'data.pglite', '.env*', '.crmrails', 'uploads', 'backups', '.git']
/** Settings ship controls; kept out of shared/.env so a copied .env.example cannot point the server at another database. */
export const RESERVED_ENV = ['NODE_ENV', 'PORT', 'DATABASE_PATH', 'UPLOADS_DIR', 'TRUST_PROXY', 'HOST', 'CRMRAILS_RELEASE', 'DATA_DIR', 'BACKUP_DIR', 'CRMRAILS_RESTORE']

/**
 * A dotenv file into the environment, line by line, as Bun and dotenv read it (never evaluated by sh): blank lines and
 * # comments skipped, an `export ` prefix dropped, a value in '…' or "…" taken without its quotes, an unquoted value cut
 * at ` #` and trimmed. shared/.env is written by ship in this form already (productionEnv in common.mjs).
 */
const LOADENV = `loadenv() { [ -f "$1" ] || return 0; while IFS= read -r line || [ -n "$line" ]; do line=\${line%"$CR"}; line=\${line#"\${line%%[![:space:]]*}"}; case "$line" in ''|'#'*) continue ;; 'export '*) line=\${line#export}; line=\${line#"\${line%%[![:space:]]*}"} ;; esac; case "$line" in *=*) ;; *) continue ;; esac; k=\${line%%=*}; k=\${k%"\${k##*[![:space:]]}"}; v=\${line#*=}; v=\${v#"\${v%%[![:space:]]*}"}; case "$v" in \\"*) v=\${v#?}; v=\${v%%\\"*} ;; \\'*) v=\${v#?}; v=\${v%%\\'*} ;; *) v=\${v%%[[:space:]]#*}; v=\${v%"\${v##*[![:space:]]}"} ;; esac; export "$k=$v"; done < "$1"; }`

/** Variables and helpers every script starts with. */
function preamble(t) {
  return [
    'set -u',
    'export PATH="${HOME:-/root}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
    `APP=${q(t.app)}`,
    `DIR=${q(t.dir)}`,
    `PORT=${q(t.port)}`,
    `DOMAIN=${q(t.domain ?? '')}`,
    `MODE=${q(t.local ? 'local' : 'systemd')}`,
    'UNIT="crmrails-$APP"',
    'step() { echo "@@step@@$*"; }',
    'fail() { echo "@@error@@$*"; exit 1; }',
    // The service: systemd on a server, bin/svc in a local: folder.
    'svc() { if [ "$MODE" = local ]; then "$DIR/bin/svc" "$1"; else systemctl "$1" "$UNIT"; fi; }',
    'svc_alive() { if [ "$MODE" = local ]; then "$DIR/bin/svc" status >/dev/null 2>&1; else systemctl is-active --quiet "$UNIT"; fi; }',
    'release_of() { r=$(readlink "$DIR/current" 2>/dev/null || true); echo "${r##*/}"; }',
    'log_tail() { if [ "$MODE" = local ]; then tail -n 30 "$DIR/shared/app.log" 2>/dev/null; else journalctl -u "$UNIT" -n 30 --no-pager 2>/dev/null; fi; }',
    // A consistent copy of the live database (also while the app writes to it): VACUUM INTO, source read-only; mode 600.
    `db_copy() { (umask 077; "$BUN" -e 'import { Database } from "bun:sqlite"; const [src, dest] = process.argv.slice(-2); const d = new Database(src, { readonly: true }); d.run("VACUUM INTO ?", [dest]); d.close()' "$1" "$2"); }`,
    'BUN=$(command -v bun || true)',
    // A dotenv file into the environment (LOADENV above: quotes, export and comments as Bun reads them).
    `CR=$(printf '\\r')`,
    LOADENV,
    // The app's settings for deploy/*.ts: secrets (the bucket), the database, the folders.
    `app_env() { loadenv "$DIR/shared/.env"; loadenv "$DIR/shared/database.env"; ${t.db === 'postgres' ? '' : 'export DATABASE_PATH="$DIR/shared/data.db"; '}export UPLOADS_DIR="$DIR/shared/uploads" BACKUP_DIR="$DIR/backups" KEEP=${q(t.keep)}; }`,
    // The message of a failed bun script: its last "error: …" or "<Name>Error: …" line (TypeError, SyntaxError…), else its
    // last line that is not Bun's version banner.
    `last_error() { e=$(printf '%s\\n' "$1" | grep -E '^([A-Za-z]*Error|error)( \\[[A-Za-z_]+\\])?: ' | tail -n 1); if [ -n "$e" ]; then case "$e" in error:*|Error:*) echo "\${e#*: }" ;; *) echo "$e" ;; esac; else printf '%s\\n' "$1" | grep -v '^[[:space:]]*$' | grep -v '^Bun v[0-9]' | tail -n 1; fi; }`,
    // Copy a backup to the bucket with the given release's deploy/backup.ts, when a bucket is set up there.
    `offsite() { grep -q '^BACKUP_S3_BUCKET=.' "$DIR/shared/.env" 2>/dev/null || return 0; [ -f "$2/deploy/s3.ts" ] || { echo "@@offsite@@not copied: this release has no deploy/s3.ts"; return 0; }; o=$( (app_env; "$BUN" "$2/deploy/backup.ts" --upload "$1") 2>&1) && echo "@@offsite@@$(echo "$o" | tail -n 1 | sed 's/^offsite: //')" || echo "@@offsitefail@@$(last_error "$o")"; }`,
    ...(t.db === 'postgres' ? postgresHelpers() : []),
    '',
  ].join('\n')
}

/**
 * Postgres apps: DATABASE_URL comes from shared/.env (.env.production) or shared/database.env (ship init --with-postgres);
 * backups are pg_dump files (custom format); a restore drops the app's tables (public schema, and drizzle's migration
 * journal) and loads the dump, so tables a failed release created are gone too.
 */
function postgresHelpers() {
  return [
    // the first DATABASE_URL line, quotes taken off (\042 and \047 are " and ')
    `db_url() { sed -n 's/^DATABASE_URL=//p' "$DIR/shared/database.env" "$DIR/shared/.env" 2>/dev/null | head -n 1 | tr -d '\\042\\047'; }`,
    'need_pg() { command -v pg_dump >/dev/null 2>&1 && command -v pg_restore >/dev/null 2>&1 && command -v psql >/dev/null 2>&1 || fail "pg_dump, pg_restore and psql are needed on the target (Debian/Ubuntu: crmrails ship init installs postgresql-client)"; [ -n "$(db_url)" ] || fail "DATABASE_URL is not set on the target: put DATABASE_URL=postgres://... in .env.production (or run ship init --with-postgres)"; }',
    'pg_save() { (umask 077; pg_dump --format=custom --no-owner --no-privileges --file "$2" "$1"); }',
    `pg_put() {
  psql "$1" -v ON_ERROR_STOP=1 -q >/dev/null <<'CRMRAILS_SQL' || return 1
DROP SCHEMA IF EXISTS drizzle CASCADE;
DO $$ DECLARE r record; BEGIN FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP EXECUTE 'DROP TABLE IF EXISTS public.' || quote_ident(r.tablename) || ' CASCADE'; END LOOP; END $$;
CRMRAILS_SQL
  pg_restore --no-owner --no-privileges --exit-on-error --dbname "$1" "$2"
}`,
  ]
}

function unitFile(t) {
  return `[Unit]
Description=crmrails app ${t.app}
After=network.target${t.withPostgres ? ' postgresql.service' : ''}

[Service]
WorkingDirectory=${t.dir}/current
EnvironmentFile=${t.dir}/shared/.env
${t.db === 'postgres' ? `EnvironmentFile=-${t.dir}/shared/database.env\n` : ''}EnvironmentFile=${t.dir}/shared/release.env
Environment=NODE_ENV=production
Environment=PORT=${t.port}
${t.db === 'postgres' ? '' : `Environment=DATABASE_PATH=${t.dir}/shared/data.db\n`}Environment=UPLOADS_DIR=${t.dir}/shared/uploads
Environment=TRUST_PROXY=1
${t.domain ? 'Environment=HOST=127.0.0.1\n' : ''}ExecStart=@BUN@ server.ts
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
`
}

function backupUnits(t) {
  const service = `[Unit]
Description=crmrails backup of ${t.app}

[Service]
Type=oneshot
WorkingDirectory=${t.dir}
${t.db === 'postgres' ? `EnvironmentFile=${t.dir}/shared/.env\nEnvironmentFile=-${t.dir}/shared/database.env` : `EnvironmentFile=-${t.dir}/shared/.env\nEnvironment=DATABASE_PATH=${t.dir}/shared/data.db`}
Environment=UPLOADS_DIR=${t.dir}/shared/uploads
Environment=BACKUP_DIR=${t.dir}/backups
Environment=KEEP=${t.keep}
ExecStart=@BUN@ ${t.dir}/current/deploy/backup.ts
`
  const timer = `[Unit]
Description=Daily backup of crmrails app ${t.app}

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
`
  return { service, timer }
}

/** bin/svc: the local stand-in for systemd. Same environment as the unit; logs to shared/app.log. */
function svcScript(t) {
  return `#!/bin/sh
# Written by crmrails ship init for a local: target. Usage: svc start|stop|restart|status
DIR=${q(t.dir)}
BUN=@BUN@
PID="$DIR/shared/app.pid"
LOG="$DIR/shared/app.log"
running() { [ -f "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; }
CR=$(printf '\\r')
${LOADENV}
start() {
  running && return 0
  cd "$DIR/current" || exit 1
  (
    loadenv "$DIR/shared/.env"
    loadenv "$DIR/shared/database.env"
    loadenv "$DIR/shared/release.env"
    export NODE_ENV=production PORT=${q(t.port)}${t.db === 'postgres' ? '' : ' DATABASE_PATH="$DIR/shared/data.db"'} UPLOADS_DIR="$DIR/shared/uploads" TRUST_PROXY=1
    exec nohup "$BUN" server.ts
  ) </dev/null >>"$LOG" 2>&1 &
  echo $! > "$PID"
}
stop() {
  if running; then
    pid=$(cat "$PID"); kill "$pid" 2>/dev/null
    i=0; while kill -0 "$pid" 2>/dev/null && [ $i -lt 50 ]; do sleep 0.2; i=$((i+1)); done
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$PID"
}
case "\${1:-}" in
  start) start ;;
  stop) stop ;;
  restart) stop; start ;;
  status) running ;;
  *) echo "usage: svc start|stop|restart|status" >&2; exit 2 ;;
esac
`
}

/** Write `content` to `path` from inside a script (heredoc with a quoted marker: nothing is expanded). */
const writeFile = (path, content) => `cat > ${path} <<'CRMRAILS_EOF'\n${content}CRMRAILS_EOF\n`

/** ship init: folders, service, backup timer, proxy. Safe to run again. */
export function setupScript(t) {
  const { service, timer } = backupUnits(t)
  return `${preamble(t)}
if [ -z "$BUN" ]; then
  [ "$MODE" = local ] && fail "bun is not installed on this machine: https://bun.sh"
  step "installing bun"
  command -v unzip >/dev/null 2>&1 || (apt-get update -qq && apt-get install -y -qq unzip curl) >/dev/null || fail "could not install unzip (needed by the bun installer)"
  curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1 || fail "could not install bun"
  BUN="\${HOME:-/root}/.bun/bin/bun"
fi
step "bun $("$BUN" --version)"
mkdir -p "$DIR/releases" "$DIR/shared/uploads" "$DIR/backups" "$DIR/etc" || fail "cannot create $DIR"
[ -f "$DIR/shared/.env" ] || : > "$DIR/shared/.env"
chmod 600 "$DIR/shared/.env"
[ -f "$DIR/shared/release.env" ] || echo "CRMRAILS_RELEASE=none" > "$DIR/shared/release.env"
step "folders in $DIR"
${writeFile('"$DIR/etc/$UNIT.service"', unitFile(t))}${writeFile('"$DIR/etc/$UNIT-backup.service"', service)}${writeFile('"$DIR/etc/$UNIT-backup.timer"', timer)}sed -i.bak "s#@BUN@#$BUN#" "$DIR/etc/$UNIT.service" "$DIR/etc/$UNIT-backup.service" && rm -f "$DIR"/etc/*.bak
if [ -n "$DOMAIN" ]; then
  printf '%s {\\n\\treverse_proxy 127.0.0.1:%s\\n}\\n' "$DOMAIN" "$PORT" > "$DIR/etc/Caddyfile"
fi
step "unit files in $DIR/etc"
${t.db === 'postgres' ? postgresSetup(t) : ''}if [ "$MODE" = local ]; then
  mkdir -p "$DIR/bin"
${writeFile('"$DIR/bin/svc"', svcScript(t))}  sed -i.bak "s#@BUN@#$BUN#" "$DIR/bin/svc" && rm -f "$DIR/bin/svc.bak"
  chmod +x "$DIR/bin/svc"
  step "local service $DIR/bin/svc (systemd and Caddy are not installed for local: targets)"
else
  command -v systemctl >/dev/null 2>&1 || fail "systemd is needed on the server"
  cp "$DIR/etc/$UNIT.service" "$DIR/etc/$UNIT-backup.service" "$DIR/etc/$UNIT-backup.timer" /etc/systemd/system/ || fail "cannot write /etc/systemd/system (log in as root)"
  systemctl daemon-reload
  systemctl enable "$UNIT" >/dev/null 2>&1
  systemctl enable --now "$UNIT-backup.timer" >/dev/null 2>&1
  step "systemd: $UNIT.service, daily $UNIT-backup.timer"
  if [ -n "$DOMAIN" ]; then
    if ! command -v caddy >/dev/null 2>&1; then
      step "installing caddy"
      (apt-get update -qq && apt-get install -y -qq caddy) >/dev/null 2>&1 || fail "could not install caddy with apt; install it by hand: https://caddyserver.com/docs/install"
    fi
    cp "$DIR/etc/Caddyfile" "/etc/caddy/crmrails-$APP.caddy"
    grep -q 'import /etc/caddy/crmrails-\\*.caddy' /etc/caddy/Caddyfile 2>/dev/null || echo 'import /etc/caddy/crmrails-*.caddy' >> /etc/caddy/Caddyfile
    systemctl reload caddy 2>/dev/null || systemctl restart caddy || fail "caddy did not accept the config: caddy validate --config /etc/caddy/Caddyfile"
    step "caddy: https://$DOMAIN -> 127.0.0.1:$PORT (the certificate arrives once DNS points here)"
  fi
fi
echo "@@ok@@"
`
}

/**
 * Postgres apps: pg_dump, pg_restore and psql on the server (the PostgreSQL project's apt repository, so the tools are as new
 * as the database server, managed ones included); with --with-postgres also the server itself, a database and a user named
 * after the app, and shared/database.env with its DATABASE_URL (the password never leaves the server).
 */
function postgresSetup(t) {
  const user = t.app.replace(/[^a-z0-9]/g, '_')
  return `if [ "$MODE" = local ]; then
  command -v pg_dump >/dev/null 2>&1 || fail "pg_dump is not installed on this machine (Postgres client tools)"
else
  if ! command -v pg_dump >/dev/null 2>&1; then
    step "installing postgresql-client (pg_dump for backups)"
    (apt-get update -qq && apt-get install -y -qq postgresql-common && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y && apt-get install -y -qq postgresql-client-17) >/dev/null 2>&1 || (apt-get install -y -qq postgresql-client) >/dev/null 2>&1 || fail "could not install postgresql-client with apt"
  fi
${
  t.withPostgres
    ? `  if ! command -v pg_ctlcluster >/dev/null 2>&1 || [ -z "$(ls /etc/postgresql 2>/dev/null)" ]; then
    step "installing postgresql"
    (apt-get update -qq && apt-get install -y -qq postgresql) >/dev/null 2>&1 || fail "could not install postgresql with apt"
  fi
  systemctl enable --now postgresql >/dev/null 2>&1
  if [ ! -s "$DIR/shared/database.env" ]; then
    pw=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \\n' | head -c 32)
    su postgres -c "psql -v ON_ERROR_STOP=1 -q -c \\"CREATE ROLE ${user} LOGIN PASSWORD '$pw'\\"" >/dev/null 2>&1 || su postgres -c "psql -v ON_ERROR_STOP=1 -q -c \\"ALTER ROLE ${user} PASSWORD '$pw'\\"" >/dev/null || fail "could not create the database user ${user}"
    su postgres -c "createdb -O ${user} ${user}" >/dev/null 2>&1 || true
    ( umask 077; echo "DATABASE_URL=postgres://${user}:$pw@127.0.0.1:5432/${user}" > "$DIR/shared/database.env" )
  fi
  step "postgres on this server: database ${user}, DATABASE_URL in shared/database.env (mode 600)"
`
    : ''
}fi
`
}

/** After the upload: install dependencies in the new release. Prints the release that is live now. */
export function releaseScript(t, id) {
  return `${preamble(t)}
[ -n "$BUN" ] || fail "bun is missing on the target; run crmrails ship init again"
echo "@@prev@@$(release_of)"
cd "$DIR/releases/${id}" || fail "release folder missing"
"$BUN" install --production --frozen-lockfile >"$DIR/shared/install.log" 2>&1 || { tail -n 20 "$DIR/shared/install.log"; fail "bun install failed in the new release (log: shared/install.log)"; }
echo "@@ok@@"
`
}

/** A copy of the live database before the switch, so a failed deploy can put the data back. */
export function backupBeforeScript(t, id) {
  if (t.db === 'postgres') {
    return `${preamble(t)}
need_pg
pg_save "$(db_url)" "$DIR/backups/pre-${id}.dump" || fail "could not back up the database (pg_dump); is DATABASE_URL right and is the server up?"
echo "@@predb@@backups/pre-${id}.dump"
offsite "$DIR/backups/pre-${id}.dump" "$DIR/releases/${id}"
echo "@@ok@@"
`
  }
  return `${preamble(t)}
if [ -f "$DIR/shared/data.db" ]; then
  db_copy "$DIR/shared/data.db" "$DIR/backups/pre-${id}.db" || fail "could not back up the database"
  echo "@@predb@@backups/pre-${id}.db"
  offsite "$DIR/backups/pre-${id}.db" "$DIR/releases/${id}"
fi
echo "@@ok@@"
`
}

/** Point current at the release, tell the service which release it runs, restart. Migrations run on start. */
export function switchScript(t, id) {
  return `${preamble(t)}
ln -sfn "$DIR/releases/${id}" "$DIR/current" || fail "cannot switch current"
echo "CRMRAILS_RELEASE=${id}" > "$DIR/shared/release.env"
echo "${id} $(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/shared/live-since"
svc restart || fail "the service did not restart"
echo "@@ok@@"
`
}

/**
 * Wait up to 30 s for the release to answer /api/health (the release id proves it is the new process),
 * then report the health JSON, GET / and the number of migrations in the release's journal.
 * Gives up early when the process is gone (it crashed on start, e.g. a migration failed).
 */
export function healthScript(t, id, { seconds = 30 } = {}) {
  return `${preamble(t)}
want='"release":"${id}"'
out=''
i=0
dead=0
while [ $i -lt ${seconds} ]; do
  out=$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)
  case "$out" in *"$want"*) break ;; esac
  if svc_alive; then dead=0; else dead=$((dead+1)); [ $dead -ge 3 ] && break; fi
  sleep 1
  i=$((i+1))
done
echo "@@health@@$out"
echo "@@root@@$(curl -sS -o /dev/null --max-time 5 -w '%{http_code} %{content_type}' "http://127.0.0.1:$PORT/" 2>/dev/null || true)"
n=0
journal="$DIR/releases/${id}/drizzle/meta/_journal.json"
[ -f "$journal" ] && n=$(grep -o '"tag"' "$journal" | wc -l | tr -d ' ')
echo "@@journal@@$n"
if [ -n "$DOMAIN" ]; then
  echo "@@public@@$(curl -fsS --max-time 10 "https://$DOMAIN/api/health" 2>&1 | head -c 300)"
fi
echo "@@ok@@"
`
}

/**
 * Put the previous release back after a failed deploy: stop, point current back, restore the
 * database copied before the deploy (if there was one), start, and remove the failed release.
 */
export function rollbackScript(t, failed, prev) {
  return `${preamble(t)}
echo "@@log@@"
log_tail
echo "@@endlog@@"
svc stop
if [ -n ${q(prev)} ]; then
  ln -sfn "$DIR/releases/${prev}" "$DIR/current" || fail "cannot switch current back"
  echo "CRMRAILS_RELEASE=${prev}" > "$DIR/shared/release.env"
  echo "${prev} $(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/shared/live-since"
${
  t.db === 'postgres'
    ? `  if [ -f "$DIR/backups/pre-${failed}.dump" ]; then
    pg_put "$(db_url)" "$DIR/backups/pre-${failed}.dump" || fail "could not restore the database from backups/pre-${failed}.dump"
    echo "@@restored@@backups/pre-${failed}.dump"
  fi`
    : `  if [ -f "$DIR/backups/pre-${failed}.db" ]; then
    rm -f "$DIR/shared/data.db-wal" "$DIR/shared/data.db-shm"
    cp "$DIR/backups/pre-${failed}.db" "$DIR/shared/data.db.restore" && mv "$DIR/shared/data.db.restore" "$DIR/shared/data.db" || fail "could not restore the database from backups/pre-${failed}.db"
    echo "@@restored@@backups/pre-${failed}.db"
  fi`
}
  svc start || fail "the previous release did not start"
fi
rm -rf "$DIR/releases/${failed}"
echo "@@ok@@"
`
}

/** Manual rollback to the release before the current one; with data, also the database copied before the current deploy. */
export function manualRollbackScript(t, { data = false, stamp }) {
  return `${preamble(t)}
cur=$(release_of)
[ -n "$cur" ] || fail "nothing is deployed yet"
prev=$(ls -1 "$DIR/releases" | sort | awk -v c="$cur" '$0 < c' | tail -n 1)
[ -n "$prev" ] || fail "there is no release before $cur to go back to"
${data && t.db === 'postgres' ? `need_pg
[ -f "$DIR/backups/pre-$cur.dump" ] || fail "backups/pre-$cur.dump is missing: the data from before $cur was not saved"
pg_save "$(db_url)" "$DIR/backups/replaced-${stamp}.dump" || fail "could not save the current database first"
echo "@@saved@@backups/replaced-${stamp}.dump"` : ''}${data && t.db !== 'postgres' ? `[ -f "$DIR/backups/pre-$cur.db" ] || fail "backups/pre-$cur.db is missing: the data from before $cur was not saved (first deploy?)"
db_copy "$DIR/shared/data.db" "$DIR/backups/replaced-${stamp}.db" || fail "could not save the current database first"
echo "@@saved@@backups/replaced-${stamp}.db"` : ''}
svc stop
ln -sfn "$DIR/releases/$prev" "$DIR/current" || fail "cannot switch current back"
echo "CRMRAILS_RELEASE=$prev" > "$DIR/shared/release.env"
echo "$prev $(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$DIR/shared/live-since"
${data && t.db === 'postgres' ? `pg_put "$(db_url)" "$DIR/backups/pre-$cur.dump" || fail "could not restore the database"
echo "@@restored@@backups/pre-$cur.dump"` : ''}${data && t.db !== 'postgres' ? `rm -f "$DIR/shared/data.db-wal" "$DIR/shared/data.db-shm"
cp "$DIR/backups/pre-$cur.db" "$DIR/shared/data.db.restore" && mv "$DIR/shared/data.db.restore" "$DIR/shared/data.db" || fail "could not restore the database"
echo "@@restored@@backups/pre-$cur.db"` : ''}
svc start || fail "the previous release did not start"
rm -rf "$DIR/releases/$cur"
echo "@@from@@$cur"
echo "@@to@@$prev"
echo "@@ok@@"
`
}

/** Keep the newest releases (never the live one) and their pre-deploy database copies. */
export function pruneScript(t) {
  return `${preamble(t)}
cur=$(release_of)
cd "$DIR/releases" || exit 0
n=$(ls -1 | wc -l | tr -d ' ')
if [ "$n" -gt ${KEEP_RELEASES} ]; then
  ls -1 | sort | head -n $((n - ${KEEP_RELEASES})) | while IFS= read -r r; do
    [ "$r" = "$cur" ] && continue
    rm -rf "$DIR/releases/$r"
    echo "@@pruned@@$r"
  done
fi
for f in "$DIR"/backups/pre-*.db "$DIR"/backups/pre-*.dump; do
  [ -f "$f" ] || continue
  r=\${f##*/pre-}; r=\${r%.db}; r=\${r%.dump}
  [ -d "$DIR/releases/$r" ] || rm -f "$f"
done
echo "@@ok@@"
`
}

/** Run deploy/backup.ts of the live release now; print the newest backups. */
export function backupNowScript(t) {
  return `${preamble(t)}
[ -f "$DIR/current/deploy/backup.ts" ] || fail "the live release has no deploy/backup.ts; ship first"
${t.db === 'postgres' ? 'need_pg\n' : ''}cd "$DIR" || fail "no $DIR"
out=$( (app_env; ${t.db === 'postgres' ? 'export DATABASE_URL="$(db_url)"; ' : ''}"$BUN" "$DIR/current/deploy/backup.ts") 2>&1) || fail "backup.ts failed: $(last_error "$out")"
echo "$out" | sed -n 's/^offsite: /@@offsite@@/p'
echo "@@db@@$(ls -1 "$DIR"/backups/db-*.${t.db === 'postgres' ? 'dump' : 'db'} 2>/dev/null | sort | tail -n 1)"
echo "@@uploads@@$(ls -1 "$DIR"/backups/uploads-*.tgz 2>/dev/null | sort | tail -n 1)"
echo "@@ok@@"
`
}

/**
 * Put a backup back (deploy/restore.ts of the live release): it is fetched from the bucket unless it is in backups/; the
 * service is stopped while the database or the uploads are replaced (the replaced copy is kept in backups/), then started.
 */
export function restoreScript(t, name, { force = false } = {}) {
  return `${preamble(t)}
[ -f "$DIR/current/deploy/restore.ts" ] || fail "the live release has no deploy/restore.ts: ship once, then restore"
echo "@@release@@$(release_of)"
${t.db === 'postgres' ? 'need_pg\n' : ''}cd "$DIR" || fail "no $DIR"
svc stop
out=$( (app_env; ${t.db === 'postgres' ? 'export DATABASE_URL="$(db_url)"; ' : ''}"$BUN" "$DIR/current/deploy/restore.ts" ${q(name)}${force ? ' --force' : ''}) 2>&1)
code=$?
svc start || fail "the app did not start again after the restore"
[ $code -eq 0 ] || fail "$(last_error "$out")"
echo "@@restored@@$(echo "$out" | tail -n 1)"
echo "@@ok@@"
`
}

/**
 * Current and previous release, health, newest backups (on the target's disk; with BACKUP_S3_BUCKET in shared/.env also
 * the bucket's, from deploy/restore.ts --list of the live release), the problems recorded since the current release went live.
 */
export function statusScript(t) {
  return `${preamble(t)}
cur=$(release_of)
echo "@@current@@$cur"
echo "@@previous@@$(ls -1 "$DIR/releases" 2>/dev/null | sort | awk -v c="$cur" '$0 < c' | tail -n 1)"
echo "@@running@@$(svc_alive && echo yes || echo no)"
echo "@@health@@$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/api/health" 2>/dev/null || true)"
ls -1t "$DIR/backups" 2>/dev/null | head -n 5 | while IFS= read -r f; do echo "@@backup@@$f"; done
if grep -q '^BACKUP_S3_BUCKET=.' "$DIR/shared/.env" 2>/dev/null && [ -f "$DIR/current/deploy/restore.ts" ]; then
  o=$( (app_env; ${t.db === 'postgres' ? 'export DATABASE_URL="$(db_url)"; ' : ''}cd "$DIR" && "$BUN" "$DIR/current/deploy/restore.ts" --list) 2>&1)
  json=$(printf '%s\n' "$o" | grep '^{' | tail -n 1)
  if [ -n "$json" ]; then printf '@@bucket@@%s\n' "$json"; else echo "@@bucketfail@@$(last_error "$o")"; fi
fi
# since the current release went live: the time it was switched to (a rollback too), else its own id
since="$cur"
live=$(cat "$DIR/shared/live-since" 2>/dev/null || true)
[ -n "$cur" ] && [ "\${live%% *}" = "$cur" ] && since="\${live#* }"
if [ -n "$cur" ] && [ -f "$DIR/current/deploy/errors.ts" ]; then
  # printf, not echo: echo would turn the \\n inside the JSON into line breaks
  printf '@@problems@@%s\\n' "$( (app_env; cd "$DIR/current" && "$BUN" deploy/errors.ts --since "$since") 2>/dev/null | grep '^{' | tail -n 1)"
fi
echo "@@ok@@"
`
}

/**
 * The app's error log, read by deploy/errors.ts of a release (default: the live one) with the app's settings; prints one
 * JSON line as @@errors@@. args are deploy/errors.ts options (--since, --all, --settle).
 */
export function errorsScript(t, args = [], { release = null } = {}) {
  const dir = release ? `$DIR/releases/${release}` : '$DIR/current'
  return `${preamble(t)}
[ -d "${dir}" ] || fail "nothing is deployed on this target yet"
[ -f "${dir}/deploy/errors.ts" ] || fail "the release has no deploy/errors.ts: it was made before crmrails 0.10 (ship it again)"
[ -n "$BUN" ] || fail "bun is missing on the target"
out=$( (app_env; export CRMRAILS_RELEASE="$(release_of)"; cd "${dir}" && "$BUN" deploy/errors.ts ${args.map(q).join(' ')}) 2>&1)
json=$(printf '%s\\n' "$out" | grep '^{' | tail -n 1)
[ -n "$json" ] || fail "deploy/errors.ts failed: $(last_error "$out")"
# printf, not echo: echo would turn the \\n inside the JSON into line breaks
printf '@@errors@@%s\\n' "$json"
echo "@@ok@@"
`
}

/** Parse the @@key@@value lines a script printed. Keys that repeat become arrays. */
export function parseOutput(text) {
  const out = { lines: [] }
  let inLog = false
  const log = []
  for (const line of text.split('\n')) {
    if (line === '@@log@@') {
      inLog = true
      continue
    }
    if (line === '@@endlog@@') {
      inLog = false
      continue
    }
    if (inLog) {
      log.push(line)
      continue
    }
    const m = line.match(/^@@(\w+)@@(.*)$/)
    if (!m) {
      if (line.trim()) out.lines.push(line)
      continue
    }
    const [, k, v] = m
    if (k === 'step' || k === 'pruned' || k === 'backup') (out[k] ??= []).push(v)
    else out[k] = v
  }
  if (log.length) out.log = log.filter((l) => l !== '')
  return out
}
