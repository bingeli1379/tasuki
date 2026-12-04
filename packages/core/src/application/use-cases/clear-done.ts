import type { Account } from '../../domain/account'
import type { Workflow } from '../../domain/workflow'
import { InvalidInput } from '../invalid-input'
import type { StorePort } from '../ports/store'
import type { TrackerPort } from '../ports/tracker'
import { SettingsConflict } from '../settings-conflict'

// The cards a person cleared off the done column, kept in the store as the board document
// (D150). They stay in the tracker; the board leaves them out until someone shows them again.
export async function clearedRefs(store: StorePort): Promise<ReadonlySet<string>> {
  const value = (await store.latestSettings('board'))?.value as { cleared?: unknown } | undefined
  const cleared = Array.isArray(value?.cleared) ? value.cleared : []
  return new Set(cleared.filter((r): r is string => typeof r === 'string'))
}

// Clears the done column: what is in it now becomes the whole list, so the list never outgrows
// the column, and a card that leaves done drops off it at the next clear. With show, the list
// empties and every card comes back. Answers how many cards the list holds.
export async function clearDone(
  deps: { tracker: TrackerPort; store: StorePort },
  workflow: Workflow,
  actor: Account,
  show = false,
): Promise<{ cleared: number }> {
  const done = workflow.roles.done
  if (done === undefined) throw new InvalidInput('the flow has no done status to clear')
  const refs = show ? [] : (await deps.tracker.list('item', [done])).map((i) => i.ref)
  // Two people clearing at once both mean the same thing, so a lost race just tries again.
  for (let attempt = 0; ; attempt++)
    try {
      const latest = await deps.store.latestSettings('board')
      await deps.store.saveSettings('board', latest?.version, { cleared: refs }, actor.displayName)
      return { cleared: refs.length }
    } catch (e) {
      if (!(e instanceof SettingsConflict) || attempt === 2) throw e
    }
}
