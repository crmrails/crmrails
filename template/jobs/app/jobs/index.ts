// Every reminder and scheduled job of the app. `crmrails add reminder` / `add job` list them at the markers;
// crmrails check fails on a file in app/jobs that is not listed here (it would never run).
import { runJobs, sendReminders, type Job, type Reminder } from './_scheduler'
import { recordError } from '../api/_errors'
import { logError } from '../api/_clean'
// crmrails:job-imports

export const reminders: Reminder[] = [
  // crmrails:reminders
]

export const jobs: Job[] = [
  // crmrails:jobs
]

/** Everything due at `now`: reminders, then jobs. Tests pass a clock of their own. */
export async function runDue(now = new Date()) {
  const sent = await sendReminders(reminders, now)
  const ran = await runJobs(jobs, now)
  return { sent, ran }
}

let timer: ReturnType<typeof setInterval> | undefined
let busy = false

/**
 * Called once by server.ts: runDue() now and then every minute. Off when NODE_ENV is test (tests call runDue themselves)
 * or SCHEDULER=off in .env (a second process of the same app would only repeat the checks; the claims keep it from sending twice).
 */
export function startScheduler(everyMs = 60_000) {
  if (timer || process.env.NODE_ENV === 'test' || process.env.SCHEDULER === 'off') return
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      await runDue()
    } catch (e) {
      logError('[jobs] the scheduler tick failed:', e)
      void recordError({ kind: 'job', place: 'scheduler', error: e })
    } finally {
      busy = false
    }
  }
  void tick()
  timer = setInterval(tick, everyMs)
}
