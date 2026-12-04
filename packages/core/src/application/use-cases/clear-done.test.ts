import { describe, expect, it } from 'vite-plus/test'
import type { Account } from '../../domain/account'
import type { Workflow } from '../../domain/workflow'
import type { WorkUnit } from '../../domain/work-unit'
import { storeStub } from '../../testing/store-stub'
import { trackerStub } from '../../testing/tracker-stub'
import { InvalidInput } from '../invalid-input'
import type { SettingsVersion } from '../ports/store'
import { SettingsConflict } from '../settings-conflict'
import { clearDone } from './clear-done'
import { listBoard } from './list-board'

const actor: Account = {
  userId: 'u',
  username: 'eli',
  displayName: 'Eli',
  access: 'member',
  disabled: false,
  createdAt: '2026-12-04T00:00:00Z',
}
const workflow: Workflow = {
  statuses: [
    { id: 'to-do', name: 'To Do', outcomes: [] },
    { id: 'done', name: 'Done', outcomes: [] },
  ],
  roles: { entry: 'to-do', failure: 'to-do', done: 'done' },
}
const unit = (ref: string, status: string): WorkUnit => ({
  ref,
  kind: 'item',
  title: ref,
  body: '',
  status,
  labels: [],
  version: '1',
})

// A store keeping the board document, whose save can be made to lose a race first.
function boardStore(racesLost = 0) {
  let latest: SettingsVersion | undefined
  let lose = racesLost
  return storeStub({
    latestSettings: () => Promise.resolve(latest),
    saveSettings: (_doc, expected, value, savedBy) => {
      if (lose-- > 0 || expected !== latest?.version)
        return Promise.reject(new SettingsConflict('saved meanwhile'))
      latest = { version: (expected ?? 0) + 1, value, savedBy, savedAt: '' }
      return Promise.resolve(latest)
    },
    liveRuns: () => Promise.resolve([]),
    isPaused: () => Promise.resolve(false),
    latestRunsEndedIn: () => Promise.resolve([]),
  })
}

describe('clearing the done column (D150)', () => {
  const units = [unit('T-1', 'to-do'), unit('T-2', 'done'), unit('T-3', 'done')]
  const tracker = trackerStub({
    list: (_kind, statuses) => Promise.resolve(units.filter((u) => statuses.includes(u.status))),
  })
  const doneColumn = async (store: ReturnType<typeof boardStore>) => {
    const board = await listBoard(tracker, store, workflow, [], [], 'hold')
    return {
      done: board.columns.find((c) => c.status === 'done')?.items.map((i) => i.ref),
      toDo: board.columns.find((c) => c.status === 'to-do')?.items.map((i) => i.ref),
      cleared: board.cleared,
    }
  }

  it('leaves what was in done off the board, the rest as it was, and shows it all again', async () => {
    const store = boardStore()
    expect(await clearDone({ tracker, store }, workflow, actor)).toEqual({ cleared: 2 })
    expect(await doneColumn(store)).toEqual({ done: [], toDo: ['T-1'], cleared: 2 })
    // Done again later: a card that was not there when it was cleared shows.
    units.push(unit('T-4', 'done'))
    expect((await doneColumn(store)).done).toEqual(['T-4'])
    expect(await clearDone({ tracker, store }, workflow, actor, true)).toEqual({ cleared: 0 })
    expect(await doneColumn(store)).toEqual({
      done: ['T-2', 'T-3', 'T-4'],
      toDo: ['T-1'],
      cleared: 0,
    })
    units.pop()
  })

  it('a card cleared and moved out of done shows wherever it went', async () => {
    const store = boardStore()
    await clearDone({ tracker, store }, workflow, actor)
    const moved = units[1] as WorkUnit
    moved.status = 'to-do'
    expect(await doneColumn(store)).toEqual({ done: [], toDo: ['T-1', 'T-2'], cleared: 1 })
    moved.status = 'done'
  })

  it('tries again when someone else cleared at the same moment', async () => {
    const store = boardStore(1)
    expect(await clearDone({ tracker, store }, workflow, actor)).toEqual({ cleared: 2 })
  })

  it('needs a done status in the flow', async () => {
    await expect(
      clearDone(
        { tracker, store: boardStore() },
        { ...workflow, roles: { entry: 'to-do', failure: 'to-do' } },
        actor,
      ),
    ).rejects.toBeInstanceOf(InvalidInput)
  })
})
