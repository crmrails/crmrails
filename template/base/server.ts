// crmrails server: serves the API under /api and the React app for every other path.
// You rarely need to change this file.
import index from './app/ui/index.html'
import { api } from './app/api'
import { runMigrations } from './app/db/client'

runMigrations()

const port = Number(process.env.PORT ?? 3000)
const dev = process.env.NODE_ENV !== 'production'

const server = Bun.serve({
  port,
  development: dev ? { hmr: true, console: true } : false,
  routes: {
    '/api/*': (req) => api.fetch(req),
    '/*': index,
  },
})

console.log(`crmrails app on ${server.url}`)
