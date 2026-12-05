import { describe, expect, it } from 'vite-plus/test'
import type { Run } from '../../domain/run'
import type { SourceLink } from '../../domain/source-link'
import { storeStub } from '../../testing/store-stub'
import type { SourcePort } from '../ports/source'
import { chooseClosing, closingDraft } from './closing'

const URL = 'https://github.com/o/r/issues/12'

const run = (over: Partial<Run>): Run => ({
  id: 'r',
  target: 'TSK-1',
  item: 'TSK-1',
  rule: 'execute',
  agent: 'claude',
  attempt: 1,
  workspace: '',
  state: 'finished',
  produced: { questions: 0, tasks: 0 },
  leaseUntil: '',
  startedAt: '2026-12-05T01:00:00Z',
  lastActivityAt: '',
  ...over,
})

function world(runs: Run[] = []) {
  const links = new Map<string, SourceLink>([
    [URL, { issue: URL, ref: 'TSK-1', closed: false, assignees: ['eli'] }],
  ])
  const store = storeStub({
    sourceLinks: async () => [...links.values()],
    saveSourceLink: async (l) => void links.set(l.issue, l),
    runsFor: async (ref) => runs.filter((r) => r.item === ref),
  })
  const source = {
    get: async (key: string) => ({
      issue: {
        key,
        name: '#12',
        url: key,
        title: 'Issue 12',
        body: '',
        closed: false,
        assignees: ['eli'],
      },
      comments: [],
    }),
  } as unknown as SourcePort
  return { links, store, source }
}

describe('closingDraft (D158)', () => {
  it('drafts what the Runs that got somewhere said, oldest first, for a person to edit', async () => {
    const w = world([
      run({
        id: 'b',
        rule: 'execute',
        outcome: 'succeeded',
        summary: 'Built it, PR #3.',
        startedAt: '2026-12-05T02:00:00Z',
      }),
      run({ id: 'a', rule: 'split', outcome: 'succeeded', summary: 'Two tasks.' }),
      run({ id: 'c', outcome: 'failed', summary: 'Broke.' }),
      run({ id: 'd', outcome: 'cancelled', summary: 'Stopped.' }),
      run({ id: 'e', state: 'running' }),
    ])
    expect(await closingDraft(w, 'TSK-1')).toEqual({
      issue: { name: '#12', url: URL },
      draft: 'Done in tasuki as TSK-1.\n\n**split**: Two tasks.\n\n**execute**: Built it, PR #3.',
    })
  })

  it('drafts nothing when no Run got anywhere, and has no issue for an item not brought in', async () => {
    const w = world()
    expect(await closingDraft(w, 'TSK-1')).toEqual({
      issue: { name: '#12', url: URL },
      draft: '',
    })
    expect(await closingDraft(w, 'TSK-9')).toBeUndefined()
  })
})

describe('chooseClosing (D158)', () => {
  it('keeps what the person chose on the link, and blank as nothing', async () => {
    const w = world()
    await chooseClosing(w.store, 'TSK-1', '  Fixed.  ')
    expect(w.links.get(URL)?.closing).toBe('Fixed.')
    await chooseClosing(w.store, 'TSK-1', '   ')
    expect(w.links.get(URL)).toEqual({
      issue: URL,
      ref: 'TSK-1',
      closed: false,
      assignees: ['eli'],
    })
    await chooseClosing(w.store, 'TSK-9', 'Fixed.')
    expect(w.links.size).toBe(1)
  })
})
