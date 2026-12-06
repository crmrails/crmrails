# The app in a container, for any host that runs Docker with a persistent volume (Fly.io, Coolify, Render, a VPS):
# one instance, every piece of data on the volume at /data, the reminders and jobs inside the app's process.
# The database: DATABASE_URL=postgres://… from the host's secrets; without it PGlite keeps it in /data/data.pglite.
# crmrails ship fly builds it on Fly; crmrails try builds it here when Docker is installed (crmrails help deploy).
FROM oven/bun:1-slim
# pg_dump and pg_restore for backups, as new as the database server (the PostgreSQL project's packages)
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends postgresql-common ca-certificates >/dev/null \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y >/dev/null \
  && apt-get install -y -qq --no-install-recommends postgresql-client-17 >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DATA_DIR=/data DATABASE_URL=pglite:/data/data.pglite UPLOADS_DIR=/data/uploads BACKUP_DIR=/data/backups
# Hosts like Render, Railway and Coolify pass every visitor through their proxy on a private address: X-Forwarded-For
# from those addresses names the visitor (rate limits count each one). On Fly the app reads Fly-Client-IP. A container
# exposed straight on a public port (docker run -p, no proxy) gets -e TRUST_PROXY= (empty): crmrails help deploy.
ENV TRUST_PROXY=10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY . .
RUN mkdir -p /data && chown bun:bun /data
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["bun", "deploy/health.ts", "--quiet"]
ENTRYPOINT ["sh", "/app/deploy/entrypoint.sh"]
CMD ["bun", "deploy/start.ts"]
