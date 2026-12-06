---
title: Theming a crmrails app: logo, colours, dark mode
description: The default look of a crmrails app from 0.5.0: light and dark modes, crmrails theme options, UI blocks, contrast warnings, upgrading older apps.
h1: Theming
order: 10.5
llms: the default look from 0.5.0, the home page cards, forms and tables on phones (0.10.0), dark mode, `crmrails theme` options, UI blocks, contrast warnings in check, upgrading older apps, `--font system`
---

This page describes how a crmrails app looks and how to change it, for the person who owns the app and the agent who builds it. The default theme and `crmrails theme` are {{since: 0.5.0}}. An app made with 0.4.0 has a plain stylesheet (`app/ui/styles.css`) that you edit by hand; check your version with `npx crmrails --version`.

## The default look

Every page of a new app uses one theme: a sidebar that collapses (a drawer on phones), a top bar with the user menu, flat cards with 1px borders, 13px tables with 40px rows, status pills with words, visible focus rings and a blue accent (`#2b54d6`). The font is Geist (Geist Mono for codes), loaded from Google Fonts, with the system font behind it. Icons are Lucide drawings in `app/ui/icons.tsx`; no icon package is added. Public pages (booking, forms, catalogs) carry the owner's name and logo in a header; cabinets for outside accounts get a row of tabs.

![Contacts list in the default light theme: sidebar, search and filters, saved views, rows with e-mail, phone and company links](https://crmrails.com/screens/contacts.webp)

Generated pages already use it: lists (a title with the count, export and New, filters, saved views, a bulk bar), record pages (back link, status pill, Edit, Delete behind a dialog, tabs), kanban boards, calendars, booking schedules and the public slot picker, class schedules, reports, catalogs, sign-in and password pages. More screenshots are on the [home page](https://crmrails.com/#screens); every component, rendered live with light and dark and a few accents, is on the [UI kit](https://crmrails.com/ui-kit) page.

## The home page, forms and phones

{{since: 0.10.0}} (not released yet). The home page shows each person what needs them today, then links to the sections they may open. Generators add the cards: `add invoices` (what is owed, what is overdue), `add booking` (bookings today and in the next 7 days), `add tasks` (my overdue tasks and today's) and `add report` (this month's total). A card shows only to a role that may read its table in `app/rights.ts`, and a report's card only when the summed column is not hidden from the role; its numbers come from the same routes as the pages, which `crmrails check` calls as every role.

The lists that `add entity` writes say "New Contact" in the app's language and open the form at the top of the page with the first field focused. Required fields are marked, and a missing or wrong value is said under its field in the app's language rather than in the browser's bubble. After saving, a message says "Added: <name>" with a link, and the new row is marked. Filters are labelled "Filter: Company" so they are not mistaken for the form's fields, and a line over the list names the filters that are on, with Reset filters.

On a phone the button of the menu says Menu, and each table row becomes a card with every value under its column's title, so a row's buttons stay next to its name; on a wider screen the first column stays in view while the table scrolls. The month calendar keeps all seven days on the screen. `crmrails try --visual` fails when a table row's link or button sits past a phone's edge.

Apps made before get these parts from `bunx crmrails upgrade` where the files are as crmrails wrote them.

## Dark mode

The theme has light and dark values for every colour. `--mode auto` (the default) follows the device; `--mode light` or `--mode dark` fixes it. Each person can also switch between light, dark and auto in the user menu; the choice is kept in their browser.

![The same contacts list in dark mode](https://crmrails.com/screens/dark-contacts.webp)

## `crmrails theme`

One command changes the look; do not edit the generated values by hand. Every option is optional, and the ones you leave out keep their values (stored in `crmrails.json` under `"theme"`). `crmrails create` takes the same options.

```bash
bunx crmrails theme --name "Northwind Repairs" --logo ./logo.svg --accent "#0f766e" --neutral warm --radius round --density compact --mode auto
```

| Option | Values | Default |
|---|---|---|
| `--name` | the app's name, shown in the sidebar, on public pages and in the browser tab | CRM |
| `--logo` | an image file; copied to `app/ui/logo.<ext>` | the name's first letter on an accent tile |
| `--accent` | any hex colour (quote it in the shell: `"#0f766e"`) | `#2b54d6` |
| `--neutral` | `cool`, `neutral`, `warm` (the tint of greys) | `cool` |
| `--font` | a Google Fonts family, or `system` | `Geist` |
| `--radius` | `sharp`, `default`, `round` | `default` |
| `--density` | `comfortable`, `compact` (shorter rows and controls) | `comfortable` |
| `--mode` | `light`, `dark`, `auto` | `auto` |

The accent is adjusted per mode so text stays readable: in light mode it is darkened until white text on it reaches 4.5:1 (a yellow becomes ochre on buttons, while the logo keeps the real colour), in dark mode it is lightened. The command prints the shades it derived and their contrast ratios.

What it writes: `app/ui/theme.css` (the font and the accent family for both modes), the knobs as attributes on `<html>` in `app/ui/index.html` with the font link and `<title>`, `app/ui/brand.ts` (name and logo), and `app/ui/crmrails.css` (the tokens and component styles of the installed crmrails; it is rewritten, so do not edit it). Your own CSS goes in `app/ui/styles.css`, below its two `@import` lines; use the variables (`var(--surface)`, `var(--text)`, `var(--accent)`, `var(--line)`, `var(--space-4)`…) rather than raw colours, so dark mode keeps working.

## Without Google Fonts

`--font system` uses the device's own font and loads no text font from Google. Geist Mono, used for codes and numbers in monospace, is still loaded from Google unless you remove its link from `app/ui/index.html`. Use `system` when the app must not contact Google (an internal tool on a closed network, or a privacy policy that rules out third-party requests).

## Ready-made UI blocks

Pages are built from the blocks in `app/ui/kit.tsx` (more in `app/ui/blocks.tsx`, re-exported by the kit), so a hand-written page looks like a generated one: `PageHeader`, `Card`, `Table` (numeric columns, empty state), `Button` (primary, secondary, ghost, danger; `size`, `icon`, `busy`), `Field` (help, error, required), `Badge` and `stageTone` for status values, `valueLabel` (a status or role in words), `EmptyState`, `Alert`, `toast`, `Dialog`, `ConfirmButton`, `Menu`, `Avatar`, `SearchInput`, `SlotPicker`, `Stat`, `SummaryCard` (a home page card), `FormCard` (a form at the top), `FiltersOn`, `invalidFields` and `Icon`. Layout classes: `cr-stack`, `cr-row`, `cr-toolbar`, `cr-form-grid`, `cr-form`, `cr-muted`, `cr-display`. The full list: `bunx crmrails help theme`, or the [theme recipe](https://crmrails.com/docs/recipes/theme). Each block and class, rendered with the shipped CSS next to the code that writes it: [UI kit](https://crmrails.com/ui-kit).

## Contrast warnings in `check`

`crmrails check` warns when a colour in `app/ui/theme.css` fails WCAG AA in either mode: text on the accent, links, text on surfaces, the focus ring, accent fills and input edges. It is a warning (`"check":"theme"` in `warnings`), not an error, so `check` can still answer `"ok":true`. Each warning names the pair, its ratio, the mode and the ratio required, with a fix: run `bunx crmrails theme --accent …` again, which derives readable shades, instead of editing the values.

## Upgrading an app made with 0.4.0

Nothing changes until you run a generator or `bunx crmrails theme` in the app with 0.5.0 installed. Then crmrails adds the stylesheet and the blocks, replaces template files the app never edited, takes the stock rules out of `app/ui/styles.css` (your own rules stay), and keeps the components you edited in `kit.tsx`. Pages generated before keep their markup; their class names are styled in the new look. Take a snapshot first (`bunx crmrails snapshot`), then run `check` and `try`. Details: [Upgrading](https://crmrails.com/docs/upgrading#the-default-theme).

## Not built

From the design the theme follows, these are not built yet: a time grid with positioned blocks for the staff booking schedule (it stays a table), a day strip on the public booking page (a date input instead), keyboard moves and Undo on kanban boards, sortable table headers, filter chips, global search and notifications in the top bar, per-value stage colours chosen by the owner, and charts with more than one series.
