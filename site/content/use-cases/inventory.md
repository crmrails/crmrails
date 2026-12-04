---
title: Inventory app where stock never goes negative — crmrails
description: Build a small inventory app: items, stock in and out as a ledger, a stock total that cannot go below zero, a report, a storekeeper role, receipts.
h1: Inventory: stock in and out, never negative
og: use-cases
order: 5
llms: ledger, add total --min 0, report, role, print form; what is not built (warehouses, barcodes)
---

This page builds a small inventory app with crmrails {{version}}: items with a unique SKU, stock moves in and out as an add-only ledger, a stock total that can never go below zero, a monthly report, a storekeeper role and a printable receipt. It is for small shops, workshops and warehouses working with an AI coding agent, and for the agent. Commands were run on {{released}}; outputs are real and trimmed.

## The request

"An inventory app: stock in and out, stock can never go negative."

## Commands

```bash
npx crmrails create stock && cd stock
bunx crmrails add entity items name:text:required sku:text:required:unique:global price:money --shared
bunx crmrails add entity moves qty:int:required note:text --parent items --shared --ledger --kind in,out
bunx crmrails add total items.stock sum:moves.qty --min 0
bunx crmrails add report stockOut --from moves --group createdAt:month --sum qty --where kind=out
bunx crmrails add role storekeeper --can items:read --can moves:write:all
bunx crmrails add print items --template receipt --lines moves
bunx crmrails check
bunx crmrails try
```

```text
added moves (shared: everyone signed in reads; ledger: rows are only added)
added total items.stock = sum of moves.qty (in adds, out subtracts); never below 0
  rule   POST /api/moves that leaves it outside answers 409 "stock cannot go below 0"; checkTotals in app/api/moves.ts, one transaction
added report stockOut = sum of moves.qty by month of createdAt where kind = out
  page   /#/reports/stockOut: period filter, line chart with a table view
added role storekeeper: items read, own rows; moves read+write, all rows
added print form receipt of items
  page   GET /api/print/items/receipt/:id: HTML for paper (A4, print CSS); the browser's print dialog makes the PDF; access as GET /api/items/:id
```

## What you get

`moves` is add-only (no edit or delete); `--kind in,out` makes `in` add and `out` subtract. `stock` is one SQL expression shown on the list and record pages. A move that would take it below zero answers 409 `stock cannot go below 0` and is undone in the same transaction; a generated test checks exactly that. The report has a period filter, a chart and a table view. The storekeeper role gets 403 on everything it was not given. Every list exports CSV and Excel.

## What check and try proved

```json
{"ok":true,"errors":[],"warnings":[],"probe":{"ran":true,"files":9,"routes":32,…,"reports":["/reports/stockOut"],"roles":["storekeeper"],…},"tests":{"ran":true,"files":7,"passed":26,"failed":0}}
```

```text
✓ items: A creates, lists (a page, a search by name), reads, updates (empty PATCH 400), deletes; the admin reads; B reads, B edits get 403; signed-out 401
✓ moves: A adds, lists (a page, a search by note), reads (PATCH and DELETE refused); the admin reads; B reads; signed-out 401
✓ role storekeeper: signs in; reads items but its writes there get 403
✓ report stockOut: the admin, A and B get { rows, total }; a period answers, a bad day 400; signed-out 401
✓ print items.receipt: A's row prints as HTML for paper; signed-out 401
all passed
```

## Not generated

Warehouse documents (a receipt or write-off with several lines), barcodes, several warehouses (stock per location), purchase orders, a shop front. Imports and routes you write yourself bypass the stock floor. Moving off Zoho Inventory: `bunx crmrails import --init zoho-inventory` (items, clients, opening stock and opening receivables; untested against a live account).

## Recipes used

{{recipesFor_inventory}}

Related: [Internal tool with roles](https://crmrails.com/use-cases/internal-tool-with-roles) · [Roadmap](https://crmrails.com/roadmap) (warehouse documents are backlog item 14)
