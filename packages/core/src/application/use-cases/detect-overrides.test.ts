import { describe, expect, it } from 'vite-plus/test'
import type { Rule } from '../../domain/rule'
import type { CancelReason, Run } from '../../domain/run'
import type { WorkUnit } from '../../domain/work-unit'
import { storeStub } from '../../testing/store-stub'
import { trackerStub } from '../../testing/tracker-stub'
import { NotFound } from '../not-found'
import { detectOverrides } from './detect-overrides'

const execute: Rule = {
  id: 'execute',
  watch: 'in-progress',
  agent: 'a',
  dispatch: false,
  maxAttempts: 3,
  prompt: '',
  session: 'fresh',
  outcomes: { succeeded: 'in-review' },
}
const run = (target: string, item = target): Run => ({
  id: target,
  target,
  item,
  rule: 'execute',
  agent: 'a',
  attempt: 1,
  workspace: '',
  state: 'running',
  produced: { questions: 0, tasks: 0 },
  leaseUntil: '',
  startedAt: '',
  lastActivityAt: '',
})
const unit = (ref: string, over: Partial<WorkUnit> = {}): WorkUnit => ({
  ref,
  kind: 'item',
  title: ref,
  body: '',
  status: 'in-progress',
  labels: [],
  version: '1',
  ...over,
})

const detect = async (
  runs: Run[],
  units: Record<string, WorkUnit | 'gone' | 'foreign'>,
  inScope?: (ref: string) => boolean,
) => {
  const asked: [string, 'soft' | 'hard', CancelReason][] = []
  const store = storeStub({
    liveRuns: () => Promise.resolve(runs),
    requestCancel: (id, mode, by) => {
      asked.push([id, mode, by])
      return Promise.resolve()
    },
  })
  const tracker = trackerStub({
    get: (ref) => {
      const u = units[ref]
      if (u === undefined || u === 'gone') return Promise.reject(new NotFound(ref))
      if (u === 'foreign') return Promise.reject(new NotFound(ref, { foreign: true }))
      return Promise.resolve(u)
    },
    ...(inScope === undefined ? {} : { inScope: (ref) => Promise.resolve(inScope(ref)) }),
  })
  await detectOverrides({ tracker, store }, [execute], 'hold')
  return asked
}

describe('detectOverrides on what was done in the tracker by hand', () => {
  it('stops hard a Run whose item was deleted or is no longer tasuki’s (D153)', async () => {
    expect(await detect([run('X-1'), run('X-2')], { 'X-1': 'gone', 'X-2': 'foreign' })).toEqual([
      ['X-1', 'hard', 'moved'],
      ['X-2', 'hard', 'moved'],
    ])
  })

  it('stops hard a dispatched task’s Run when its task or its item is gone', async () => {
    const task = unit('X-2', { kind: 'task', parent: 'X-1' })
    expect(await detect([run('X-2', 'X-1')], { 'X-2': 'gone', 'X-1': unit('X-1') })).toEqual([
      ['X-2', 'hard', 'moved'],
    ])
    expect(await detect([run('X-2', 'X-1')], { 'X-2': task, 'X-1': 'gone' })).toEqual([
      ['X-2', 'hard', 'moved'],
    ])
  })

  it('winds down a Run whose item left what the tracker shows, as if moved (D153)', async () => {
    const units = { 'X-1': unit('X-1'), 'X-2': unit('X-2') }
    expect(await detect([run('X-1'), run('X-2')], units, (ref) => ref === 'X-1')).toEqual([
      ['X-2', 'soft', 'moved'],
    ])
    // Without inScope, everything get reaches counts.
    expect(await detect([run('X-1'), run('X-2')], units)).toEqual([])
  })

  it('asks a dispatched task’s scope by its item, and keeps hold ahead of moved', async () => {
    const seen: string[] = []
    const task = unit('X-2', { kind: 'task', parent: 'X-1', status: 'in-progress' })
    await detect([run('X-2', 'X-1')], { 'X-2': task, 'X-1': unit('X-1') }, (ref) => {
      seen.push(ref)
      return true
    })
    expect(seen).toEqual(['X-1'])
    expect(
      await detect([run('X-1')], { 'X-1': unit('X-1', { labels: ['hold'] }) }, () => false),
    ).toEqual([['X-1', 'soft', 'hold']])
  })
})
