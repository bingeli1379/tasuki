import { describe, expect, it } from 'vite-plus/test'
import type { Rule } from '../../domain/rule'
import type { Run } from '../../domain/run'
import { storeStub } from '../../testing/store-stub'
import { trackerStub } from '../../testing/tracker-stub'
import { NotFound } from '../not-found'
import { finishRun } from './finish-run'

const rule = (dispatch: boolean): Rule => ({
  id: 'r',
  watch: 'in-progress',
  agent: 'a',
  dispatch,
  maxAttempts: 3,
  prompt: '',
  session: 'fresh',
  outcomes: { succeeded: 'in-review' },
})
const cancelled = (target: string, item = target): Run => ({
  id: 'run',
  target,
  item,
  rule: 'r',
  agent: 'a',
  attempt: 1,
  workspace: '',
  state: 'running',
  produced: { questions: 0, tasks: 0 },
  leaseUntil: '',
  startedAt: '',
  lastActivityAt: '',
  cancelRequestedAt: '2026-12-05T00:00:00.000Z',
  cancelRequestedBy: 'moved',
})

describe('finishRun on a Run stopped because its item is gone (D153)', () => {
  it('records it cancelled with nothing to comment on, for an item and for a task', async () => {
    for (const [run, dispatch] of [
      [cancelled('X-1'), false],
      [cancelled('X-2', 'X-1'), true],
    ] as const) {
      const finished: string[] = []
      const outcome = await finishRun(
        {
          store: storeStub({
            getRun: () => Promise.resolve(run),
            finishRun: (_id, outcome) => {
              finished.push(outcome)
              return Promise.resolve()
            },
          }),
          tracker: trackerStub({ addComment: () => Promise.reject(new NotFound('gone')) }),
          named: (s) => s,
        },
        rule(dispatch),
        'run',
        { code: null, signal: 'SIGTERM' },
      )
      expect(outcome).toBe('cancelled')
      expect(finished).toEqual(['cancelled'])
    }
  })
})
