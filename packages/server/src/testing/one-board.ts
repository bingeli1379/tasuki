import { MAIN_BOARD, NotFound, type StorePort, type TrackerPort } from '@tasuki/core'
import type { BoardRuntime, LiveBoards } from '../boards'
import type { Engine } from '../engine'
import type { LiveFlow } from '../flow'
import type { LiveTracker } from '../tracker-settings'

// The app as a test builds it: one board, main, on the tracker, store and flow it hands in.
// The store is not scoped, so a test reads back what it wrote under the refs it used.
export function oneBoard(parts: {
  tracker: TrackerPort
  store: StorePort
  flow: LiveFlow
  trackerSettings: LiveTracker
}): LiveBoards {
  const runtime: BoardRuntime = {
    board: MAIN_BOARD,
    store: parts.store,
    flow: parts.flow,
    tracker: Object.assign(Object.create(parts.trackerSettings) as LiveTracker, {
      port: parts.tracker,
    }),
    engine: {} as Engine,
  }
  return {
    all: () => [runtime],
    visible: () => [runtime],
    get(_, id) {
      if (id !== MAIN_BOARD.id) throw new NotFound(`there is no board ${id}`)
      return runtime
    },
    view: () => ({ boards: [MAIN_BOARD] }),
    save: () => Promise.reject(new Error('a test app has one board')),
  }
}
