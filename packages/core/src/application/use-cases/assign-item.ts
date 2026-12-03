import type { Ref, WorkUnit } from '../../domain/work-unit'
import { InvalidInput } from '../invalid-input'
import type { TrackerPort } from '../ports/tracker'
import { logAction } from './log-action'

// Assigns the item to someone the tracker knows, or to nobody (D133).
export async function assignItem(
  tracker: TrackerPort,
  ref: Ref,
  assignee: string | undefined,
): Promise<WorkUnit> {
  if (tracker.assign === undefined) throw new InvalidInput('this tracker has no assignees')
  const item = await tracker.assign(ref, assignee)
  await logAction(
    tracker,
    ref,
    item.assigneeName === undefined ? 'Unassigned.' : `Assigned to ${item.assigneeName}.`,
  )
  return item
}
