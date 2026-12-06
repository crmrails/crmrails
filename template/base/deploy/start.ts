// How the app starts in a container (the Dockerfile's CMD): a restore that ship asked for, the daily backup, the app.
//   CRMRAILS_RESTORE=<backup>@<time>[@force]   put that backup back before the app opens the database, once per value
//                                      (Fly: ship rollback --data and ship restore deploy with it; @force: also one made by
//                                      another version of the app); the result is kept in $BACKUP_DIR/.restored, which
//                                      deploy/health.ts reports
//   DAILY_BACKUP=off                   no daily deploy/backup.ts in here (when the host backs the volume up by itself)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { restore } from './restore'

const dir = process.env.BACKUP_DIR ?? 'backups'
mkdirSync(dir, { recursive: true })

const asked = process.env.CRMRAILS_RESTORE
const marker = join(dir, '.restored')
if (asked && !(existsSync(marker) && readFileSync(marker, 'utf8').split('\n')[0] === asked)) {
  let result: string
  try {
    const [name, , flag] = asked.split('@')
    result = await restore(name, { force: flag === 'force' })
  } catch (e) {
    // The app still starts on the data it has; ship reads this line and tells the person.
    result = `error: ${(e as Error).message}`
  }
  console.log(result)
  writeFileSync(marker, `${asked}\n${result}`)
}

if (process.env.DAILY_BACKUP !== 'off') {
  const done = join(dir, '.daily')
  let running = false
  const daily = async () => {
    const day = new Date().toISOString().slice(0, 10)
    if (running || (existsSync(done) && readFileSync(done, 'utf8') === day)) return
    running = true
    const child = Bun.spawn(['bun', join(import.meta.dir, 'backup.ts')], { stdout: 'inherit', stderr: 'inherit' })
    if ((await child.exited) === 0) writeFileSync(done, day)
    running = false
  }
  setTimeout(daily, 60_000)
  setInterval(daily, 60 * 60_000)
}

await import('../server.ts')
