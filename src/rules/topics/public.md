# Things visitors use without signing in

- Quickest: `bunx crmrails add form <plural> [field...] --path <url> --title <label> [--also <plural>]`.
- By hand: a page with `public: true` in `app/ui/pages.ts` (no `useUser()` there), and an API file starting with `// crmrails:public` using `new Hono()` without `requireUser`. Write `// crmrails:public` only when the user asks for it, and tell them.
- Every public post/patch/put/delete starts with `rateLimit({ max, windowSec })` from `./_guard`.
- A public GET returns no rows of any table — owned or shared — unless the table is marked `// crmrails:public-read: <table>` in its app/db file. Add that only when the user agrees strangers may see it (a catalog, a price list). check plants marked rows, calls each public GET bare and with `?date=<today>&<link>Id=<planted row>`, and fails if a visitor gets them.
- `add form` lets visitors pick a link (`master:ref:masters`) only from a public-read table; the form gets `GET /api/forms/<url>/options` with ids and names.
- Who owns what visitors create: ask the user. Behind nginx or Cloudflare set `TRUST_PROXY=1` so rate limits count real visitor IPs.
- A visitor looks up their own record (a repair receipt, an order): find it by a number AND a secret code you generated (e.g. `crypto.randomUUID().slice(0, 8)`, a column named `code`), select only the columns they may see, and start the route with `rateLimit(...)`. check calls public GETs with each non-secret column of private rows as a query parameter (`?number=…`) and fails if a row comes back; columns named like code/token/secret are never sent, so a lookup that also needs one stays green.
