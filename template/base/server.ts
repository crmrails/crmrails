// crmrails server: serves the API under /api and the React app for every other path.
// You rarely need to change this file.
import index from './app/ui/index.html'
import { api } from './app/api'
import { runMigrations } from './app/db/client'
import { retryFailedMail } from './app/api/_mail'
import { saveSelection } from './app/dev/selection'
// crmrails:server-imports

await runMigrations()
void retryFailedMail()
// crmrails:server-start

const port = Number(process.env.PORT ?? 3000)
const dev = process.env.NODE_ENV !== 'production'

const server = Bun.serve({
  port,
  development: dev ? { hmr: true, console: true } : false,
  routes: {
    // The client IP is passed to the API for rate limiting (see rateLimit in app/api/_guard.ts).
    '/api/*': (req, srv) => api.fetch(req, { ip: srv.requestIP(req)?.address ?? '' }),
    // development only: the Point button (app/dev/inspector.ts) saves what was clicked for `crmrails selection`
    '/__crmrails/selection': { POST: (req, srv) => (dev ? saveSelection(req, srv.requestIP(req)?.address) : new Response(null, { status: 404 })) },
    // server-rendered public pages live in app/site/ (packs wire them here)
    // crmrails:server-routes
    '/*': index,
  },
})

console.log(`crmrails app on ${server.url}`)
