import { describe, expect, it } from 'vite-plus/test'
import type { Run } from '../../domain/run'
import type { SourceLink } from '../../domain/source-link'
import type { WorkUnit } from '../../domain/work-unit'
import type { Roles } from '../../domain/workflow'
import { storeStub } from '../../testing/store-stub'
import { trackerStub } from '../../testing/tracker-stub'
import type { SourceIssue, SourcePort } from '../ports/source'
import { withSourcedItems } from '../sourced-items'
import { StatusConflict } from '../status-conflict'
import { syncSource } from './sync-source'

const roles: Roles = { entry: 'to-do', failure: 'blocked', done: 'done' }
const stations = ['to-do', 'in-progress', 'done']
const URL = 'https://github.com/o/r/issues/'

const issue = (n: number, closed = false, assignees: string[] = []): SourceIssue => ({
  key: `${URL}${n}`,
  name: `#${n}`,
  url: `${URL}${n}`,
  title: `Issue ${n}`,
  body: `Body ${n}`,
  closed,
  assignees,
})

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

// The board, the store's links and the issues over there, each kept as a test sees them.
function world(setup: {
  items?: [string, string][]
  links?: SourceLink[]
  issues?: SourceIssue[]
  runs?: Run[]
  conflict?: boolean
}) {
  const items = new Map<string, WorkUnit>(
    (setup.items ?? []).map(([ref, status]) => [
      ref,
      { ref, kind: 'item', title: ref, body: '', status, labels: [], version: '1' },
    ]),
  )
  const links = new Map((setup.links ?? []).map((l) => [l.issue, l]))
  const issues = new Map((setup.issues ?? []).map((i) => [i.key, i]))
  const log: string[] = []
  // Who each line is from: the engine, since no person did any of it.
  const authors: string[] = []
  const said: string[] = []
  let next = items.size + 1
  const tracker = trackerStub({
    createItem: async (n) => {
      const ref = `TSK-${next++}`
      const unit: WorkUnit = { ref, kind: 'item', ...n, labels: [], version: '1' }
      items.set(ref, unit)
      return unit
    },
    list: async (_, wanted) => [...items.values()].filter((i) => wanted.includes(i.status)),
    transition: async (ref, from, to) => {
      const unit = items.get(ref)
      if (unit === undefined) throw new Error('no such item')
      if (setup.conflict === true || unit.status !== from) throw new StatusConflict(from, unit)
      unit.status = to
      return unit
    },
    addComment: async (c) => {
      log.push(`${c.target}: ${c.body}`)
      authors.push(`${c.author} ${c.kind}`)
      return {
        id: 'c',
        target: c.target,
        author: c.author,
        kind: c.kind,
        body: c.body,
        createdAt: '',
      }
    },
  })
  const store = storeStub({
    sourceLinks: async () => [...links.values()],
    saveSourceLink: async (l) => void links.set(l.issue, l),
    runsFor: async (ref) => (setup.runs ?? []).filter((r) => r.item === ref),
  })
  const source: SourcePort = {
    list: async () => [...issues.values()].filter((i) => !i.closed && !i.title.includes('theirs')),
    get: async (key) => {
      const found = issues.get(key)
      return found === undefined ? undefined : { issue: found, comments: [] }
    },
    comment: async (key, body) => void said.push(`${key}: ${body}`),
    close: async (key) => {
      said.push(`${key}: closed`)
      const found = issues.get(key)
      if (found !== undefined) found.closed = true
    },
    reopen: async (key) => {
      said.push(`${key}: reopened`)
      const found = issues.get(key)
      if (found !== undefined) found.closed = false
    },
  }
  const sync = () =>
    syncSource({ tracker, store, source, named: (s) => s.toUpperCase() }, roles, stations)
  return { items, links, log, authors, said, sync, tracker, store, source }
}

const link = (n: number, ref: string, closed = false, more: Partial<SourceLink> = {}) => ({
  issue: `${URL}${n}`,
  ref,
  closed,
  assignees: [],
  ...more,
})

describe('syncSource (D154)', () => {
  it('keeps who an issue is assigned to on its link, as it changes over there (D158)', async () => {
    const w = world({ issues: [issue(12, false, ['eli', 'amy'])] })
    await w.sync()
    expect(w.links.get(`${URL}12`)?.assignees).toEqual(['eli', 'amy'])
    w.source.list = async () => [issue(12, false, ['amy'])]
    await w.sync()
    expect(w.links.get(`${URL}12`)?.assignees).toEqual(['amy'])
    expect(w.items.size).toBe(1)
  })

  it('brings an open issue in at the entry station, once', async () => {
    const w = world({ issues: [issue(12)] })
    await w.sync()
    await w.sync()
    expect([...w.items.values()]).toMatchObject([
      { ref: 'TSK-1', title: 'Issue 12', body: '', status: 'to-do' },
    ])
    expect(w.links.get(`${URL}12`)).toEqual(link(12, 'TSK-1'))
    expect(w.log).toEqual(['TSK-1: Brought in from #12.'])
    expect(w.authors).toEqual(['engine system'])
    expect(w.said).toEqual([])
  })

  it('closes the issue with what a person chose to leave, and forgets it after (D158)', async () => {
    const w = world({
      items: [['TSK-1', 'done']],
      links: [link(12, 'TSK-1', false, { closing: 'Fixed in v2.\n\nThanks!' })],
      issues: [issue(12)],
      runs: [run({ outcome: 'succeeded', summary: 'Built it.' })],
    })
    await w.sync()
    expect(w.said).toEqual([`${URL}12: Fixed in v2.\n\nThanks!`, `${URL}12: closed`])
    expect(w.links.get(`${URL}12`)).toEqual(link(12, 'TSK-1', true))
    await w.sync()
    expect(w.said).toHaveLength(2)
  })

  it('closes without a word when nobody chose one, whatever the agents said (D158)', async () => {
    const w = world({
      items: [['TSK-1', 'done']],
      links: [link(12, 'TSK-1')],
      issues: [issue(12)],
      runs: [run({ outcome: 'succeeded', summary: 'Built it.' })],
    })
    await w.sync()
    expect(w.said).toEqual([`${URL}12: closed`])
  })

  it('moves the item to done when the issue is closed over there, and says nothing there (D158)', async () => {
    const w = world({
      items: [
        ['TSK-1', 'in-progress'],
        ['TSK-2', 'to-do'],
      ],
      links: [link(12, 'TSK-1'), link(13, 'TSK-2')],
      issues: [issue(12, true), issue(13, true)],
      runs: [run({ outcome: 'succeeded', summary: 'Built it.' })],
    })
    await w.sync()
    expect(w.items.get('TSK-1')?.status).toBe('done')
    expect(w.items.get('TSK-2')?.status).toBe('done')
    expect(w.log).toEqual([
      'TSK-1: Moved IN-PROGRESS → DONE: the issue was closed.',
      'TSK-2: Moved TO-DO → DONE: the issue was closed.',
    ])
    expect(w.authors).toEqual(['engine system', 'engine system'])
    expect(w.said).toEqual([])
    expect([...w.links.values()].every((l) => l.closed)).toBe(true)
  })

  it('moves the item back to the entry station when the issue is reopened over there', async () => {
    const w = world({
      items: [['TSK-1', 'done']],
      links: [link(12, 'TSK-1', true)],
      issues: [issue(12)],
    })
    await w.sync()
    expect(w.items.get('TSK-1')?.status).toBe('to-do')
    expect(w.links.get(`${URL}12`)?.closed).toBe(false)
    expect(w.said).toEqual([])
  })

  it('reopens the issue when a person takes the item out of done', async () => {
    const w = world({
      items: [['TSK-1', 'in-progress']],
      links: [link(12, 'TSK-1', true)],
      issues: [issue(12, true)],
    })
    await w.sync()
    expect(w.said).toEqual([`${URL}12: reopened`])
    expect(w.links.get(`${URL}12`)?.closed).toBe(false)
  })

  it('lets the issue win a round where both sides moved', async () => {
    const w = world({
      items: [['TSK-1', 'done']],
      links: [link(12, 'TSK-1')],
      issues: [issue(12, true)],
    })
    await w.sync()
    expect(w.said).toEqual([])
    expect(w.log).toEqual([])
    expect(w.links.get(`${URL}12`)?.closed).toBe(true)
  })

  it('leaves alone an item deleted on the board, an issue gone, and one only out of the list', async () => {
    const theirs = { ...issue(14), title: 'theirs' }
    const w = world({
      items: [
        ['TSK-2', 'in-progress'],
        ['TSK-3', 'in-progress'],
      ],
      links: [link(12, 'TSK-1'), link(13, 'TSK-2'), link(14, 'TSK-3')],
      issues: [issue(12), theirs],
    })
    await w.sync()
    expect(w.items.size).toBe(2)
    expect(w.items.get('TSK-2')?.status).toBe('in-progress')
    expect(w.items.get('TSK-3')?.status).toBe('in-progress')
    expect(w.said).toEqual([])
    expect([...w.links.values()].some((l) => l.closed)).toBe(false)
  })

  it('tries again next round when someone moved the item meanwhile', async () => {
    const w = world({
      items: [['TSK-1', 'in-progress']],
      links: [link(12, 'TSK-1')],
      issues: [issue(12, true)],
      conflict: true,
    })
    await w.sync()
    expect(w.links.get(`${URL}12`)?.closed).toBe(false)
  })
})

describe('withSourcedItems (D154)', () => {
  it('hands an item brought in its issue and comments as sections, and others as they are', async () => {
    const w = world({
      items: [
        ['TSK-1', 'to-do'],
        ['TSK-2', 'to-do'],
      ],
      links: [link(12, 'TSK-1')],
      issues: [issue(12)],
    })
    const source: SourcePort = {
      ...w.source,
      get: async (key) => ({
        issue: { ...issue(12), key },
        comments: [{ author: 'eli', createdAt: '2026-12-05T03:00:00Z', body: 'Use the old API.' }],
      }),
    }
    const tracker = withSourcedItems(
      trackerStub({ get: async (ref) => ({ ...(w.items.get(ref) as WorkUnit) }) }),
      source,
      w.store,
    )
    expect((await tracker.get('TSK-1')).sections).toEqual([
      { name: `#12 · ${URL}12`, body: 'Body 12' },
      { name: 'eli on #12, 2026-12-05T03:00:00Z', body: 'Use the old API.' },
    ])
    expect((await tracker.get('TSK-2')).sections).toBeUndefined()
  })
})

describe('withSourcedItems on whose an item is (D158)', () => {
  const sourced = (engineTakes?: string) => {
    const w = world({
      items: [
        ['TSK-1', 'to-do'],
        ['TSK-2', 'to-do'],
        ['TSK-3', 'to-do'],
      ],
      links: [
        link(12, 'TSK-1', false, { assignees: ['amy', 'eli'] }),
        link(13, 'TSK-2', false, { assignees: ['amy'] }),
      ],
    })
    const source: SourcePort = {
      ...w.source,
      ...(engineTakes === undefined ? {} : { assignee: engineTakes }),
      people: async () => [{ id: 'eli', name: 'eli', avatar: 'https://a/eli.png' }],
    }
    return withSourcedItems(
      trackerStub({
        get: async (ref) => ({ ...(w.items.get(ref) as WorkUnit) }),
        list: async () => [...w.items.values()].map((u) => ({ ...u })),
      }),
      source,
      w.store,
    )
  }

  it("carries the issue's assignees, the engine's own first among them", async () => {
    const tracker = sourced('eli')
    expect(tracker.assignee).toBe('eli')
    const listed = await tracker.list('item', ['to-do'])
    expect(listed.map((u) => [u.ref, u.assignee, u.assignees])).toEqual([
      ['TSK-1', 'eli', ['amy', 'eli']],
      ['TSK-2', 'amy', ['amy']],
      ['TSK-3', undefined, undefined],
    ])
    expect(listed[0]?.assigneeName).toBe('eli')
    expect((await tracker.get('TSK-2')).assignee).toBe('amy')
  })

  it("takes everyone's when the source names nobody, and lists the source's people", async () => {
    const tracker = sourced()
    expect(tracker.assignee).toBeUndefined()
    expect((await tracker.list('item', ['to-do']))[0]?.assignee).toBe('amy')
    expect(await tracker.people?.()).toEqual([
      { id: 'eli', name: 'eli', avatar: 'https://a/eli.png' },
    ])
  })
})

describe('syncSource against a list that lags (D154)', () => {
  it('reads the issue before taking a closed one still listed as reopened', async () => {
    const w = world({
      items: [['TSK-1', 'done']],
      links: [link(12, 'TSK-1', true)],
      issues: [issue(12, true)],
    })
    // Closed a moment ago, still in the list.
    w.source.list = async () => [issue(12)]
    await w.sync()
    expect(w.items.get('TSK-1')?.status).toBe('done')
    expect(w.links.get(`${URL}12`)?.closed).toBe(true)
  })
})
