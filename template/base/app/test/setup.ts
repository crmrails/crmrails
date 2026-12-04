// Runs before the tests (bunfig.toml): an empty in-memory database with every migration applied.
// Tests never touch data.db.
process.env.DATABASE_PATH = ':memory:'
const { runMigrations } = await import('../db/client')
await runMigrations()

export {}
