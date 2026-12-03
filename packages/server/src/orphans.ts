import type { Clock, Run, StorePort } from '@tasuki/core'
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)

// When the process started, or undefined when there is none: ps prints nothing and fails.
async function startedAt(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await run('ps', ['-o', 'lstart=', '-p', String(pid)])
    const at = Date.parse(stdout.trim())
    return Number.isNaN(at) ? undefined : at
  } catch {
    return undefined
  }
}

// A process whose start fits the Run's is its agent; one older than the Run is another
// program the pid was handed to since. The window covers the workspace set up first.
const SLACK_MS = 60_000

// Agents a previous engine on this machine left running when it died (D137): each Run still
// live with a process group here. Lease recovery then deals with the Run as with any other.
// Returns the Runs whose agent it ended.
export async function endOrphans(store: StorePort, clock: Clock): Promise<Run[]> {
  const here = hostname()
  const ended: Run[] = []
  for (const r of await store.liveRuns()) {
    if (r.process?.host !== here) continue
    const started = await startedAt(r.process.pid)
    const runStart = Date.parse(r.startedAt)
    if (started === undefined || started < runStart - SLACK_MS || started > clock.now().getTime())
      continue
    try {
      process.kill(-r.process.pid, 'SIGKILL')
      ended.push(r)
    } catch {
      // Gone between the two.
    }
  }
  return ended
}
