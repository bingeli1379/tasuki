import { describe, expect, it } from 'vite-plus/test'
import { InvalidInput } from '../invalid-input'
import type { StationToPush } from '../ports/tracker'
import { trackerStub } from '../../testing/tracker-stub'
import { pushStatuses } from './push-statuses'

describe('pushing the stations to the tracker (D135)', () => {
  it('sorts each station as the tracker does: where new items start, finished, the rest', async () => {
    let sent: readonly StationToPush[] = []
    const tracker = trackerStub({
      pushStatuses: (stations, preview) => {
        sent = stations
        return Promise.resolve({ added: [], left: [], ...(preview ? {} : { ordered: true }) })
      },
    })
    const input = {
      stations: [
        { id: 'to-do', name: 'To Do', key: '1' },
        { id: 'ai-review', name: 'AI Review' },
        { id: 'done', name: 'Done', key: '2' },
      ],
      entry: 'to-do',
      done: 'done',
    }
    expect(await pushStatuses(tracker, input, true)).toEqual({ added: [], left: [] })
    expect(sent.map((s) => [s.id, s.category])).toEqual([
      ['to-do', 'todo'],
      ['ai-review', 'in-progress'],
      ['done', 'done'],
    ])
  })

  it('refuses a tracker whose statuses are its stations', async () => {
    await expect(
      pushStatuses({} as never, { stations: [], entry: 'to-do' }, true),
    ).rejects.toBeInstanceOf(InvalidInput)
  })
})
