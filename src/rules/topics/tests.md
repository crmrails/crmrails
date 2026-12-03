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

`as(role, { ip })` gives a different visitor IP for rate-limited routes. Generated tests use placeholder values: change them when you add a format rule (a VIN, a phone).
