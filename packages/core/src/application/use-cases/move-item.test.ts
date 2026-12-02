import { describe, expect, it } from 'vite-plus/test'
import type { Workflow } from '../../domain/workflow'
import type { Rule } from '../../domain/rule'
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
  const flow = {
    workflow: workflowOf(['to-split', 'needs-answers', 'done']),
    // Watching a status renamed since its Run started from ready-to-split.
    rules: [{ id: 'split', watch: 'to-split' } as Rule],
  }

  it('leaves the answer, then sends the item to the status the rule that asked watches now', async () => {
    const { tracker, store, log } = setup([
      { rule: 'split', from: 'ready-to-split', to: 'needs-answers', outcome: 'needs_input' },
    ])
    const moved = await answerItem(tracker, store, flow, {
      ref: 'X-1',
      from: 'needs-answers',
      answer: 'Use the blue one.',
    })
    expect(moved.status).toBe('to-split')
    expect(log.slice(0, 2)).toEqual([
      'comment human Use the blue one.',
      'move needs-answers>to-split',
    ])
  })

  it('refuses an item no agent asked on, a blank answer, and a stale status', async () => {
    // Moved elsewhere, or moved here by a Run that finished its work: nothing waits on an answer.
    for (const run of [
      { rule: 'split', from: 'ready-to-split', to: 'done', outcome: 'needs_input' as const },
      { rule: 'split', from: 'ready-to-split', to: 'needs-answers', outcome: 'succeeded' as const },
    ]) {
      const moved = setup([run])
      await expect(
        answerItem(moved.tracker, moved.store, flow, {
          ref: 'X-1',
          from: 'needs-answers',
          answer: 'a',
        }),
      ).rejects.toThrow('no agent is waiting on an answer for X-1')
      expect(moved.log).toEqual([])
    }
    const asked = setup([
      { rule: 'split', from: 'ready-to-split', to: 'needs-answers', outcome: 'needs_input' },
    ])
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
