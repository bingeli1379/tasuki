import { runningStatus, type Rule } from '../../domain/rule'
import { NotFound } from '../not-found'
import type { StorePort } from '../ports/store'
import type { TrackerPort } from '../ports/tracker'

export interface OverrideDeps {
  tracker: TrackerPort
  store: StorePort
}

// The soft signals (stop-and-recovery.md): a live Run whose item got the hold label, was
// moved out of the status the Run works in, or was assigned to someone other than the person
// whose items this engine takes (D133), is asked to wind down. Set in Jira by hand, they
// only show up here. Reads the tracker once per live Run, and not at all with none.
// Returns the ids of the Runs it asked.
export async function detectOverrides(
  { tracker, store }: OverrideDeps,
  rules: readonly Rule[],
  holdLabel: string,
): Promise<string[]> {
  const asked: string[] = []
  for (const run of await store.liveRuns()) {
    if (run.cancelRequestedAt !== undefined) continue
    const rule = rules.find((r) => r.id === run.rule)
    if (rule === undefined) continue
    // Deleted: recovery's business once the lease runs out.
    const item = await tracker.get(run.target).catch((e: unknown) => {
      if (e instanceof NotFound) return undefined
      throw e
    })
    if (item === undefined) continue
    // A dispatched task: its own status and its item's both count (D102).
    const parent =
      run.target === run.item
        ? item
        : await tracker.get(run.item).catch((e: unknown) => {
            if (e instanceof NotFound) return undefined
            throw e
          })
    if (parent === undefined) continue
    const by = parent.labels.includes(holdLabel)
      ? 'hold'
      : parent.status !== runningStatus(rule) ||
          (run.target !== run.item && item.status !== 'in-progress') ||
          (tracker.assignee !== undefined && parent.assignee !== tracker.assignee)
        ? 'moved'
        : undefined
    if (by === undefined) continue
    await store.requestCancel(run.id, 'soft', by)
    asked.push(run.id)
  }
  return asked
}
