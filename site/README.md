# crmrails.com

The site is generated from this repository by `site/build.mjs` (Node 20+, built-ins only) into `site/dist/`, and served by nginx. Not part of the npm package.

```bash
node site/build.mjs                                   # writes site/dist/, checks every link, twin, title and description
docker build -f site/Dockerfile -t crmrails-site .    # from the repository root: builds the site, then nginx
docker run --rm -p 8080:80 crmrails-site              # http://localhost:8080
```

## Where the content comes from

| Page | Source |
|---|---|
| `/` | `site/home.mjs` (HTML and Markdown from one set of data) |
| `/docs/recipes/<topic>` | `src/rules/topics/<topic>.md`, the text of `crmrails help <topic>` |
| `/docs/cli` | the output of `node bin/crmrails.mjs help`, run at build time |
| `/docs/reference` | the package's `llms.txt` |
| `/docs/generators`, parts of `/docs/when-to-use`, `/docs/how-check-works`, `/docs/deploy`, `/docs/upgrading`, `/use-cases` | sections of `README.md`, included with `{{readme: <heading>}}` |
| `/changelog`, `/roadmap` | `CHANGELOG.md`, `BACKLOG.md` |
| `/ui-kit` | `site/ui-kit.mjs`: the components rendered with `frameworkCss()` of `src/lib/theme.mjs` (the app's `crmrails.css`), scoped to the previews and served as `/ui-kit/assets/crmrails.<hash>.css` with `site/assets/ui-kit.css`; accent presets from `accentFamily()` |
| everything else | `site/content/**/*.md` (front matter: `title` ≤ 60, `description` ≤ 155, `h1`, `llms`, `og`, `order`) |

Version and release date come from `package.json` and the matching `## <version> — <date>` line of `CHANGELOG.md`; the build fails if the README's definition line differs from the package description. `SELF_TESTS` at the top of `build.mjs` is the number of `✓` lines `node scripts/smoke.mjs` printed; update it with the README.

Outputs quoted on the use-case pages and the quick start were produced by running the commands on fresh apps with this version. When a generator's output changes, run them again and update the quotes.

## What the build writes

Every page twice (`page/index.html` and `page.md`), `/llms.txt`, `/llms-full.txt`, `/sitemap.xml`, `/sitemap.md`, `/robots.txt`, `/.well-known/ai-catalog.json`, `/SKILL.md`, `/site.webmanifest`, `/404.html`, the stylesheet under a content hash, the brand files (`site/brand/`) at the root and the Open Graph images (`site/og/`, rendered from `og.html` by `og/make.sh` with headless Chrome).

## nginx

`/page` is canonical; `/page/` and `/page/index.html` answer 301. `Accept: text/markdown` gets the `.md` twin at the same URL; HTML answers carry `Link: <….md>; rel="alternate"` and `Vary: Accept`, Markdown twins carry `Link: <page>; rel="canonical"`. `www.crmrails.com` answers 301 to the apex. On the server the `listen 80;` line is replaced by sed with the TLS listen line.

## IndexNow

`INDEXNOW_KEY=<32 hex>` (or `docker build --build-arg INDEXNOW_KEY=…`) adds `/<key>.txt`. After deploying such an image, `INDEXNOW_KEY=<same key> node site/indexnow.mjs` sends the sitemap URLs to IndexNow. Never commit the key. Off-site steps: `site/SEO.md`.
