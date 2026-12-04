import { describe, expect, it } from 'vite-plus/test'
import { InvalidInput } from '../invalid-input'
import type { StationToPush } from '../ports/tracker'
import { trackerStub } from '../../testing/tracker-stub'
import { pushStatuses } from './push-statuses'

describe('pushing the stations to the tracker (D135)', () => {
  it('sorts each station and task status as the tracker does: to do, finished, the rest (D149)', async () => {
    let sent: readonly StationToPush[] = []
    const tracker = trackerStub({
      pushStatuses: (stations, preview) => {
        sent = stations
        return Promise.resolve({
          added: [],
          keys: [],
          left: [],
          ...(preview ? {} : { ordered: true }),
        })
      },
    })
    const input = {
      stations: [
        { id: 'to-do', name: 'To Do', key: '1' },
        { id: 'ai-review', name: 'AI Review' },
        { id: 'done', name: 'Done', key: '2' },
      ],
      tasks: [
        { id: 'to-do', name: 'To Do' },
        { id: 'manual', name: 'Manual' },
        { id: 'done', name: 'Done' },
      ],
      entry: 'to-do',
      done: 'done',
    }
    expect(await pushStatuses(tracker, input, true)).toEqual({ added: [], keys: [], left: [] })
    expect(sent.map((s) => [s.kind, s.id, s.category])).toEqual([
      ['item', 'to-do', 'todo'],
      ['item', 'ai-review', 'in-progress'],
      ['item', 'done', 'done'],
      ['task', 'to-do', 'todo'],
      ['task', 'manual', 'in-progress'],
      ['task', 'done', 'done'],
    ])
  })

  it('refuses a tracker whose statuses are its stations', async () => {
    await expect(
      pushStatuses({} as never, { stations: [], entry: 'to-do' }, true),
    ).rejects.toBeInstanceOf(InvalidInput)
  })
})
