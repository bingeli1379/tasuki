import type { TrackerPort } from './ports/tracker'

// What the engine reads items through: with an assignee set, it claims and resumes only that
// person's items, and leaves everyone else's on the project alone (D133). Tasks follow their
// item, which is how they carry no assignee of their own. The assignee is read on every list:
// the tracker in use can be swapped for one set to someone else while the engine runs.
export function assignedOnly(tracker: TrackerPort): TrackerPort {
  return Object.assign(Object.create(tracker) as TrackerPort, {
    list: async (...args: Parameters<TrackerPort['list']>) => {
      const { assignee } = tracker
      const units = await tracker.list(...args)
      return args[0] === 'item' && assignee !== undefined
        ? units.filter((u) => u.assignee === assignee)
        : units
    },
  })
}
