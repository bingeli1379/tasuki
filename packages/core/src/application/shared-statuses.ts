import type { Kind, Ref, WorkUnit } from '../domain/work-unit'
import type { StorePort, UnitStation } from './ports/store'
import type { TrackerPort } from './ports/tracker'
import type { StatusMap } from './status-map'
import { StatusConflict } from './status-conflict'

// Stations may share one tracker status (D104), and so may task statuses. The tracker reads
// any of them back as the first of the group; the store keeps which one a unit is really in,
// and a move inside the group never reaches the tracker.
export function withSharedStatuses(
  tracker: TrackerPort,
  store: StorePort,
  statuses: StatusMap,
): TrackerPort {
  const sameKey = (kind: Kind, a: string, b: string): boolean => {
    const mapped = statuses.mapped(kind)
    return (
      mapped.includes(a) &&
      mapped.includes(b) &&
      statuses.toTracker(kind, a) === statuses.toTracker(kind, b)
    )
  }
  const shared = (kind: Kind, status: string): boolean =>
    statuses.mapped(kind).some((other) => other !== status && sameKey(kind, other, status))
  const sharing = (kind: Kind): boolean => statuses.mapped(kind).some((s) => shared(kind, s))
  // The first of a group goes unrecorded, so a unit nobody moved inside it needs no entry.
  const entryFor = (kind: Kind, status: string, at?: string): UnitStation | undefined =>
    statuses.fromTracker(kind, statuses.toTracker(kind, status)) === status
      ? undefined
      : { status, ...(at === undefined ? {} : { at }) }

  // The tracker shows the group either way when a person moves a unit out and back: its
  // status changing after the entry was written is what tells (D140). updatedAt rules most
  // reads out without asking the tracker.
  const movedSince = async (unit: WorkUnit, entry: UnitStation): Promise<boolean> => {
    if (entry.at === undefined || unit.updatedAt === undefined) return false
    if (tracker.lastStatusChange === undefined) return false
    if (Date.parse(unit.updatedAt) <= Date.parse(entry.at)) return false
    const changed = await tracker.lastStatusChange(unit.ref)
    if (changed !== undefined && Date.parse(changed) > Date.parse(entry.at)) return true
    // Only something else changed, e.g. a comment: the next read need not ask again.
    await store.setUnitStatus(unit.ref, entry, { ...entry, at: unit.updatedAt })
    return false
  }

  // The tracker reads back the first station of the group it holds the unit in.
  const stationOf = (unit: WorkUnit, entry: UnitStation | undefined): string | undefined => {
    if (entry === undefined) return unit.status
    if (sameKey(unit.kind, entry.status, unit.status)) return entry.status
    // Mid-move to another group: the tracker has not moved it yet.
    if (entry.from !== undefined && sameKey(unit.kind, entry.from, unit.status)) return entry.from
    return undefined
  }

  const resolve = async (units: WorkUnit[]): Promise<WorkUnit[]> => {
    if (units.length === 0) return units
    const entries = await store.unitStatuses(units.map((u) => u.ref))
    const resolved: WorkUnit[] = []
    for (const unit of units) {
      const entry = entries[unit.ref]
      const stale =
        entry !== undefined && entry.from === undefined && (await movedSince(unit, entry))
      const station = stale ? undefined : stationOf(unit, entry)
      if (station !== undefined) resolved.push({ ...unit, status: station })
      else {
        // Moved off the group in the tracker, out and back since, or a station the flow
        // dropped: the tracker wins, and the entry goes now so that moving it back does not
        // bring the old station back.
        await store.setUnitStatus(unit.ref, entry, undefined)
        resolved.push(unit)
      }
    }
    return resolved
  }
  const one = async (unit: WorkUnit): Promise<WorkUnit> => (await resolve([unit]))[0] ?? unit

  const forget = async (ref: Ref): Promise<void> => {
    const entry = (await store.unitStatuses([ref]))[ref]
    if (entry !== undefined) await store.setUnitStatus(ref, entry, undefined)
  }
  // Where it was created past the first station of its group.
  const placed = async (unit: WorkUnit, status: string): Promise<WorkUnit> => {
    const entry = entryFor(unit.kind, status, unit.updatedAt)
    if (entry === undefined) return unit
    await store.setUnitStatus(unit.ref, undefined, entry)
    return { ...unit, status }
  }

  const wrapped: Partial<TrackerPort> = {
    list: async (kind, wanted) =>
      (await resolve(await tracker.list(kind, wanted))).filter((u) => wanted.includes(u.status)),
    get: async (ref) => one(await tracker.get(ref)),
    children: async (item) => resolve(await tracker.children(item)),
    createItem: async (item) => placed(await tracker.createItem(item), item.status),
    createTask: async (item, task) => placed(await tracker.createTask(item, task), task.status),
    transition: async (ref, expectedFrom, to) => {
      // Which kind it is takes a read; a move where neither kind shares either status needs none.
      const involved = (kind: Kind) => shared(kind, expectedFrom) || shared(kind, to)
      if (!involved('item') && !involved('task'))
        return one(await tracker.transition(ref, expectedFrom, to))
      const unit = await one(await tracker.get(ref))
      const { kind } = unit
      if (!involved(kind)) return one(await tracker.transition(ref, expectedFrom, to))
      // The tracker's own compare-and-set sees only the group, not the station in it.
      if (unit.status !== expectedFrom) throw new StatusConflict(expectedFrom, unit)
      const held = (await store.unitStatuses([ref]))[ref]
      const conflict = async () =>
        new StatusConflict(expectedFrom, await one(await tracker.get(ref)))
      if (sameKey(kind, expectedFrom, to)) {
        if (!(await store.setUnitStatus(ref, held, entryFor(kind, to, unit.updatedAt))))
          throw await conflict()
        return { ...unit, status: to }
      }
      // Across groups the tracker moves first and the entry follows, so in between the entry
      // says where it goes and where it leaves: a read then, or a crash, still finds the right
      // station whichever side the tracker is on.
      const moving: UnitStation = { status: to, from: expectedFrom }
      if (!(await store.setUnitStatus(ref, held, moving))) throw await conflict()
      let moved: WorkUnit
      try {
        moved = await tracker.transition(ref, expectedFrom, to)
      } catch (e) {
        await store.setUnitStatus(ref, moving, held)
        throw e
      }
      // Stamped after the tracker's own move, so that move is not taken for a person's.
      await store.setUnitStatus(ref, moving, entryFor(kind, to, moved.updatedAt))
      return one(moved)
    },
    updateItem: async (ref, expectedVersion, patch) =>
      one(await tracker.updateItem(ref, expectedVersion, patch)),
    deleteItem: async (ref) => {
      const tasks = sharing('task') ? await tracker.children(ref) : []
      await tracker.deleteItem(ref)
      await forget(ref)
      for (const task of tasks) await forget(task.ref)
    },
    deleteTask: async (ref) => {
      await tracker.deleteTask(ref)
      await forget(ref)
    },
    addLabel: async (ref, label) => one(await tracker.addLabel(ref, label)),
    removeLabel: async (ref, label) => one(await tracker.removeLabel(ref, label)),
  }
  if (tracker.doctor !== undefined)
    // A move inside a group is not a move in the tracker.
    wrapped.doctor = async (transitions) =>
      (await tracker.doctor?.(transitions.filter((t) => !sameKey(t.kind, t.from, t.to)))) ?? []
  return Object.assign(Object.create(tracker) as TrackerPort, wrapped)
}
