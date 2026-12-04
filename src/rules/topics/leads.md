# Leads from the website: forms, forms on other sites, webhooks

Apps without organizations only (`--tenants` apps keep the plain `add form`).

## A form

- `bunx crmrails add form contacts name phone email --path contact-us --title "Contact us" [--also deals] [--assign round-robin]` — a public page `/#/contact-us` and `POST /api/forms/contact-us`: rate limit (5 per 10 min per IP), hidden `website` field (a bot gets `{ ok: true }`, nothing is stored), answers `{ ok }` only.
- Every request keeps where the visitor came from in `lead_sources`: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, referrer, page, and which form or webhook (`via`). The record's page gets a Source tab; `GET /api/lead-sources/<table>/<id>` answers only someone who may see the record.
- Who gets it: `LEAD_RULES` in `app/api/_leads.ts` first (`{ when: { utm_source: 'yandex' }, to: 'anna@firm.ru' }`, `{ entity: 'contacts', when: { city: ['Москва', 'Moscow'] }, to: 'boris@firm.ru' }`: keys are fields of the record or of the source; `to` is a user's e-mail), then `FORM_ASSIGN` in `.env`: `first-admin` or `round-robin` (the manager with the fewest rows of that table). The person gets an e-mail through `sendMail` with a link to the record; `LEAD_NOTIFY=off` stops them. Set `APP_URL` so the link points at the app.
- The code is `save<Form>()` in `app/api/form-<path>.ts`; put business rules there, both the page and the form on other sites go through it.

## The same form on another site (Tilda, WordPress, Wix, a landing page)

- `bunx crmrails add embed contact-us --allow mysite.com,other.ru` prints two one-line snippets; the user pastes one into an HTML or embed-code block of their page:
  - `<script src="https://<app>/api/embed/contact-us/form.js" async></script>` draws the form where the tag is and sends UTM from the page's address, the referrer and the page;
  - `<iframe src="https://<app>/api/embed/contact-us/frame" ...></iframe>` for builders that take no scripts; the frame learns only the parent site's origin (its referrer), not the page's UTM.
- `--allow`: a bare host allows `https://host` and `https://www.host`; a full origin (`http://localhost:8080`) only itself. The list is `ORIGINS` in `app/api/embed-<path>.ts` (running `add embed` again rewrites only that line); `EMBED_ORIGINS` in `.env` adds full origins for every form (a staging site). A post from any other site, or without an `Origin`, gets 403; the frame may be shown only on those sites (`frame-ancestors`). Wildcards are refused by the command and by `check`.
- Forms with a list to pick from (`master:ref:masters`) cannot be embedded yet.

## A webhook from a form builder (Tilda, Marquiz, Google Forms, Yandex Forms, any JSON or form POST)

- `bunx crmrails add hook tilda --to contacts [--assign first-admin]` writes `app/api/hook-tilda.ts`, its test, `imports/tilda.json` (the mapping), and a random `HOOK_TILDA_SECRET` in `.env` (and in `.env.production` when it exists, a different one). The URL to paste into the builder: `https://<app>/api/hooks/tilda/<HOOK_TILDA_SECRET>`. Never print or commit the secret; the user copies it from `.env.production`.
- Body: JSON, form-encoded or multipart. A wrong secret: 404. Rate limit: 60 per minute per IP, before the secret is checked. The answer is `{ ok: true }` (or 400 with what is wrong with the delivery itself; a database refusal says only "see the log").
- Repeats: a delivery with the same `id` (path in the mapping, e.g. Tilda's `tranid`) or, without an `id`, the same body within `hook.windowSec` (default a day) is stored once.
- `/#/hook-log` (admins): the last deliveries with status stored, duplicate, skipped or rejected, the reason, and the body. After the first real delivery, open it and fix the paths in the mapping from the body shown there.
- Owner, e-mail and lead source: as for forms. UTM: the delivery's top-level `utm_source` … `page` keys, or `"leadSource"` in the mapping.

The mapping is an import config (`crmrails help import`) with `"hook"` instead of `baseUrl`/`file`, one table, the same `fields` (paths, `transform`, `map`, `template`, `default`) read by the same code (`app/api/_mapping.ts`). Not taken: `ref`, owner mappings, pagination. `check` holds it to the import rules.

    {
      "source": "tilda",
      "hook": { "secretEnv": "HOOK_TILDA_SECRET", "windowSec": 86400, "skip": { "test": "test" } },
      "entities": {
        "contacts": {
          "id": "tranid",
          "fields": { "name": "Name", "email": { "path": "Email", "transform": ["trim", "lower"] }, "phone": { "path": "Phone", "transform": "digits" } }
        }
      }
    }

`"skip"`: a delivery whose paths all have these values is answered ok and not stored (a builder's test ping).

Examples, written from the services' public docs and not tested against live accounts; check every path in `/#/hook-log`:
- Tilda (form-encoded): fields by the variable names set in the form (`Name`, `Email`, `Phone` by default), `tranid` as `id`, UTM at the top level when the form sends them; the test request on connecting is `test=test` (`"skip"` above).
- Marquiz (JSON): `"name": "contacts.name"`, `"phone": "contacts.phone"`, `"email": "contacts.email"`; `"leadSource": { "utm_source": "extra.utm.source", "utm_medium": "extra.utm.medium", "utm_campaign": "extra.utm.campaign", "page": "extra.href", "referrer": "extra.referrer" }`.
- Google Forms: in the form, Extensions → Apps Script, add the code below and a trigger "On form submit"; map `"name": "answers.Your name"` (question titles):

      function onSubmit(e) {
        var answers = {}
        e.response.getItemResponses().forEach(function (r) { answers[r.getItem().getTitle()] = r.getResponse() })
        UrlFetchApp.fetch('https://<app>/api/hooks/google-forms/<secret>', { method: 'post', contentType: 'application/json', payload: JSON.stringify({ id: e.response.getId(), answers: answers }) })
      }

- Yandex Forms: an HTTP request integration, method POST, JSON body built from the form's answers (`{ "name": …, "phone": … }`); map those keys.
- Any other service: send JSON or a form POST to the URL and map its keys.

## What check verifies

- Every file with `// crmrails:hook <source> <ENV>`: a delivery with a wrong or no secret answers 401/404 and writes nothing; 400 deliveries from one address hit 429; a good delivery built from the mapping is answered without ids, lists or other records' text; `imports/<source>.json` exists and passes the import rules.
- Every form on other sites (`// crmrails:embed`): `ORIGINS` names full origins, no `*`; `cors()` without an origin, or `origin: '*'`, fails anywhere in `app/api`.
