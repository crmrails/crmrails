# Trigger evals for the `crmrails` skill

Does the description in `../skills/crmrails/SKILL.md` make an agent load the skill for a request for a business app, and leave it alone otherwise?

- `trigger-eval.json`: 72 requests in the format of the `skill-creator` skill (`{ "query", "should_trigger" }`), 36 that should load the skill and 36 that should not. English, Spanish, German, French, Portuguese and Russian; casual and formal. The positives cover CRMs, booking, classes, inventory, rentals, memberships, portals for clients, dealers, tenants and franchisees, internal tools and leaving a vertical SaaS (Booksy, Pipedrive, Mindbody, Jobber, HubSpot). The negatives are near misses: shops with carts, marketplaces, a blog, landing pages, native mobile apps, a SaaS with Stripe Billing, a SaaS boilerplate, AI media pipelines, games, and work in an existing Django, Laravel, Next.js or Supabase codebase; a few share words with the positives (a CRM pitch deck, choosing between HubSpot and Pipedrive, a booking screen in React Native).
- `trigger-results.json`: the decision per request for each version of the description, and the numbers below.

## Results (2026-12-05)

| Description | Recall | Precision | Wrong or doubtful |
|---|---|---|---|
| v0: the `/SKILL.md` map served for 0.8.1 | 1.00 | 0.86 (0.72 counting doubtful ones) | loads for a candle shop, a clothing shop, a tutor marketplace, an Airbnb clone, a podcast SaaS with Stripe Billing, a SaaS boilerplate; doubtful on 8 more |
| v1: first draft | 1.00 (0.97) | 1.00 (0.90) | doubtful: a food bank (only "small business" named), HubSpot vs Pipedrive, a CRM export script, Metabase dashboards, a social network |
| v2: + clinic, school, club, nonprofit, spreadsheets, rentals, fees; not dashboards over an existing database, one-off scripts | 1.00 | 1.00 (0.95) | doubtful: HubSpot vs Pipedrive, a social network |
| final: + not social networks | 1.00 | 1.00 (0.97) | doubtful: "help me choose between HubSpot and Pipedrive, we don't want to build anything" |

Numbers in brackets count a doubtful decision as a mistake.

**How these were obtained, and what they are worth.** The planned method was `skill-creator`'s `scripts/run_eval.py`: each request is sent to a fresh `claude -p` session that lists the skill among its others, three runs per request, and a request counts as triggered when that session calls the skill. Both Claude Code CLIs on the build machine refused with an expired login (401), and the session had no way to start fresh subagents, so the decisions above are one judgment run by the model that wrote the descriptions (Claude Opus 5.5), reading only the name and the description for each request. That is a weaker test than fresh runs: the judge knew which requests were meant to trigger, and it measures whether the description claims a request, not whether an agent decides to consult a skill at all. Claude consults skills mostly for work it cannot easily do alone, so a real agent may build a simple app without loading the skill; expect real recall to be lower than this table. What the table does show is the precision gain from v0 to the final text: v0 names no exclusions, so every app with users and forms matches it.

## Run it with fresh sessions

With a logged-in Claude Code (`claude auth login`) and the `skill-creator` skill (its folder holds `scripts/`), from an empty folder with its own `.claude/` (the script writes a temporary command file there and runs `claude -p` in it):

```bash
mkdir -p /tmp/crmrails-trigger/.claude && cd /tmp/crmrails-trigger
PYTHONPATH=<skill-creator folder> python3 -m scripts.run_eval \
  --eval-set <repo>/plugin/evals/trigger-eval.json --skill-path <repo>/plugin/skills/crmrails \
  --runs-per-query 3 --num-workers 4 --verbose
```

`--model <model id>` tests another model, a cheaper one for instance. `python3 -m scripts.run_loop … --model <model id> --max-iterations 5` also proposes better descriptions and scores them on 40% of the set it keeps aside.
