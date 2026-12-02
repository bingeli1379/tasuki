import { describe, expect, it } from 'vite-plus/test'
import type { Workflow } from '../../domain/workflow'
import type { Run } from '../../domain/run'
import { storeStub } from '../../testing/store-stub'
import { trackerStub } from '../../testing/tracker-stub'
import type { TrackerPort } from '../ports/tracker'
import { StatusConflict } from '../status-conflict'
import { moveItem } from './move-item'
import { answerItem } from './answer-item'
import { requestRework } from './request-rework'

const recording = (): { tracker: TrackerPort; moves: string[][] } => {
  const moves: string[][] = []
  const tracker = trackerStub({
    addComment: (c) => (
      moves.push([c.target, c.kind, c.body]),
      Promise.resolve({ ...c, id: '1', createdAt: '' })
    ),
    transition: (ref, from, to) => {
      moves.push([ref, from, to])
      return Promise.resolve({
        ref,
        kind: 'item',
        title: 't',
        body: '',
        status: to,
        labels: [],
        version: '2',
      })
    },
  })
  return { tracker, moves }
}

const workflowOf = (ids: string[], rework?: string): Workflow => ({
  statuses: ids.map((id) => ({ id, name: id.toUpperCase(), outcomes: [] })),
  roles: { entry: 'refining', failure: 'done', ...(rework ? { rework } : {}) },
})
const board = workflowOf(['refining', 'ready-to-split', 'done'])

describe('moveItem', () => {
  it('transitions from the status the person saw to the one they picked', async () => {
    const { tracker, moves } = recording()
    const item = await moveItem(tracker, board, { ref: 'X-1', from: 'refining', to: 'done' })
    // A person's move leaves a line saying so (D74).
    expect(moves).toEqual([
      ['X-1', 'refining', 'done'],
      ['X-1', 'system', 'Moved **REFINING** → **DONE**.'],
    ])
    expect(item.status).toBe('done')
  })

  it('rejects a status the board does not show without touching the tracker', async () => {
    const { tracker, moves } = recording()
    await expect(
      moveItem(tracker, board, { ref: 'X-1', from: 'refining', to: 'blocked' }),
    ).rejects.toThrow('status "blocked" is not on the board')
    expect(moves).toEqual([])
  })

  it('rejects a from status the board does not show, e.g. a typo from an AI client', async () => {
    const { tracker, moves } = recording()
    await expect(
      moveItem(tracker, board, { ref: 'X-1', from: 'refinig', to: 'done' }),
    ).rejects.toThrow('status "refinig" is not on the board')
    expect(moves).toEqual([])
  })

  it('rejects a move to the status it is already in', async () => {
    const { tracker, moves } = recording()
    await expect(
      moveItem(tracker, board, { ref: 'X-1', from: 'done', to: 'done' }),
    ).rejects.toThrow('X-1 is already in done')
    expect(moves).toEqual([])
  })
})

describe('requestRework', () => {
  const setup = (status = 'in-review') => {
    const log: string[] = []
    const item = {
      ref: 'X-1',
      kind: 'item' as const,
      title: 't',
      body: '',
      status,
      labels: [],
      version: '1',
    }
    const tracker = trackerStub({
      get: () => Promise.resolve(item),
      addComment: (c) => (
        log.push(`comment ${c.author} ${c.body}`),
        Promise.resolve({ ...c, id: '1', createdAt: '' })
      ),
      transition: (ref, from, to) => (
        log.push(`move ${from}>${to}`),
        Promise.resolve({ ...item, status: to })
      ),
    })
    return { tracker, log }
  }
  const mapped = workflowOf(['in-review', 'ready-to-rework', 'done'], 'ready-to-rework')

  it('leaves the feedback first, then sends the item back', async () => {
    const { tracker, log } = setup()
    const moved = await requestRework(tracker, mapped, {
      ref: 'X-1',
      from: 'in-review',
      feedback: 'Wrong colour.',
    })
    expect(moved.status).toBe('ready-to-rework')
    expect(log).toEqual([
      'comment human Wrong colour.',
      'move in-review>ready-to-rework',
      'comment human Moved **IN-REVIEW** → **READY-TO-REWORK**.',
    ])
  })

  it('refuses without feedback, and leaves no comment when the item already moved', async () => {
    const { tracker, log } = setup('done')
    await expect(
      requestRework(tracker, mapped, {
        ref: 'X-1',
        from: 'in-review',
        feedback: ' ',
      }),
    ).rejects.toThrow('feedback is empty')
    await expect(
      requestRework(tracker, mapped, {
        ref: 'X-1',
        from: 'in-review',
        feedback: 'Wrong.',
      }),
    ).rejects.toBeInstanceOf(StatusConflict)
    expect(log).toEqual([])
  })

  it('refuses when no status has the rework role', async () => {
    const { tracker, log } = setup()
    await expect(
      requestRework(tracker, workflowOf(['in-review', 'done']), {
        ref: 'X-1',
        from: 'in-review',
        feedback: 'x',
      }),
    ).rejects.toThrow('no status has the rework role')
    expect(log).toEqual([])
  })
})

describe('answerItem', () => {
  const item = {
    ref: 'X-1',
    kind: 'item' as const,
    title: 't',
    body: '',
    status: 'needs-answers',
    labels: [],
    version: '1',
  }
  const setup = (runs: Partial<Run>[]) => {
    const log: string[] = []
    const tracker = trackerStub({
      get: () => Promise.resolve(item),
      addComment: (c) => (
        log.push(`comment ${c.author} ${c.body}`),
        Promise.resolve({ ...c, id: '1', createdAt: '' })
      ),
      transition: (ref, from, to) => (
        log.push(`move ${from}>${to}`),
        Promise.resolve({ ...item, status: to })
      ),
    })
    const store = storeStub({ runsFor: () => Promise.resolve(runs as Run[]) })
    return { tracker, store, log }
  }
  const flow = workflowOf(['ready-to-split', 'needs-answers', 'done'])

  it('leaves the answer, then sends the item back to where the Run that asked started', async () => {
    const { tracker, store, log } = setup([{ from: 'ready-to-split', to: 'needs-answers' }])
    const moved = await answerItem(tracker, store, flow, {
      ref: 'X-1',
      from: 'needs-answers',
      answer: 'Use the blue one.',
    })
    expect(moved.status).toBe('ready-to-split')
    expect(log.slice(0, 2)).toEqual([
      'comment human Use the blue one.',
      'move needs-answers>ready-to-split',
    ])
  })

  it('refuses an item no Run sent where it is, a blank answer, and a stale status', async () => {
    const moved = setup([{ from: 'ready-to-split', to: 'done' }])
    await expect(
      answerItem(moved.tracker, moved.store, flow, {
        ref: 'X-1',
        from: 'needs-answers',
        answer: 'a',
      }),
    ).rejects.toThrow('no agent sent X-1 here')
    expect(moved.log).toEqual([])
    const asked = setup([{ from: 'ready-to-split', to: 'needs-answers' }])
    await expect(
      answerItem(asked.tracker, asked.store, flow, {
        ref: 'X-1',
        from: 'needs-answers',
        answer: ' ',
      }),
    ).rejects.toThrow('the answer is empty')
    await expect(
      answerItem(asked.tracker, asked.store, flow, { ref: 'X-1', from: 'done', answer: 'a' }),
    ).rejects.toThrow(StatusConflict)
  })
})
