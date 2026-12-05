import { createStatusMap, NotFound, type TrackerPort } from '@tasuki/core'
import { describeTrackerContract } from '@tasuki/testkit'
import { existsSync } from 'node:fs'
import { describe, expect, it, vi } from 'vite-plus/test'
import {
  createClient,
  createFetch,
  JiraHttpError,
  type JiraFetch,
  type JiraRequest,
} from './client'
import { JIRA_FORM } from './form'
import { parseOptions } from './options'
import { allowsMove, createJiraTracker } from './tracker'

describe('jira-cloud allowsMove', () => {
  const workflow = {
    name: 'w',
    statuses: [],
    transitions: [
      { type: 'INITIAL' as const, toStatusReference: '1' },
      { type: 'GLOBAL' as const, toStatusReference: '2' },
      { type: 'DIRECTED' as const, toStatusReference: '3', links: [{ fromStatusReference: '2' }] },
    ],
  }

  it('a global transition is open from anywhere, a directed one from its links only', () => {
    expect(allowsMove(workflow, '3', '2')).toBe(true)
    expect(allowsMove(workflow, '2', '3')).toBe(true)
    expect(allowsMove(workflow, '1', '3')).toBe(false)
    expect(allowsMove(workflow, '2', '1')).toBe(false)
  })
})

describe('jira-cloud reads on the way to a start', () => {
  // A start lists each kind's statuses and runs doctor back to back, and each of those reads
  // the project's statuses and its boards. Read once and shared, or every start waits on the
  // same Jira round trips three times over.
  const fake = () => {
    const asked: string[] = []
    let clock = 0
    const jira = (async (method: string, path: string) => {
      asked.push(`${method} ${path}`)
      if (path === '/project/S') return { id: '100' }
      if (path === '/project/S/statuses')
        return [
          { id: '10', statuses: [{ id: '1', name: 'To Do' }] },
          { id: '11', statuses: [{ id: '2', name: 'To Do' }] },
        ]
      if (path.startsWith('/rest/agile/1.0/board?'))
        return {
          values: [
            { id: 7, name: 'S board' },
            { id: 8, name: 'Other' },
          ],
        }
      if (path.startsWith('/rest/agile/1.0/board/'))
        return { columnConfig: { columns: [{ name: 'To Do', statuses: [{ id: '1' }] }] } }
      if (path === '/workflows')
        return {
          workflows: [
            {
              name: 'w',
              statuses: [{ statusReference: '1' }, { statusReference: '2' }],
              transitions: [],
            },
          ],
        }
      throw new Error(`unexpected ${method} ${path}`)
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(clock) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: { todo: '1' }, task: { 'to-do': '2' } }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10'], task: '11' },
        dependencyLinkType: '1',
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    return { tracker, asked, later: (ms: number) => (clock += ms) }
  }
  const start = async (tracker: TrackerPort) => {
    await tracker.listStatuses?.('item')
    await tracker.listStatuses?.('task')
    return tracker.doctor?.([{ kind: 'task', from: 'to-do', to: 'to-do' }])
  }

  it('asks Jira for each thing once, and finds the same', async () => {
    const { tracker, asked } = fake()
    const findings = await start(tracker)
    expect(asked.filter((a, i) => asked.indexOf(a) !== i)).toEqual([])
    expect(findings).toEqual([
      {
        level: 'error',
        message: 'task to-do → to-do: workflow "w" has no transition from status 2 to 2',
      },
      {
        level: 'warning',
        message:
          'board "S board" has no column for task status to-do (2): those cards do not show on it',
      },
      {
        level: 'warning',
        message:
          'board "Other" has no column for task status to-do (2): those cards do not show on it',
      },
    ])
  })

  it('reads them again a little later, so a column moved in Jira shows on the next look', async () => {
    const { tracker, asked, later } = fake()
    await start(tracker)
    const first = asked.length
    later(10_000)
    await tracker.listStatuses?.('item')
    expect(asked.slice(first)).toContain('GET /project/S/statuses')
  })
})

describe('jira-cloud people', () => {
  it('lists the people with their avatar, leaving apps out', async () => {
    const jira = (async (_method: string, path: string) => {
      if (!path.startsWith('/user/assignable/search?project=S'))
        throw new Error(`unexpected ${path}`)
      return [
        {
          accountId: 'a1',
          displayName: 'Eli',
          accountType: 'atlassian',
          avatarUrls: { '24x24': 'https://cdn/eli-24.png', '48x48': 'https://cdn/eli-48.png' },
        },
        { accountId: 'a2', displayName: 'No Face', accountType: 'atlassian' },
        { accountId: 'bot', displayName: 'Automation', accountType: 'app' },
      ]
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(0) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: { todo: '1' } }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10'], task: '11' },
        dependencyLinkType: '1',
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    expect(await tracker.people?.()).toEqual([
      { id: 'a1', name: 'Eli', avatar: 'https://cdn/eli-48.png' },
      { id: 'a2', name: 'No Face' },
    ])
  })
})

describe('jira-cloud on a board with sprints (D140)', () => {
  // A fake Jira: one board, its sprints as given; records the JQL searched and what was moved.
  const fake = (active: number[] | 'none') => {
    const searched: string[] = []
    const posted: { path: string; body: unknown }[] = []
    let clock = 0
    const issue = {
      key: 'S-1',
      fields: {
        summary: 's',
        description: null,
        status: { id: '1' },
        labels: [],
        issuetype: { id: '10' },
        project: { key: 'S' },
        updated: '2026-12-04T07:00:00.000+0000',
      },
    }
    const jira = (async (method: string, path: string, body?: unknown) => {
      if (path.startsWith('/rest/agile/1.0/board?')) return { values: [{ id: 7 }] }
      if (path.startsWith('/rest/agile/1.0/board/7/sprint')) {
        if (active === 'none') throw new JiraHttpError('此看板不支援衝刺', 400)
        return { values: active.map((id) => ({ id })) }
      }
      if (path === '/search/jql') {
        searched.push((body as { jql: string }).jql)
        return { issues: [issue] }
      }
      if (method === 'POST' && path === '/issue') return { key: 'S-1' }
      if (method === 'GET' && path.startsWith('/issue/S-1')) return issue
      posted.push({ path, body })
      return {}
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(clock) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: { todo: '1' }, task: { 'to-do': '1' } }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10'], task: '11' },
        dependencyLinkType: '1',
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    const later = (ms: number) => {
      clock += ms
    }
    return { tracker, searched, posted, later }
  }

  it('lists only the items of the sprints under way, and puts a new item in one', async () => {
    const { tracker, searched, posted } = fake([41, 42])
    await tracker.list('item', ['todo'])
    await tracker.list('task', ['to-do'])
    expect(searched[0]).toContain('AND sprint in (41, 42)')
    // Tasks follow their item.
    expect(searched[1]).not.toContain('sprint')
    await tracker.createItem({ title: 's', body: '', status: 'todo' })
    expect(posted).toContainEqual({
      path: '/rest/agile/1.0/sprint/41/issue',
      body: { issues: ['S-1'] },
    })
  })

  it('shows no items while no sprint is under way, and every item on a board without sprints', async () => {
    const between = fake([])
    expect(await between.tracker.list('item', ['todo'])).toEqual([])
    expect(between.searched).toEqual([])
    const kanban = fake('none')
    expect(await kanban.tracker.list('item', ['todo'])).toHaveLength(1)
    expect(kanban.searched[0]).not.toContain('sprint')
    await kanban.tracker.createItem({ title: 's', body: '', status: 'todo' })
    expect(kanban.posted).toEqual([])
  })

  it('asks for the sprints again only after a minute', async () => {
    const { tracker, searched, later } = fake([41])
    await tracker.list('item', ['todo'])
    later(59_000)
    await tracker.list('item', ['todo'])
    expect(searched).toHaveLength(2)
    later(2_000)
    await tracker.list('item', ['todo'])
    expect(searched).toHaveLength(3)
  })
})

describe('jira-cloud after people changed things in Jira (D153)', () => {
  const adf = (text: string) => ({
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  })
  // A fake Jira: one board with the sprints given, S-1 in sprint `sprintOf`, O-1 in another
  // project, and nothing else.
  const fake = (active: number[], sprintOf: number | null, paragraphFields?: string[]) => {
    const asked: string[] = []
    const issue = (key: string, project: string) => ({
      key,
      fields: {
        summary: 's',
        description: adf('body'),
        status: { id: '9', name: '審核中' },
        labels: [],
        issuetype: { id: '10' },
        project: { key: project },
        customfield_1: adf('done when it ships'),
        customfield_2: null,
      },
    })
    const jira = (async (method: string, path: string) => {
      asked.push(`${method} ${path}`)
      if (path.startsWith('/rest/agile/1.0/board?')) return { values: [{ id: 7 }] }
      if (path.startsWith('/rest/agile/1.0/board/7/sprint'))
        return { values: active.map((id) => ({ id })) }
      if (path.startsWith('/rest/agile/1.0/issue/S-1'))
        return { fields: { sprint: sprintOf === null ? null : { id: sprintOf } } }
      if (path === '/field')
        return [
          { id: 'customfield_1', name: 'Acceptance criteria' },
          { id: 'customfield_2', name: 'Notes' },
        ]
      if (path.startsWith('/issue/S-1?')) return issue('S-1', 'S')
      if (path.startsWith('/issue/O-1?')) return issue('O-1', 'O')
      throw new JiraHttpError('Issue does not exist', 404)
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(0) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: { todo: '1' }, task: { 'to-do': '2' } }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10'], task: '11' },
        dependencyLinkType: '1',
        ...(paragraphFields === undefined ? {} : { paragraphFields }),
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    return { tracker, asked }
  }

  it('tells an item in a sprint under way from one taken out of it', async () => {
    expect(await fake([41], 41).tracker.inScope?.('S-1')).toBe(true)
    expect(await fake([41], null).tracker.inScope?.('S-1')).toBe(false)
    expect(await fake([41], 42).tracker.inScope?.('S-1')).toBe(false)
  })

  it('counts every item while no sprint is under way, without asking about the item', async () => {
    const { tracker, asked } = fake([], null)
    expect(await tracker.inScope?.('S-1')).toBe(true)
    expect(asked.some((a) => a.includes('/rest/agile/1.0/issue/'))).toBe(false)
  })

  it('tells an issue that is gone from one that is no longer tasuki’s', async () => {
    const { tracker } = fake([], null)
    const gone = await tracker.get('S-9').catch((e: unknown) => e)
    expect(gone).toBeInstanceOf(NotFound)
    expect((gone as NotFound).foreign).toBe(false)
    const foreign = await tracker.get('O-1').catch((e: unknown) => e)
    expect(foreign).toBeInstanceOf(NotFound)
    expect((foreign as NotFound).foreign).toBe(true)
  })

  it('names a status no station is keyed to as Jira does', async () => {
    const unit = await fake([], null).tracker.get('S-1')
    expect(unit.status).toBe('9')
    expect(unit.statusName).toBe('審核中')
  })

  it('reads the paragraph fields picked under their names, leaving empty ones out', async () => {
    const { tracker, asked } = fake([], null, ['customfield_1', 'customfield_2'])
    const unit = await tracker.get('S-1')
    expect(unit.body).toBe('body')
    expect(unit.sections).toEqual([{ name: 'Acceptance criteria', body: 'done when it ships' }])
    expect(asked.find((a) => a.startsWith('GET /issue/S-1?'))).toContain(
      'customfield_1,customfield_2',
    )
    await tracker.get('S-1')
    expect(asked.filter((a) => a === 'GET /field')).toHaveLength(1)
    // None picked: no field list asked for, no sections.
    const plain = fake([], null)
    expect((await plain.tracker.get('S-1')).sections).toBeUndefined()
    expect(plain.asked).not.toContain('GET /field')
  })
})

// Runs against a real Jira test project only from `pnpm test:jira`, which sets TASUKI_TEST_JIRA,
// and with the JIRA_* settings in the repo-root .env (D145). `pnpm test` never touches it.
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const env = process.env
const configured = [
  'JIRA_BASE_URL',
  'JIRA_EMAIL',
  'JIRA_API_TOKEN',
  'JIRA_TEST_PROJECT',
  'JIRA_TEST_ITEM_TYPE',
  'JIRA_TEST_ITEM_STATUSES',
  'JIRA_TEST_TASK_TYPE',
  'JIRA_TEST_TASK_STATUSES',
  'JIRA_TEST_LINK_TYPE',
].every((k) => env[k])

if (configured && env['TASUKI_TEST_JIRA'] === '1') {
  // Each test is a few round trips to Jira; several take 5 to 15 seconds.
  vi.setConfig({ testTimeout: 60_000 })
  const options = parseOptions({
    baseUrl: env['JIRA_BASE_URL'],
    email: env['JIRA_EMAIL'],
    apiToken: env['JIRA_API_TOKEN'],
    project: env['JIRA_TEST_PROJECT'],
    issueTypes: { items: [env['JIRA_TEST_ITEM_TYPE'] ?? ''], task: env['JIRA_TEST_TASK_TYPE'] },
    dependencyLinkType: env['JIRA_TEST_LINK_TYPE'],
  })
  const jiraFetch = createFetch(options)
  const jira = createClient(jiraFetch)
  // Logical status -> Jira status id, as JSON.
  const mapping = {
    item: JSON.parse(String(env['JIRA_TEST_ITEM_STATUSES'])) as Record<string, string>,
    task: JSON.parse(String(env['JIRA_TEST_TASK_STATUSES'])) as Record<string, string>,
  }
  const ctx = {
    clock: { now: () => new Date() },
    configDir: '',
    dataDir: '',
    statuses: createStatusMap(mapping),
  }

  describe('jira-cloud form', () => {
    it('looks up the ids the settings page offers from the address, the token and the project (D105)', async () => {
      const choices = await JIRA_FORM.choices?.({
        ...options,
        project: options.project.toLowerCase(),
      })
      const values = (key: string) => choices?.[key]?.map((c) => c.value)
      expect(values('issueTypes.items')).toContain(options.issueTypes.items[0])
      expect(values('issueTypes.task')).toContain(options.issueTypes.task)
      expect(values('issueTypes.items')).not.toContain(options.issueTypes.task)
      expect(values('dependencyLinkType')).toEqual([options.dependencyLinkType])
    })

    it('asks for what is missing before asking Jira', async () => {
      await expect(JIRA_FORM.choices?.({ baseUrl: options.baseUrl })).rejects.toThrow(
        'fill in project first',
      )
    })
  })

  describe('jira-cloud listStatuses', () => {
    it('lists, per kind, the statuses its issue type can be in, by id', async () => {
      const tracker = createJiraTracker(ctx, options, jira, jiraFetch)
      for (const kind of ['item', 'task'] as const) {
        const listed = await tracker.listStatuses?.(kind)
        expect(listed?.map((s) => s.key)).toEqual(
          expect.arrayContaining(Object.values(mapping[kind])),
        )
        expect(listed?.every((s) => s.name !== '')).toBe(true)
      }
    })

    it('names the board column a status sits in, which is what people in Jira call it', async () => {
      const listed =
        (await createJiraTracker(ctx, options, jira, jiraFetch).listStatuses?.('item')) ?? []
      const placed = listed.filter((s) => s.column !== undefined)
      expect(placed.length).toBeGreaterThan(0)
      expect(placed.every((s) => s.column !== '')).toBe(true)
    })
  })

  describe('jira-cloud doctor', () => {
    it('finds every move allowed and every status on the board, in the test project', async () => {
      const tracker = createJiraTracker(ctx, options, jira, jiraFetch)
      expect(
        await tracker.doctor?.([
          { kind: 'item', from: 'ready-to-split', to: 'split-review' },
          { kind: 'task', from: 'to-do', to: 'in-progress' },
        ]),
      ).toEqual([])
    })
  })

  describe('jira-cloud with an assignee (D133)', () => {
    it('offers the people to pick, and keeps their engine’s heartbeat apart from everyone’s', async () => {
      const people = (await JIRA_FORM.choices?.(options))?.['assignee'] ?? []
      const someone = people[0]?.value
      if (someone === undefined) throw new Error('the test project needs someone assignable')
      const theirs = createJiraTracker(ctx, { ...options, assignee: someone }, jira, jiraFetch)
      const everyone = createJiraTracker(ctx, options, jira, jiraFetch)
      expect(theirs.assignee).toBe(someone)
      expect(everyone.assignee).toBeUndefined()
      const beat = {
        engineId: 'contract-theirs',
        lastSeen: '2026-11-22T10:00:00.000Z',
        assignee: someone,
      }
      await theirs.writeHeartbeat?.(beat)
      try {
        expect(await everyone.readHeartbeats?.()).toContainEqual(beat)
        // Clearing everyone's leaves theirs: each sits under its own key.
        await everyone.writeHeartbeat?.(undefined)
        expect(await everyone.readHeartbeats?.()).toContainEqual(beat)
      } finally {
        await theirs.writeHeartbeat?.(undefined)
      }
      expect((await everyone.readHeartbeats?.())?.map((b) => b.engineId)).not.toContain(
        'contract-theirs',
      )
    })
  })

  describe('jira-cloud times (D140)', () => {
    it('reads when the issue last changed, and when its status last did, on Jira’s clock', async () => {
      const tracker = createJiraTracker(ctx, options, jira, jiraFetch)
      const item = await tracker.createItem({ title: 'times', body: '', status: 'refining' })
      try {
        expect(item.updatedAt).toBeDefined()
        const moved = await tracker.transition(item.ref, 'refining', 'in-progress')
        const changed = await tracker.lastStatusChange?.(item.ref)
        expect(changed).toBeDefined()
        expect(Date.parse(changed ?? '')).toBeGreaterThanOrEqual(Date.parse(item.updatedAt ?? ''))
        expect(Date.parse(changed ?? '')).toBeLessThanOrEqual(Date.parse(moved.updatedAt ?? ''))
      } finally {
        await jira('DELETE', `/issue/${item.ref}`)
      }
    })
  })

  describeTrackerContract('jira-cloud', () => {
    const inner = createJiraTracker(ctx, options, jira, jiraFetch)
    const created: string[] = []
    const tracker: TrackerPort = {
      ...inner,
      createItem: async (item) => {
        const unit = await inner.createItem(item)
        created.push(unit.ref)
        return unit
      },
    }
    const teardown = async (): Promise<void> => {
      // A test may have deleted its item already.
      await Promise.all(
        created.map((ref) =>
          jira('DELETE', `/issue/${ref}?deleteSubtasks=true`).catch((e: unknown) => {
            if (!(e instanceof JiraHttpError && e.status === 404)) throw e
          }),
        ),
      )
    }
    return Promise.resolve({ tracker, teardown })
  })
} else {
  describe('TrackerPort contract: jira-cloud', () => {
    it.skip('needs JIRA_* settings in the repo-root .env', () => {})
  })
}

describe('jira-cloud with several issue types for items (D152)', () => {
  // Story (10) and Task (12) are items; Subtask (11) and Spike (13) are sub-task types.
  const fake = (workflows = 1) => {
    const searched: string[] = []
    const posted: { path: string; body: unknown }[] = []
    const issue = (key: string, type: string, subtask: boolean) => ({
      key,
      fields: {
        summary: 's',
        description: null,
        status: { id: '1' },
        labels: [],
        issuetype: { id: type, subtask },
        project: { key: 'S' },
        updated: '2026-12-04T07:00:00.000+0000',
      },
    })
    const issues: Record<string, ReturnType<typeof issue>> = {
      'S-1': issue('S-1', '12', false),
      'S-2': issue('S-2', '13', true),
      'S-3': issue('S-3', '20', false),
    }
    const jira = (async (method: string, path: string, body?: unknown) => {
      if (path === '/project/S') return { id: '100', style: 'next-gen', issueTypes: [] }
      if (path === '/project/S/statuses')
        return [
          {
            id: '10',
            statuses: [
              { id: '1', name: 'To Do' },
              { id: '2', name: 'Review' },
            ],
          },
          { id: '12', statuses: [{ id: '1', name: 'To Do' }] },
          { id: '11', statuses: [{ id: '1', name: 'To Do' }] },
        ]
      if (path.startsWith('/rest/agile/1.0/board')) return { values: [] }
      if (path === '/search/jql') {
        searched.push((body as { jql: string }).jql)
        return { issues: [] }
      }
      if (path.startsWith('/workflows?expand'))
        return {
          statuses: [],
          workflows: Array.from({ length: workflows }, (_, i) => ({
            id: `w${i}`,
            version: {},
            statuses: [],
            transitions: [],
          })),
        }
      if (method === 'POST' && path === '/issue') {
        posted.push({ path, body })
        return { key: 'S-1' }
      }
      const key = /^\/issue\/(S-\d+)/.exec(path)?.[1]
      if (method === 'GET' && key !== undefined && issues[key]) return issues[key]
      throw new Error(`unexpected ${method} ${path}`)
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(0) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: { todo: '1' }, task: { 'to-do': '1' } }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10', '12'], task: '11' },
        dependencyLinkType: '1',
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    return { tracker, searched, posted }
  }

  it('lists items of every type picked, and tasks of every sub-task type', async () => {
    const { tracker, searched } = fake()
    await tracker.list('item', ['todo'])
    await tracker.list('task', ['to-do'])
    expect(searched[0]).toContain('issuetype in (10, 12)')
    expect(searched[1]).toContain('issuetype in subTaskIssueTypes()')
  })

  it('reads an item of the second type, and a sub-task of another type as a task', async () => {
    const { tracker } = fake()
    expect((await tracker.get('S-1')).kind).toBe('item')
    expect((await tracker.get('S-2')).kind).toBe('task')
    await expect(tracker.get('S-3')).rejects.toThrow()
  })

  it('offers only the statuses every item type has, and makes a new item as the first type', async () => {
    const { tracker, posted } = fake()
    expect((await tracker.listStatuses?.('item'))?.map((s) => s.key)).toEqual(['1'])
    await tracker.createItem({ title: 's', body: '', status: 'todo' })
    expect(posted[0]?.body).toMatchObject({ fields: { issuetype: { id: '10' } } })
  })

  it('will not push when the item types use workflows of their own', async () => {
    const { tracker } = fake(2)
    await expect(tracker.pushStatuses?.([], true)).rejects.toThrow(
      'the issue types for items use 2 workflows in S',
    )
  })
})

describe('jira-cloud pushes the stations and task statuses (D149)', () => {
  // A team-managed project holding To Do and Ready to Split; a push adds what it lacks.
  const fake = () => {
    const statuses = [
      { id: '1', name: 'To Do', statusCategory: 'TODO', statusReference: '1' },
      { id: '2', name: 'Ready to Split', statusCategory: 'IN_PROGRESS', statusReference: '2' },
    ]
    const held = ['1', '2']
    const made: string[] = []
    const jira = (async (method: string, path: string, body?: unknown) => {
      if (path === '/project/S') return { id: '100', style: 'next-gen', issueTypes: [] }
      if (path.startsWith('/workflows?expand'))
        return {
          statuses,
          workflows: [
            {
              id: 'w',
              version: {},
              statuses: held.map((id) => ({ statusReference: id })),
              transitions: [],
            },
          ],
        }
      if (path === '/workflows/update') {
        const { statuses: sent } = body as { statuses: { name: string; statusReference: string }[] }
        for (const st of sent.filter((s) => !held.includes(s.statusReference))) {
          const id = String(900 + made.length)
          made.push(st.name)
          statuses.push({ id, name: st.name, statusCategory: 'IN_PROGRESS', statusReference: id })
          held.push(id)
        }
        return {}
      }
      if (path.startsWith('/rest/agile/1.0/board?')) return { values: [] }
      throw new Error(`unexpected ${method} ${path}`)
    }) as JiraRequest
    const tracker = createJiraTracker(
      {
        clock: { now: () => new Date(0) },
        configDir: '',
        dataDir: '',
        statuses: createStatusMap({ item: {}, task: {} }),
      },
      parseOptions({
        baseUrl: 'https://x.atlassian.net',
        email: 'e',
        apiToken: 't',
        project: 'S',
        issueTypes: { items: ['10'], task: '11' },
        dependencyLinkType: '1',
      }),
      jira,
      (() => Promise.reject(new Error('not used'))) as JiraFetch,
    )
    return { tracker, made }
  }
  const stations = [
    { kind: 'item' as const, id: 'to-do', name: 'To Do', category: 'todo' as const },
    {
      kind: 'item' as const,
      id: 'ready-to-split',
      name: 'Ready to Split',
      category: 'in-progress' as const,
    },
    { kind: 'item' as const, id: 'in-review', name: 'In Review', category: 'in-progress' as const },
    { kind: 'task' as const, id: 'to-do', name: 'To Do', category: 'todo' as const },
    { kind: 'task' as const, id: 'in-review', name: 'In Review', category: 'in-progress' as const },
    { kind: 'task' as const, id: 'manual', name: 'Manual', category: 'in-progress' as const },
  ]

  it('keys every one, matched by name or made, and makes a shared name once', async () => {
    const { tracker, made } = fake()
    const pushed = await tracker.pushStatuses?.(stations, false)
    expect(made).toEqual(['In Review', 'Manual'])
    expect(pushed?.keys).toEqual([
      { kind: 'item', id: 'to-do', key: '1' },
      { kind: 'item', id: 'ready-to-split', key: '2' },
      { kind: 'item', id: 'in-review', key: '900' },
      { kind: 'task', id: 'to-do', key: '1' },
      { kind: 'task', id: 'in-review', key: '900' },
      { kind: 'task', id: 'manual', key: '901' },
    ])
    expect(pushed?.added).toEqual([
      { name: 'In Review', key: '900' },
      { name: 'Manual', key: '901' },
    ])
  })

  it('previews what it would add, and the keys it can already tell, without changing Jira', async () => {
    const { tracker, made } = fake()
    const preview = await tracker.pushStatuses?.(stations, true)
    expect(made).toEqual([])
    expect(preview?.added).toEqual([{ name: 'In Review' }, { name: 'Manual' }])
    expect(preview?.keys.map((k) => `${k.kind} ${k.id}`)).toEqual([
      'item to-do',
      'item ready-to-split',
      'task to-do',
    ])
  })
})
