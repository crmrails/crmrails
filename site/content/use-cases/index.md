---
title: What you can build with crmrails: use cases
description: Booking, group classes, monthly fees, a tool library, a CRM moved off HubSpot, portals, inventory, internal tools, leads: exact commands and real output.
h1: Use cases
type: WebPage
order: 0
llms: the list of use cases
---

Each page below is a complete build with crmrails {{version}}: the request in plain words, the exact commands, what you get, the real output of `crmrails check` and `crmrails try` (run on {{released}}), what is not generated, and the recipes it uses. They are for people deciding what to ask their AI coding agent, and for the agent.

{{useCaseList}}

## More requests in a few lines {#more-requests}

{{readme: More requests in a few lines}}

We ran the dealer portal, rentals and dance school commands on {{released}}: the dealer portal's `check` probed 52 routes and passed 33 tests, and `try` printed `✓ dealer accounts: staff invite two to two dealers; each joins by its link and sees only its own orders (adds them), items (shared, read); neither opens staff routes nor staff theirs; logout ends it` and `all passed`. The rentals app's `try` printed `✓ renter accounts: … each joins by its link and sees only its own entries` and `all passed`. The dance school's `check` probed 82 routes, including the payment routes of both tables, and passed 66 tests; its `try` printed `all passed`.

## Not on this list?

If the request is an online shop, a helpdesk, dashboards over an existing database, a blog, or a SaaS product, a ready product or another stack fits better: see [When to use crmrails](https://crmrails.com/docs/when-to-use). To start anything else: [Quick start](https://crmrails.com/docs/quick-start).
