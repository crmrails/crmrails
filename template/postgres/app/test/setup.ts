// Runs before the tests (bunfig.toml): an empty Postgres in memory (PGlite) with every migration applied.
// Tests never touch the database in DATABASE_URL.
process.env.DATABASE_URL = 'pglite:memory'
const { runMigrations } = await import('../db/client')
await runMigrations()

export {}
