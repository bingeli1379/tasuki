import type { Clock } from '../ports/clock'
import type { Heartbeat, TrackerPort } from '../ports/tracker'

// Two engines claim the same items when either takes everyone's, or both take the same
// person's (D66, D133).
const overlaps = (a: string | undefined, b: string | undefined): boolean =>
  a === undefined || b === undefined || a === b

// Another engine on the same tracker project, seen within freshSeconds, that would claim the
// items this one does. A heartbeat of this engine's own, left by a crash, is not one.
export async function otherEngine(
  tracker: TrackerPort,
  clock: Clock,
  self: string,
  freshSeconds: number,
): Promise<Heartbeat | undefined> {
  const now = clock.now().getTime()
  return (await tracker.readHeartbeats?.())?.find(
    (beat) =>
      beat.engineId !== self &&
      overlaps(beat.assignee, tracker.assignee) &&
      now - Date.parse(beat.lastSeen) < freshSeconds * 1000,
  )
}

export async function beat(tracker: TrackerPort, clock: Clock, self: string): Promise<void> {
  await tracker.writeHeartbeat?.({
    engineId: self,
    lastSeen: clock.now().toISOString(),
    ...(tracker.assignee === undefined ? {} : { assignee: tracker.assignee }),
  })
}

// On a clean shutdown, so the next engine starts at once. One that took over meanwhile keeps
// its heartbeat.
export async function clearHeartbeat(tracker: TrackerPort, self: string): Promise<void> {
  const mine = (await tracker.readHeartbeats?.())?.find(
    (b) => b.engineId === self && b.assignee === tracker.assignee,
  )
  if (mine !== undefined) await tracker.writeHeartbeat?.(undefined)
}
