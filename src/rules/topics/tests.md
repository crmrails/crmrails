# Tests for business rules

`bun test` runs `app/**/*.test.ts` on an empty in-memory database; `crmrails check` runs them too.

```ts
import { expect, test } from 'bun:test'
import { anon, as, seed } from './harness'

test('stock never goes negative', async () => {
  const mgr = as('manager')
  const item = (await mgr.request('POST', '/items', { name: 'Bolt', sku: 'B1' })).body
  expect((await mgr.request('POST', '/moves', { itemId: item.id, qty: -2 })).status).toBe(409)
  expect((await anon().request('GET', '/items')).status).toBe(401)
})
```

`anon({ ip })` gives a fixed visitor IP for rate-limited routes.

Generated tests take every request body from one function at the top of the file, `valid<Name>(n)` (e.g. `validCar(n)`); `n` keeps unique values apart. Its values look like real ones where the field name says what it is (`phone` → `+15550100001`, `vin` → 17 characters, `website` → `https://example.com/1`, `email` → `test1@example.com`); other text is `Test <field> 1`. When you add a format rule the values do not meet, change them in that one function. Public form tests have the same at the top: `const visitor = { ... }`.
