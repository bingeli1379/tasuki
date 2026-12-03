import { describe, expect, it } from 'vite-plus/test'
import type { Rule } from '../domain/rule'
import type { CancelReason, Run } from '../domain/run'
import type { WorkUnit } from '../domain/work-unit'
import { storeStub } from '../testing/store-stub'
import { trackerStub } from '../testing/tracker-stub'
import { assignedOnly } from './assigned-only'
import { detectOverrides } from './use-cases/detect-overrides'
import { listBoard } from './use-cases/list-board'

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
const mine = unit('X-1', { assignee: 'eli', assigneeName: 'Eli' })
const nobodys = unit('X-2')
const amys = unit('X-3', { assignee: 'amy', assigneeName: 'Amy' })
const task = unit('X-4', { kind: 'task', parent: 'X-3', status: 'to-do' })

const tracker = (assignee?: string, extra = {}) =>
  trackerStub({
    ...(assignee === undefined ? {} : { assignee }),
    list: (kind) => Promise.resolve(kind === 'item' ? [mine, nobodys, amys] : [task]),
    ...extra,
  })

describe('only one person’s items (D133)', () => {
  it('the engine reads only their items, and every task', async () => {
    const t = assignedOnly(tracker('eli'))
    expect(await t.list('item', ['in-progress'])).toEqual([mine])
    expect(await t.list('task', ['to-do'])).toEqual([task])
    expect(t.assignee).toBe('eli')
    expect(await assignedOnly(tracker()).list('item', ['in-progress'])).toEqual([
      mine,
      nobodys,
      amys,
    ])
  })

  it('follows the tracker set to someone after the engine started', async () => {
    const all = tracker()
    const live: { assignee?: string; list: ReturnType<typeof tracker>['list'] } = {
      list: (...args) => all.list(...args),
    }
    const t = assignedOnly(live as ReturnType<typeof tracker>)
    expect(await t.list('item', ['in-progress'])).toHaveLength(3)
    live.assignee = 'eli'
    expect(await t.list('item', ['in-progress'])).toEqual([mine])
  })

  it('the board shows theirs and the unassigned ones, everyone’s when asked', async () => {
    const board = (t: ReturnType<typeof tracker>, everyone = false) =>
      listBoard(
        t,
        storeStub({
          liveRuns: () => Promise.resolve([]),
          isPaused: () => Promise.resolve(false),
          latestRunsEndedIn: () => Promise.resolve([]),
        }),
        {
          statuses: [{ id: 'in-progress', name: 'In Progress', outcomes: [] }],
          roles: { entry: 'in-progress', failure: 'in-progress' },
        },
        ['to-do'],
        [],
        'hold',
        everyone,
      )
    const filtered = await board(tracker('eli'))
    expect(filtered.columns[0]?.items).toEqual([mine, nobodys])
    expect(filtered.assignee).toBe('eli')
    expect((await board(tracker('eli'), true)).columns[0]?.items).toEqual([mine, nobodys, amys])
    const all = await board(tracker())
    expect(all.columns[0]?.items).toEqual([mine, nobodys, amys])
    expect(all.assignee).toBeUndefined()
  })

  it('a Run on an item assigned to someone else is asked to wind down, as if moved', async () => {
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
    const run = (target: string): Run => ({
      id: target,
      target,
      item: target,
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
    const asked: [string, CancelReason][] = []
    const store = storeStub({
      liveRuns: () => Promise.resolve([run('X-1'), run('X-3')]),
      requestCancel: (id, _mode, by) => {
        asked.push([id, by])
        return Promise.resolve()
      },
    })
    const get = (ref: string) => Promise.resolve(ref === 'X-1' ? mine : amys)
    await detectOverrides({ tracker: tracker('eli', { get }), store }, [execute], 'hold')
    expect(asked).toEqual([['X-3', 'moved']])
    asked.splice(0)
    await detectOverrides({ tracker: tracker(undefined, { get }), store }, [execute], 'hold')
    expect(asked).toEqual([])
  })
})
