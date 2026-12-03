import { InvalidInput } from '../invalid-input'
import type { StatusPush, TrackerPort } from '../ports/tracker'

export interface PushStatusesInput {
  stations: readonly { id: string; name: string; key?: string }[]
  entry: string
  done?: string
}

// The stations as statuses of the tracker's own (D135): new items' station is to do, the
// finished one done, every other in progress, as the tracker sorts its statuses.
export async function pushStatuses(
  tracker: TrackerPort,
  input: PushStatusesInput,
  preview: boolean,
): Promise<StatusPush> {
  if (tracker.pushStatuses === undefined)
    throw new InvalidInput('this tracker has no statuses of its own to change')
  return tracker.pushStatuses(
    input.stations.map((s) => ({
      ...s,
      category: s.id === input.entry ? 'todo' : s.id === input.done ? 'done' : 'in-progress',
    })),
    preview,
  )
}
