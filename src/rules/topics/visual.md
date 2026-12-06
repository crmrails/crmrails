# Seeing the pages: try --visual and the Point button

`bunx crmrails try --visual` runs the usual `try`, then opens every page of `app/ui/pages.ts` in a headless Chrome as each person who can open it (admin, a manager, each role, each account kind, a visitor for public pages and the sign-in screen), at desktop 1440x900, phone 390x844 and desktop in dark mode. `--pages /deals,/clients/*` picks pages (it implies `--visual`); a run shoots at most 40 page views.

Screenshots: `.crmrails/visual/<run>/<page>.<role>.<desktop|phone|dark>.png`, with `index.json` (page, role, size, file, findings); the last 5 runs are kept. Look at the screenshots of the pages you changed: open the PNG files, they show what the person will see.

Findings are printed as JSON lines: `page`, `role`, `viewport`, `what`, `selector`, `source` (the file, line, component and table that wrote the element), `detail`, `fix`, `screenshot`.
- Errors (try fails): `sideways-scroll` (the page is wider than the window), `action-off-screen` (on a phone, a link or button of a table row past the screen's edge: use the kit's `Table`, whose rows are cards on a phone), `console-error` (an exception, a React warning), `failed-request` (404, 500, a request that did not complete).
- Warnings: `past-window-edge` and `out-of-box` (an element wider than the window or its container), `overlap` and `covered` (controls on top of each other), `clipped-text` (overflow hidden cuts the text), `small-target` (under 24x24 px on the phone, next to another control), `low-contrast` (below WCAG AA, from the rendered colours), `refused-request` (the page asks for data the person may not read: 401/403), `external-request-failed`.

Fix in the file `source` names, keep the kit's blocks and `cr-` classes, run `check`, then `try --visual` again. A role that sees a page it should not is fixed in `app/rights.ts` only after the user's yes.

The browser is one already on the machine: Chrome for Testing or chrome-headless-shell (Puppeteer or Playwright caches), Google Chrome, Chromium or Edge; `CRMRAILS_BROWSER=/path/to/chrome` picks one, `CRMRAILS_BROWSER=off` turns the screenshots off. With none, try says so and passes without screenshots; ask the person to install Google Chrome.

The Point button: in `bun run dev` the person presses Point at the bottom right (or holds Alt and clicks) on an element; its place is saved to `.crmrails/selection.json` and copied to the clipboard. `bunx crmrails selection` prints it: `file`, `line`, `component`, `entity` (the table), `route`, `text`, `selector`. When the person says "make this wider" and points, read it before guessing which screen they mean. Development only: `app/dev/plugin.ts` adds `data-cr` marks to every element in `bun run dev` and `try`; production builds (`NODE_ENV=production`) have neither the marks nor the button.
