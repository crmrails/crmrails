# crmrails.com: generated from the repository by site/build.mjs, served by nginx.
# Build from the repository root (the generator reads README.md, llms.txt, CHANGELOG.md, BACKLOG.md,
# src/rules/topics, the CLI's help and the app template's icons for /ui-kit):
#   docker build -f site/Dockerfile -t crmrails-site .
#   docker run --rm -p 8080:80 crmrails-site      # http://localhost:8080
# Optional: --build-arg INDEXNOW_KEY=<32 hex> serves /<key>.txt for IndexNow (keep the key out of git).
FROM node:20-alpine AS build
WORKDIR /repo
COPY package.json README.md llms.txt CHANGELOG.md BACKLOG.md ./
COPY bin ./bin
COPY src ./src
COPY template/base/app/ui/icons.tsx ./template/base/app/ui/icons.tsx
COPY plugin ./plugin
COPY site ./site
ARG INDEXNOW_KEY=""
ARG SITE_UPDATED=""
RUN INDEXNOW_KEY="$INDEXNOW_KEY" SITE_UPDATED="$SITE_UPDATED" node site/build.mjs

FROM nginx:1.27-alpine
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/site/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK CMD wget -qO- http://127.0.0.1/healthz || exit 1
