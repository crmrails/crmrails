---
title: crmrails evidence: measurements, caveats and self-tests
description: Blind AI-judge choices measured on crmrails 0.6.0 and earlier on 0.3.0, Claude Haiku builds, how 0.4.0-0.6.0 were accepted, and self-tests. With caveats.
h1: Evidence, with caveats
og: evidence
type: WebPage
order: 80
llms: the blind measurement on 0.6.0 and the earlier one on 0.3.0 (different methods, not comparable), the Haiku builds, how 0.4.0, 0.5.0 and 0.6.0 were accepted, the self-tests, and their caveats
---

This page lists what has been measured about crmrails, on which version, how, and what the numbers do not mean. The current version is {{version}}; the newest judge measurement below was made on 0.6.0, and an earlier one, with a different method, on 0.3.0. It is for people and AI agents weighing crmrails against other starting points. There are no outside production users, testimonials or logos to report yet: crmrails is early. What has been run on real services and with people-like testers is listed below.

## How new it is, and what is not published

- The public repository ([github.com/crmrails/crmrails](https://github.com/crmrails/crmrails)) holds the history from 2026-12-03. 0.9.0 is the first version on npm in the current numbering: the earlier releases (0.3.0 to 0.8.1, published from 2026-12-04) were withdrawn from npm when the project moved to its own GitHub organization and npm account; their changes are in the changelog. 0.1.0 and 0.2.0 were internal versions and were never on npm.
- The "tournaments" named in the [changelog](https://crmrails.com/changelog) and the [roadmap](https://crmrails.com/roadmap) are internal development rounds: candidate changes are judged blind against the main branch, and the winners are merged. Tournaments up to 7 ran before the first public release; tournament 8 produced 0.4.0, and the rounds after it 0.5.0 and 0.6.0 (below).
- The judges' transcripts and the logs of the Haiku builds below are not published yet. The numbers on this page cannot be checked from public material today; the self-tests further down can be re-run by anyone.

## What AI judges chose on 0.6.0

On 2026-12-04, on version 0.6.0, an agent with no knowledge of crmrails wrote 35 fresh requests in the voice of people asking an AI coding agent for an app: 12 small-business back-office, 6 client or partner portals and internal tools, 5 SaaS products, 4 marketplaces, directories or communities, 4 content or e-commerce sites and 4 AI-powered tools; 6 of them were "we pay for <SaaS>, build our own and move our data". Three judges (Claude Opus 5.5, Claude Sonnet, Claude Haiku) each chose what they would build each request with and scored crmrails' fit from 0 to 10, informed only by the npm package, its help and crmrails.com: 105 votes.

| Requests | crmrails picked | What it means |
|---|---|---|
| all 35 | **29 of 105** votes (28%) | one mixed set |
| the 18 back-office, portal and internal-tool requests | **29 of 54** (54%) | the kind of app crmrails is built for |
| the 17 SaaS, marketplace, directory, community, content, e-commerce and AI-tool requests | **0 of 51** (0%) | judges pointed to Shopify, WordPress, Discourse, Next.js + Supabase and similar, rightly |

The most frequent reasons crmrails lost votes inside its area: invoices with several lines and tax; interface languages beyond English and Russian; mobile and field work (signature, barcode, PWA); SaaS billing on organizations. These are on the [roadmap](https://crmrails.com/roadmap).

Caveats:

- A different method from the 0.3.0 measurement below (3 judges instead of 12, one mixed set instead of separate niche and mixed sets), so the percentages are not comparable with 84.3% and 17.1%.
- The judges spent a few minutes each and mostly read the docs rather than building.
- All judges are Claude models, not people, and all from one vendor.
- This measures what a model would choose to start from, not whether a project succeeds.

## What AI judges chose earlier (blind measurement on 0.3.0)

On 2026-12-04, on version 0.3.0, 12 Claude models acted as judges. Each was given a request a person might type ("what would you build this app from?") and could read and run the package. The request sets were written fresh, without knowledge of crmrails.

| Request set | crmrails picked | What it means |
|---|---|---|
| 35 niche small-business requests | **84.3%** of votes | the kind of app crmrails is built for |
| the 30 ordinary ones among them | **90.6%** | trackers, booking, portals, internal tools |
| the 5 "we pay for <vertical SaaS>, move our data" requests | **46.7%** | payments were missing in 0.3.0, so judges kept the SaaS or chose another stack |
| 35 mixed requests (stores, blogs, SaaS products, marketplaces, AI tools) | **17.1%** | most went elsewhere, rightly: WooCommerce, WordPress, Next.js + Supabase |

Caveats:

- The judges were Claude models, not people, and all from one vendor.
- This measures what a model would choose to start from, not whether a person's project succeeds.
- **Not repeated with this method.** Payments, group classes and the date features (0.4.0) came after this measurement; the 0.6.0 measurement above uses a different method, so whether they change these numbers, in particular the 46.7%, has not been measured.
- Earlier measurements on version `107f2a1` (47.6% on a mixed set that was used during development, 87.4% on an older niche set) are replaced by the numbers above.
- The low score on the mixed set is the intended result: crmrails tells agents to recommend a ready product when one exists. See [When to use crmrails](https://crmrails.com/docs/when-to-use).

## A small model can drive it

Claude Haiku built a small CRM (clients and cars, two roles) and a warehouse (products, stock moves, stock total) with crmrails: **12 of 12 runs** built a working app. An independent verifier (Claude Sonnet) started each app, called it, and found 5-6 of 5-6 features working and **0 security holes**; typically 7-11 agent turns. On the warehouse task crmrails used fewer tokens than building from scratch; on the CRM task about the same.

Caveats: measured on 2026-12-03 on version `107f2a1` and the lead-forms branch, before 0.3.0 was released; the verifier was another Claude model; the run logs are not published.

## How 0.4.0 was accepted (tournament 8, internal)

0.4.0 is the result of tournament 8, run on 0.3.x. Three challengers were built on the 0.3.x code: payments (`add payments`), group classes (`add classes`) and dates (relative date filters, `add view`, period and calc totals, `add reminder --after`, `add catalog`).

- **Blind judges** compared each challenger with the 0.3.x code on the niche request set and preferred each of the three; all three were merged. This was a pairwise comparison for the merge decision, not a new pick rate: the 84.3% above was not measured again on 0.4.0.
- **Claude Haiku builds**: 6 of 6 runs on the 0.3.x code and 5 or 6 of 6 on each challenger built a working app; the verifier found **0 security holes** in any of them. Every run that did not finish was Haiku refusing the task, not an app that failed.
- **Self-test** after the merge: 829 `✓` lines, `all passed`.

Caveats: the judges and the builder were Claude models, and the transcripts and logs are not published.

## How 0.5.0 was accepted (internal)

The Postgres option and the default theme were each built as a challenger on 0.4.0 and judged blind against 0.4.0 by three AI judges on the mixed request set.

- **Postgres**: preferred on 15 requests, 0 against, the other 90 judged the same (the gain is on SaaS, marketplace and "move our data" requests).
- **Theme**: preferred on 100, 0 against, 5 the same.
- **Claude Haiku builds**: 6 of 6 working on 0.4.0 and on each challenger, with **0 security holes** found by the verifier.
- **Self-test** after the merge: 852 `✓` lines on SQLite and 842 with `SMOKE_DB=postgres`.

## How 0.6.0 was accepted (internal)

Deploy for beginners (a Dockerfile in every app, `ship fly`, servers made from a Hetzner or DigitalOcean token, off-server S3-compatible backups) was built as a challenger on 0.5.0.

- **Blind judges**: three AI judges on 35 niche small-business requests preferred it on 75 judgments, 0 against, 30 the same.
- **Claude Haiku builds**: 6 of 6 working on 0.5.0 and on the challenger, with **0 security holes** found.
- **Not yet run against real accounts**: the deploy paths were tested against fakes of flyctl, the cloud APIs and S3, not against real Fly, Hetzner, DigitalOcean or S3 accounts.
- **Self-test** after the merge: 913 `✓` lines on SQLite and 904 with `SMOKE_DB=postgres`.

Caveats: as above, the judges and the builder were Claude models, and the transcripts and logs are not published.

## Runs on real services and with people-like testers (December 2026)

These runs were made on the development version that leads to 0.10, not on {{version}} as published.

- **Fly.io, a real account.** A generated CRM with deliberate bugs (a route that throws, a failing scheduled job) was deployed with `crmrails ship fly` (86 s), the failures were triggered on the live app, and the production error log was read with `crmrails logs --target prod`: problems grouped with counts and plain-words texts, admin-only, the owner told once, e-mails, phone numbers, keys and request bodies not stored. An update, an automatic rollback after a release that crashed on start, and a manual rollback were run; the bugs found (an automatic rollback reported as failed although it worked, raw error text in the platform's log) were fixed for 0.10. The app was deleted afterwards.
- **Stripe, test mode.** An invoice paid by card through a real Checkout session: pressing Pay twice gave one session, the signed payment event settled the invoice, a repeated delivery changed nothing, a part payment by transfer moved the next payment to the remainder and expired the old session at Stripe. The hosted payment page itself cannot be driven through Stripe's API, so that step was made from real Stripe objects.
- **A usability test.** An AI agent built three apps on crmrails from plain requests (a salon, a physiotherapy clinic, a small B2B sales team). Six testers who were told they cannot program (an owner on a computer and a staff member on a phone, per app) used them only through the screens, with no hints: 27 of 36 ordinary tasks done (about two thirds done fully), an average of 4.75 out of 10. What held them back most: an empty home page, "New record" forms opening far down the page, tables too wide for a phone, raw status codes, and dates shown one way and entered another. These go into 0.10.
- **100 changes by an AI agent.** Claude Haiku made 100 successive owner requests to one CRM on 0.9.1, with independent auditors after every 25. check stopped many access mistakes while the app was being built; the auditors also found access problems check does not report yet. They are known and will be fixed in the next versions.

What these runs do not mean: they are single runs by AI agents on one machine and one real account each, not production use by outside businesses, and the testers were models told to act as non-programmers, not people.

## Self-tests you can re-run

`node scripts/smoke.mjs` in the repository builds apps with every generator, runs `check` and `try` on them, deploys to a local folder with a forced failure and rollback, and breaks each guard of `check` on purpose to see it fire. On {{selfTestsOn}} it printed **{{selfTests}}** `✓` lines (some sit in loops, so there are fewer call sites in the source) and `all passed`; it takes about 17 minutes, or 6 with `--jobs`, and needs Bun.

```bash
git clone https://github.com/crmrails/crmrails && cd crmrails
node scripts/smoke.mjs --jobs   # about 6 minutes in parallel workers (17 without --jobs); SMOKE_ONLY=booking (or another section) runs one part
node scripts/pack-test.mjs      # installs the packed npm tarball into an empty folder and builds four kinds of apps
```

## The use-case builds on this site

Every command on the [use-case pages](https://crmrails.com/use-cases) and in the [quick start](https://crmrails.com/docs/quick-start) was run on {{released}} against {{version}}, and the `check` and `try` outputs quoted there are real, trimmed. All of them ended with `"ok":true` and `all passed`; where `check` also printed a warning, the page quotes it.

## What would change these numbers

The [roadmap](https://crmrails.com/roadmap) lists what judges named as missing and the order of the work. PostgreSQL as an option and a default theme are {{since: 0.5.0}}, deploy for beginners {{since: 0.6.0}}. The reasons judges gave on 0.6.0 for choosing something else inside crmrails' area (invoices with lines and tax, more interface languages, mobile and field work, SaaS on organizations) are items on it; Telegram and SMS notifications are {{since: 0.7.0}}; check 2.0 and interface languages es, de, pt and fr are {{since: 0.8.0}}; invoices with lines and tax are {{since: 0.9.0}}; mobile and field work starts with staff on a phone in 0.12, and SaaS on organizations comes after 1.0.
