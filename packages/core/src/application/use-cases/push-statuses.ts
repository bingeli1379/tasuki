import { InvalidInput } from '../invalid-input'
import type { StatusPush, TrackerPort } from '../ports/tracker'

type Named = { id: string; name: string; key?: string }

export interface PushStatusesInput {
  stations: readonly Named[]
  // The task statuses, so one push leaves nothing for a person to map by hand (D149).
  tasks?: readonly Named[]
  entry: string
  done?: string
}

// The stations and task statuses as statuses of the tracker's own (D135): new items' station
// and a task to do are to do, the finished ones done, every other in progress, as the tracker
// sorts its statuses.
export async function pushStatuses(
  tracker: TrackerPort,
  input: PushStatusesInput,
  preview: boolean,
): Promise<StatusPush> {
  if (tracker.pushStatuses === undefined)
    throw new InvalidInput('this tracker has no statuses of its own to change')
  return tracker.pushStatuses(
    [
      ...input.stations.map((s) => ({
        ...s,
        kind: 'item' as const,
        category:
          s.id === input.entry
            ? ('todo' as const)
            : s.id === input.done
              ? ('done' as const)
              : ('in-progress' as const),
      })),
      ...(input.tasks ?? []).map((s) => ({
        ...s,
        kind: 'task' as const,
        category:
          s.id === 'to-do'
            ? ('todo' as const)
            : s.id === 'done'
              ? ('done' as const)
              : ('in-progress' as const),
      })),
    ],
    preview,
  )
}
