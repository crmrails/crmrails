# Off-site steps for crmrails.com

What the site cannot do by itself. Each step is for the owner (accounts, DNS, publishing); values to paste are given exactly.

## 1. Cloudflare (before anything else)

- **Do not let Cloudflare rewrite robots.txt.** In the dashboard for crmrails.com, check *Security → Bots* (or *AI Crawl Control*): "Block AI bots" off, and "Manage your robots.txt" (managed robots.txt) off, so the site's own `/robots.txt` is served. Then `curl -s https://crmrails.com/robots.txt` must start with `# crmrails.com: open to search engines and AI agents.`
- **Keep `Vary: Accept` working.** The HTML and Markdown twins share URLs. Cloudflare caches HTML only with a cache rule; if you add one, add `Accept` to the cache key (or exclude `text/markdown` requests), otherwise one visitor may get the other's format. Check: `curl -sI -H 'Accept: text/markdown' https://crmrails.com/docs/quick-start` → `content-type: text/markdown`.
- **Always Use HTTPS** on (http → https is not done by nginx).
- **DNS:** a proxied record for `www` as well as the apex, so `https://www.crmrails.com/…` reaches nginx, which answers 301 to `https://crmrails.com/…`.
- **Crawler Hints** (*Caching → Configuration*): on. It sends IndexNow pings for changed pages from Cloudflare's side.

## 2. Google Search Console

1. https://search.google.com/search-console → Add property → **Domain** → `crmrails.com`.
2. Google shows a TXT record `google-site-verification=…`. In Cloudflare DNS add: Type `TXT`, Name `@`, Content: the value Google shows. Verify.
3. Sitemaps → submit `https://crmrails.com/sitemap.xml`.
4. URL inspection → `https://crmrails.com/` → Request indexing (also `/docs/quick-start`, `/use-cases/clinic-booking`).

## 3. Bing Webmaster Tools (also feeds Copilot and ChatGPT search)

1. https://www.bing.com/webmasters → Add site → Import from Google Search Console (fastest), or add `https://crmrails.com/` and verify with the DNS option: a CNAME or TXT record Bing shows, added in Cloudflare DNS.
2. Sitemaps → `https://crmrails.com/sitemap.xml`.
3. IndexNow: choose one key and keep it: `openssl rand -hex 16`. Build the image with `--build-arg INDEXNOW_KEY=<key>`, deploy, check `https://crmrails.com/<key>.txt` shows the key, then `INDEXNOW_KEY=<key> node site/indexnow.mjs` after each deploy (`--dry-run` first). Store the key next to the server secrets, not in git.

## 4. GitHub repository (crmrails/crmrails)

Settings → About (or `gh repo edit crmrails/crmrails …` with the values below):

- **Description:** `The web-app framework built for AI coding agents: business apps with an admin panel (CRMs, booking, inventory, client portals, internal tools) assembled from generators, with access rules probed by crmrails check and failed deploys rolled back.`
- **Website:** `https://crmrails.com`
- **Topics:** `crm` `admin-panel` `internal-tools` `ai-agents` `ai-coding-agents` `framework` `typescript` `bun` `hono` `drizzle` `react` `sqlite` `booking` `inventory` `client-portal` `code-generator` `llms-txt` `claude-code` `crud` `business-apps`

```bash
gh repo edit crmrails/crmrails \
  --homepage https://crmrails.com \
  --description "The web-app framework built for AI coding agents: business apps with an admin panel (CRMs, booking, inventory, client portals, internal tools) assembled from generators, with access rules probed by crmrails check and failed deploys rolled back." \
  --add-topic crm,admin-panel,internal-tools,ai-agents,ai-coding-agents,framework,typescript,bun,hono,drizzle,react,sqlite,booking,inventory,client-portal,code-generator,llms-txt,claude-code,crud,business-apps
```

## 5. npm

`package.json` now has `"homepage": "https://crmrails.com"` and the same description; npmjs.com shows them after the next publish (0.4.0). Nothing to do before that.

## 6. Context7 (documentation for coding agents)

Submit the repository at https://context7.com (Add library → GitHub URL `https://github.com/crmrails/crmrails`). It indexes README.md and the Markdown in the repo; the topics in `src/rules/topics/` are the most useful part. Check the result by asking an agent with the Context7 MCP server for "crmrails booking".

## 7. llms.txt directories

Submit `https://crmrails.com/llms.txt` to the public llms.txt directories (for example llmstxt.site and directory.llmstxt.cloud; follow each one's submission form).

## 8. Show HN and lists

- **Show HN** (https://news.ycombinator.com/submit), on a weekday morning US time, when you can answer comments for a few hours:
  - Title: `Show HN: crmrails – a web-app framework built for AI coding agents`
  - URL: `https://crmrails.com`
  - First comment: what it is (generators + `crmrails check`, which calls every route as another user), what it is not (SQLite on one server, no payments yet, version 0.3, one maintainer), and the evidence page with its caveats. No vote requests.
- **Awesome lists:** open a pull request that follows each list's contribution rules, one line each, e.g. `[crmrails](https://crmrails.com) - Framework for AI coding agents: business apps from generators, access rules probed by a check command.` Candidates: lists for Bun, Hono, Claude Code and AI coding agents. Read each list's rules first; some ask for a minimum age or star count.

## 9. After every release

1. `node site/build.mjs` and `docker build -f site/Dockerfile …`; deploy.
2. `INDEXNOW_KEY=<key> node site/indexnow.mjs`.
3. In Search Console, resubmit the sitemap only if pages were added.
