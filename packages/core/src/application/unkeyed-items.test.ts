import { describe, expect, it } from 'vite-plus/test'
import type { WorkUnit } from '../domain/work-unit'
import { trackerStub } from '../testing/tracker-stub'
import type { TrackerPort } from './ports/tracker'
import { createStatusMap } from './status-map'
import { unkeyedStation, withUnkeyedItems } from './unkeyed-items'

const unit = (ref: string, status: string): WorkUnit => ({
  ref,
  kind: 'item',
  title: ref,
  body: '',
  status,
  labels: [],
  version: '1',
})
const statuses = createStatusMap({ item: { 'to-do': '1', 'in-progress': '3' } })

describe('items in a tracker status no station has (D134)', () => {
  it('show in the station the flow names, and only when it is asked for', async () => {
    const t = withUnkeyedItems(
      trackerStub({
        list: () => Promise.resolve([unit('X-1', 'to-do')]),
        listUnkeyed: () => Promise.resolve([unit('X-2', '10050')]),
        get: () => Promise.resolve(unit('X-2', '10050')),
      }),
      statuses,
      () => 'to-do',
    )
    expect((await t.list('item', ['to-do'])).map((u) => [u.ref, u.status])).toEqual([
      ['X-1', 'to-do'],
      ['X-2', 'to-do'],
    ])
    expect(await t.list('item', ['in-progress'])).toEqual([unit('X-1', 'to-do')])
    expect((await t.get('X-2')).status).toBe('to-do')
  })

  it('a move out of there starts from the status the tracker has it in', async () => {
    const moves: [string, string][] = []
    const t = withUnkeyedItems(
      trackerStub({
        get: () => Promise.resolve(unit('X-2', '10050')),
        transition: (ref, from, to) => {
          moves.push([from, to])
          return Promise.resolve(unit(ref, to))
        },
      }),
      statuses,
      () => 'to-do',
    )
    expect((await t.transition('X-2', 'to-do', 'in-progress')).status).toBe('in-progress')
    expect(moves).toEqual([['10050', 'in-progress']])
  })

  it('leaves a tracker that takes any key as it is, and defaults to where new items start', () => {
    // Not a stub: one answers every method, listUnkeyed included.
    const plain = { list: () => Promise.resolve([]) } as unknown as TrackerPort
    expect(withUnkeyedItems(plain, statuses, () => 'to-do')).toBe(plain)
    expect(unkeyedStation({ entry: 'to-do', failure: 'blocked' })).toBe('to-do')
    expect(unkeyedStation({ entry: 'to-do', failure: 'blocked', unmapped: 'triage' })).toBe(
      'triage',
    )
  })
})
