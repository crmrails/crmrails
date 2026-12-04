---
title: crmrails evidence: measurements, caveats and self-tests
description: Blind AI-judge choices measured on crmrails 0.3.0, Claude Haiku builds, how 0.4.0 was accepted, and self-tests you can re-run. With caveats.
h1: Evidence, with caveats
og: evidence
type: WebPage
order: 80
llms: the blind measurement (on 0.3.0, not re-measured on 0.4.0), the Haiku builds, how 0.4.0 was accepted, the self-tests, and their caveats
---

This page lists what has been measured about crmrails, on which version, how, and what the numbers do not mean. The current version is {{version}}; the main measurement below was made on 0.3.0 and has not been repeated on {{version}}. It is for people and AI agents weighing crmrails against other starting points. There are no user counts, production deployments, testimonials or logos to report: crmrails is early and has one maintainer.

## How new it is, and what is not published

- The public repository ([github.com/crmrails/crmrails](https://github.com/crmrails/crmrails)) was created on 2026-12-03 and the npm package on 2026-12-04. 0.3.0 is the first public release; 0.1.0 and 0.2.0 in the changelog were internal versions and were never on npm.
- The "tournaments" named in the [changelog](https://crmrails.com/changelog) and the [roadmap](https://crmrails.com/roadmap) are internal development rounds: candidate changes are judged blind against the main branch, and the winners are merged. Tournaments up to 7 ran before the first public release; tournament 8 produced 0.4.0 (below).
- The judges' transcripts and the logs of the Haiku builds below are not published yet. The numbers on this page cannot be checked from public material today; the self-tests further down can be re-run by anyone.

## What AI judges chose (blind measurement on 0.3.0)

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
- **Not re-measured on 0.4.0.** Payments, group classes and the date features came after this measurement; whether they change these numbers, in particular the 46.7%, has not been measured.
- Earlier measurements on version `107f2a1` (47.6% on a mixed set that was used during development, 87.4% on an older niche set) are replaced by the numbers above.
- The low score on the mixed set is the intended result: crmrails tells agents to recommend a ready product when one exists. See [When to use crmrails](https://crmrails.com/docs/when-to-use).

## A small model can drive it

Claude Haiku built a small CRM (clients and cars, two roles) and a warehouse (products, stock moves, stock total) with crmrails: **12 of 12 runs** built a working app. An independent verifier (Claude Sonnet) started each app, called it, and found 5-6 of 5-6 features working and **0 security holes**; typically 7-11 agent turns. On the warehouse task crmrails used fewer tokens than building from scratch; on the CRM task about the same.

Caveats: measured on 2026-12-03 on version `107f2a1` and the lead-forms branch, before 0.3.0 was released; the verifier was another Claude model; the run logs are not published.

## How 0.4.0 was accepted (tournament 8, internal)

0.4.0 is the result of tournament 8, run on 0.3.x. Three challengers were built on the 0.3.x code: payments (`add payments`), group classes (`add classes`) and dates (relative date filters, `add view`, period and calc totals, `add reminder --after`, `add catalog`).

- **Blind judges** compared each challenger with the 0.3.x code on the niche request set and preferred each of the three; all three were merged. This was a pairwise comparison for the merge decision, not a new pick rate: the 84.3% above was not measured again.
- **Claude Haiku builds**: 6 of 6 runs on the 0.3.x code and 5 or 6 of 6 on each challenger built a working app; the verifier found **0 security holes** in any of them. Every run that did not finish was Haiku refusing the task, not an app that failed.
- **Self-test** after the merge: {{selfTests}} `✓` lines, `all passed` (below).

Caveats: the judges and the builder were Claude models, and the transcripts and logs are not published.

## Self-tests you can re-run

`node scripts/smoke.mjs` in the repository builds apps with every generator, runs `check` and `try` on them, deploys to a local folder with a forced failure and rollback, and breaks each guard of `check` on purpose to see it fire. On {{selfTestsOn}} it printed **{{selfTests}}** `✓` lines (some sit in loops, so there are fewer call sites in the source) and `all passed`; it takes about 10 minutes and needs Bun.

```bash
git clone https://github.com/crmrails/crmrails && cd crmrails
node scripts/smoke.mjs          # about 10 minutes; SMOKE_ONLY=booking (or another section) runs one part
node scripts/pack-test.mjs      # installs the packed npm tarball into an empty folder and builds four kinds of apps
```

## The use-case builds on this site

Every command on the [use-case pages](https://crmrails.com/use-cases) and in the [quick start](https://crmrails.com/docs/quick-start) was run on {{released}} against {{version}}, and the `check` and `try` outputs quoted there are real, trimmed. All of them ended with `"ok":true` and `all passed`; where `check` also printed a warning, the page quotes it.

## What would change these numbers

The [roadmap](https://crmrails.com/roadmap) lists what judges named as missing and the order of the work after 0.4.0: PostgreSQL as an option and a default theme (both done for 0.5.0, {{since: 0.5.0}}), then deploy for beginners and data modeling.
