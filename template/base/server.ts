// crmrails server: serves the API under /api and the React app for every other path.
// You rarely need to change this file.
import index from './app/ui/index.html'
import { api } from './app/api'
import { runMigrations } from './app/db/client'
import { retryFailedMail } from './app/api/_mail'
import { recordError, watchErrors } from './app/api/_errors'
import { logError } from './app/api/_clean'
import { saveSelection } from './app/dev/selection'
// crmrails:server-imports

try {
  await runMigrations()
} catch (e) {
  // A migration that fails stops the start (ship rolls the release back); the error log keeps why.
  await recordError({ kind: 'start', place: 'migrations', error: e })
  logError('[start] the migrations failed:', e)
  process.exit(1)
}
// The error log (app/api/_errors.ts): slow queries, crashes, the message to the owner about new problems.
watchErrors()
void retryFailedMail()
// crmrails:server-start

const port = Number(process.env.PORT ?? 3000)
const dev = process.env.NODE_ENV !== 'production'

const server = Bun.serve({
  port,
  // HOST=127.0.0.1 (crmrails ship with a domain): only the proxy on this machine reaches the app; unset: every address
  ...(process.env.HOST ? { hostname: process.env.HOST } : {}),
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
