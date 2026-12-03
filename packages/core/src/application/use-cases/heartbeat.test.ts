import { describe, expect, it } from 'vite-plus/test'
import type { Heartbeat, TrackerPort } from '../ports/tracker'
import { beat, clearHeartbeat, otherEngine } from './heartbeat'

// One heartbeat per assignee, as a tracker keeps them (D133).
function fakeTracker(
  assignee?: string,
  initial: Heartbeat[] = [],
): { tracker: TrackerPort; stored: () => Heartbeat[] } {
  const stored = new Map(initial.map((b) => [b.assignee, b]))
  const tracker = {
    ...(assignee === undefined ? {} : { assignee }),
    readHeartbeats: async () => [...stored.values()],
    writeHeartbeat: async (b: Heartbeat | undefined) => {
      if (b === undefined) stored.delete(assignee)
      else stored.set(assignee, b)
    },
  } as unknown as TrackerPort
  return { tracker, stored: () => [...stored.values()] }
}

const at = (iso: string) => ({ now: () => new Date(iso) })
const B = { engineId: 'b', lastSeen: '2026-11-22T10:00:00.000Z' }

describe('heartbeat (D66)', () => {
  it('another engine seen within the window stops the start', async () => {
    const { tracker } = fakeTracker(undefined, [B])
    expect(await otherEngine(tracker, at('2026-11-22T10:01:29Z'), 'a', 90)).toEqual(B)
    expect(await otherEngine(tracker, at('2026-11-22T10:01:30Z'), 'a', 90)).toBeUndefined()
  })

  it('its own heartbeat, left by a crash, does not, nor a tracker that keeps none', async () => {
    const { tracker } = fakeTracker(undefined, [{ ...B, engineId: 'a' }])
    expect(await otherEngine(tracker, at('2026-11-22T10:00:01Z'), 'a', 90)).toBeUndefined()
    expect(
      await otherEngine({} as TrackerPort, at('2026-11-22T10:00:01Z'), 'a', 90),
    ).toBeUndefined()
  })

  it('engines taking different people’s items run side by side; one taking everyone’s does not (D133)', async () => {
    const now = at('2026-11-22T10:00:01Z')
    const eli = { ...B, assignee: 'eli' }
    expect(await otherEngine(fakeTracker('amy', [eli]).tracker, now, 'a', 90)).toBeUndefined()
    expect(await otherEngine(fakeTracker('eli', [eli]).tracker, now, 'a', 90)).toEqual(eli)
    expect(await otherEngine(fakeTracker(undefined, [eli]).tracker, now, 'a', 90)).toEqual(eli)
    expect(await otherEngine(fakeTracker('amy', [B]).tracker, now, 'a', 90)).toEqual(B)
  })

  it('beats with the clock and whose items it takes, and a shutdown clears only its own', async () => {
    const mine = fakeTracker('eli')
    await beat(mine.tracker, at('2026-11-22T10:00:00Z'), 'a')
    expect(mine.stored()).toEqual([
      { engineId: 'a', lastSeen: '2026-11-22T10:00:00.000Z', assignee: 'eli' },
    ])
    await clearHeartbeat(mine.tracker, 'a')
    expect(mine.stored()).toEqual([])

    const theirs = fakeTracker(undefined, [B])
    await clearHeartbeat(theirs.tracker, 'a')
    expect(theirs.stored()).toEqual([B])
  })
})
