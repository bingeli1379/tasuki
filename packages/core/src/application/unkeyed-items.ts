import type { Roles } from '../domain/workflow'
import type { WorkUnit } from '../domain/work-unit'
import type { TrackerPort } from './ports/tracker'
import type { StatusMap } from './status-map'

// Where the flow puts them: new items' station unless it names another.
export const unkeyedStation = (roles: Roles): string => roles.unmapped ?? roles.entry

// An item in a tracker status no station is keyed to would show nowhere: it shows in the
// station the flow names for them instead, and a move out of there starts from the status the
// tracker really has it in (D134). station is read on every call, so a saved flow applies at once.
export function withUnkeyedItems(
  tracker: TrackerPort,
  statuses: StatusMap,
  station: () => string,
): TrackerPort {
  if (tracker.listUnkeyed === undefined) return tracker
  const listUnkeyed = (): Promise<WorkUnit[]> => tracker.listUnkeyed?.() ?? Promise.resolve([])
  const unkeyed = (u: WorkUnit): boolean =>
    u.kind === 'item' && !statuses.mapped('item').includes(u.status)
  const place = (u: WorkUnit): WorkUnit => (unkeyed(u) ? { ...u, status: station() } : u)
  const placing =
    <A extends unknown[]>(call: (...args: A) => Promise<WorkUnit>) =>
    async (...args: A) =>
      place(await call(...args))
  return Object.assign(Object.create(tracker) as TrackerPort, {
    list: async (...[kind, wanted]: Parameters<TrackerPort['list']>) => {
      const units = await tracker.list(kind, wanted)
      if (kind !== 'item' || !wanted.includes(station())) return units
      return [...units, ...(await listUnkeyed()).map(place)]
    },
    get: placing((ref: string) => tracker.get(ref)),
    transition: async (ref: string, expectedFrom: string, to: string) => {
      if (expectedFrom === station()) {
        const real = await tracker.get(ref)
        if (unkeyed(real)) return place(await tracker.transition(ref, real.status, to))
      }
      return place(await tracker.transition(ref, expectedFrom, to))
    },
    updateItem: placing((...a: Parameters<TrackerPort['updateItem']>) => tracker.updateItem(...a)),
    addLabel: placing((...a: Parameters<TrackerPort['addLabel']>) => tracker.addLabel(...a)),
    removeLabel: placing((...a: Parameters<TrackerPort['removeLabel']>) =>
      tracker.removeLabel(...a),
    ),
    ...(tracker.assign === undefined
      ? {}
      : {
          assign: placing((...a: Parameters<NonNullable<TrackerPort['assign']>>) =>
            (tracker.assign as NonNullable<TrackerPort['assign']>)(...a),
          ),
        }),
  })
}
