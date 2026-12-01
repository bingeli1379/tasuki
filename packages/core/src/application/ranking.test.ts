import { describe, expect, it, vi } from 'vite-plus/test'
import type { WorkUnit } from '../domain/work-unit'
import { trackerStub } from '../testing/tracker-stub'
import { withRanking } from './ranking'

const unit = (ref: string, kind: 'item' | 'task' = 'item', status = 'in-review'): WorkUnit => ({
  ref,
  kind,
  title: ref,
  body: '',
  status,
  labels: [],
  version: '1',
})

describe('withRanking (D115)', () => {
  it('puts an item that changed column after the last one there', async () => {
    const rank = vi.fn(async () => {})
    const tracker = withRanking(
      trackerStub({
        transition: async (ref) => unit(ref),
        // On Jira the list may already hold the moved item, or not yet.
        list: async () => [unit('T-1'), unit('T-2'), unit('T-9')],
        rank,
      }),
    )
    expect(await tracker.transition('T-9', 'in-progress', 'in-review')).toEqual(unit('T-9'))
    expect(rank).toHaveBeenCalledWith('T-9', { after: 'T-2' })
  })

  it('leaves a task, and an item alone in its new column, where they are', async () => {
    const rank = vi.fn(async () => {})
    const tracker = withRanking(
      trackerStub({
        transition: async (ref) => unit(ref, ref.startsWith('task') ? 'task' : 'item'),
        list: async () => [],
        rank,
      }),
    )
    await tracker.transition('task-1', 'to-do', 'in-progress')
    await tracker.transition('T-1', 'to-do', 'refining')
    expect(rank).not.toHaveBeenCalled()
  })

  it('reports the move done when the tracker cannot rank it', async () => {
    const tracker = withRanking(
      trackerStub({
        transition: async (ref) => unit(ref),
        list: async () => [unit('T-1')],
        rank: async () => Promise.reject(new Error('Jira could not rank T-2')),
      }),
    )
    expect(await tracker.transition('T-2', 'in-progress', 'in-review')).toEqual(unit('T-2'))
  })
})
