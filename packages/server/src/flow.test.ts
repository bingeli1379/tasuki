import {
  DEFAULT_WORKFLOW,
  InvalidInput,
  type Account,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import { describe, expect, it } from 'vite-plus/test'
import { createLiveFlow, DEFAULT_FLOW, defaultFlow, parseFlow } from './flow'

const ctx = { agents: ['fake'], defaultMaxAttempts: 3 }
const parse = (raw: unknown) => parseFlow(raw, ctx)

// The default stations with splitting, which split rules claim.
const workflow = { statuses: DEFAULT_WORKFLOW.statuses, roles: DEFAULT_WORKFLOW.roles }
const withRules = (rules: unknown[]) => ({ workflow, rules })

// A workflow whose first station is the entry and last the failure one.
const stations = (ids: string[], over: Record<string, unknown> = {}): Record<string, unknown> => ({
  statuses: ids.map((id) => ({ id })),
  roles: { entry: ids[0], failure: ids.at(-1) },
  ...over,
})

const split = {
  id: 'split',
  watch: 'ready-to-split',
  claim: 'splitting',
  agent: 'fake',
  outcomes: { succeeded: 'split-review', needs_input: 'needs-answers' },
}

describe('parseFlow', () => {
  it('the default on an agent carries the rules of the state machine, none on to-do or refining (D114)', () => {
    const flow = parse(defaultFlow('fake'))
    // What the engine itself ends a Run with goes to the failure station.
    const failure = { failed: 'blocked', max_attempts: 'blocked' }
    expect(flow.rules.map((r) => [r.id, r.watch, r.agent, r.outcomes])).toEqual([
      [
        'split',
        'ready-to-split',
        'fake',
        { ...failure, succeeded: 'split-review', needs_input: 'needs-answers' },
      ],
      [
        'execute',
        'in-progress',
        'fake',
        { ...failure, succeeded: 'in-review', blocked_manual: 'blocked', needs_input: 'blocked' },
      ],
    ])
  })

  it('the default is the default stations but splitting, keyed by logical name, with no rules', () => {
    const flow = parse(DEFAULT_FLOW)
    expect(flow.workflow.roles).toEqual({ entry: 'to-do', failure: 'blocked', done: 'done' })
    expect(flow.workflow.statuses.map((s) => s.id)).not.toContain('splitting')
    expect(flow.workflow.statuses.find((s) => s.id === 'in-review')).toEqual({
      id: 'in-review',
      name: 'In Review',
      handledBy: 'person',
      outcomes: ['in-progress', 'done'],
    })
    expect(flow.statuses.item?.['in-review']).toBe('in-review')
    expect(flow.statuses.task?.['to-do']).toBe('to-do')
    expect(flow.rules).toEqual([])
    expect(flow.holdLabel).toBe('hold')
  })

  it('reads the stations in the order listed, with names, keys and outcomes', () => {
    const flow = parse({
      workflow: {
        statuses: [
          { id: 'triage', key: '10001' },
          { id: 'ai-review', name: 'AI Review', handledBy: 'person', outcomes: ['shipped'] },
          { id: 'shipped' },
        ],
        roles: { entry: 'triage', failure: 'triage' },
        taskStatuses: { 'to-do': '10002' },
      },
    })
    expect(flow.workflow).toEqual({
      statuses: [
        { id: 'triage', name: 'Triage', outcomes: [] },
        { id: 'ai-review', name: 'AI Review', handledBy: 'person', outcomes: ['shipped'] },
        { id: 'shipped', name: 'Shipped', outcomes: [] },
      ],
      roles: { entry: 'triage', failure: 'triage' },
    })
    // Without a key the tracker stores the logical name, so a new display name moves nothing.
    expect(flow.statuses).toEqual({
      item: { triage: '10001', 'ai-review': 'ai-review', shipped: 'shipped' },
      task: { 'to-do': '10002' },
    })
  })

  it('keeps task statuses in task order, so the first of those sharing a key is the earliest step (D104)', () => {
    const flow = parse({
      workflow: {
        statuses: [{ id: 'a' }],
        roles: { entry: 'a', failure: 'a' },
        taskStatuses: {
          done: 'D',
          manual: 'P',
          'in-progress': 'P',
          'to-do': 'T',
          'in-review': 'P',
        },
      },
    })
    expect(Object.keys(flow.statuses.task ?? {})).toEqual([
      'to-do',
      'in-progress',
      'in-review',
      'manual',
      'done',
    ])
  })

  it.each([
    [undefined, 'the flow must be an object'],
    [{ workflow, statuses: [] }, 'statuses: not part of the flow'],
    [{}, 'workflow is required'],
    [{ workflow: { statuses: [] } }, 'workflow.statuses must list at least one status'],
    [{ workflow: stations(['Triage']) }, 'workflow.statuses[0].id must be a kebab-case name'],
    [{ workflow: stations(['a', 'a']) }, 'workflow.statuses: a is listed twice'],
    [
      {
        workflow: {
          ...stations(['a', 'b']),
          statuses: [{ id: 'a', handledBy: 'engine' }, { id: 'b' }],
        },
      },
      'workflow.statuses[0] (a).handledBy can only be person',
    ],
    [
      {
        workflow: {
          ...stations(['a', 'b']),
          statuses: [{ id: 'a', outcomes: ['c'] }, { id: 'b' }],
        },
      },
      'workflow.statuses (a).outcomes: status "c" is not in workflow.statuses',
    ],
    [
      {
        workflow: {
          ...stations(['a', 'b']),
          statuses: [{ id: 'a', outcomes: ['a'] }, { id: 'b' }],
        },
      },
      'workflow.statuses (a).outcomes: a must be another status',
    ],
    [
      { workflow: { ...stations(['a', 'b']), statuses: [{ id: 'a', outcomes: { Go: 'b' } }] } },
      'workflow.statuses[0] (a).outcomes must list statuses',
    ],
    [
      { workflow: { ...stations(['a', 'b']), statuses: [{ id: 'a', outcomes: ['b', 'b'] }] } },
      'workflow.statuses[0] (a).outcomes lists a status twice',
    ],
    [{ workflow: { statuses: [{ id: 'a' }] } }, 'workflow.roles is required'],
    [
      { workflow: stations(['a'], { roles: { failure: 'a' } }) },
      'workflow.roles.entry is required',
    ],
    [
      { workflow: stations(['a'], { roles: { entry: 'a', failure: 'z' } }) },
      'workflow.roles.failure: status "z" is not in workflow.statuses',
    ],
    [
      { workflow: stations(['a'], { roles: { entry: 'a', failure: 'a', start: 'a' } }) },
      'workflow.roles.start: not a role',
    ],
    [
      { workflow: stations(['a'], { taskStatuses: { doing: 'D' } }) },
      'workflow.taskStatuses: unknown status doing',
    ],
    [
      { workflow: stations(['a'], { taskStatuses: { 'to-do': '' } }) },
      "workflow.taskStatuses.to-do must be the tracker's status",
    ],
    [{ workflow, labels: { hold: 'on hold' } }, 'labels.hold must be one word with no spaces'],
  ])('refuses a flow that cannot work: %j', (raw, message) => {
    expect(() => parse(raw)).toThrow(new InvalidInput(message).message)
    expect(() => parse(raw)).toThrow(InvalidInput)
  })

  it('lets stations share a tracker key, keeping their order (D104)', () => {
    const flow = parse({
      workflow: {
        statuses: [
          { id: 'refining', key: 'K' },
          { id: 'split-done', key: 'K' },
          { id: 'done', key: 'D' },
        ],
        roles: { entry: 'refining', failure: 'done' },
      },
    })
    expect(Object.entries(flow.statuses.item ?? {})).toEqual([
      ['refining', 'K'],
      ['split-done', 'K'],
      ['done', 'D'],
    ])
  })

  it('reads rules, filling maxAttempts from the file, both switches off and no prompt (D109)', () => {
    expect(parse(withRules([split])).rules).toEqual([
      {
        ...split,
        // From the failure role.
        outcomes: { ...split.outcomes, failed: 'blocked', max_attempts: 'blocked' },
        maxAttempts: 3,
        dispatch: false,
        prompt: '',
        session: 'fresh',
      },
    ])
    expect(
      parseFlow(withRules([split]), { ...ctx, defaultMaxAttempts: 5 }).rules[0]?.maxAttempts,
    ).toBe(5)
  })

  it('takes the prompt as written, and the hold label from labels.hold', () => {
    const flow = parse({
      ...withRules([{ ...split, prompt: 'Split {{item.ref}}.', session: 'per-item' }]),
      labels: { hold: 'tasuki-hold' },
    })
    expect(flow.rules[0]).toMatchObject({ prompt: 'Split {{item.ref}}.', session: 'per-item' })
    expect(flow.holdLabel).toBe('tasuki-hold')
  })

  it('reads its own outcomes as declared, then the ones every rule has', () => {
    const review = {
      id: 'ai-review',
      watch: 'in-review',
      agent: 'fake',
      outcomes: { succeeded: 'done', changes: 'in-progress' },
    }
    const [rule] = parse(withRules([review])).rules
    expect(Object.entries(rule?.outcomes ?? {})).toEqual([
      ['succeeded', 'done'],
      ['changes', 'in-progress'],
      ['needs_input', 'blocked'],
      ['failed', 'blocked'],
      ['max_attempts', 'blocked'],
    ])
  })

  it.each([
    [
      { ...split, watch: 'ready' },
      'rules[0] (split).watch: status "ready" is not in workflow.statuses',
    ],
    [{ ...split, claim: 'ready-to-split' }, 'rules[0] (split).claim must differ from watch'],
    [{ ...split, agent: 'claude' }, `rules[0] (split).agent: no agent "claude" on the Agents page`],
    // A rule saved before D109 meets the ordinary check, nothing that reads its mode.
    [{ ...split, mode: 'split' }, 'rules[0] (split).mode: not a rule field'],
    [
      { ...split, outcomes: { needs_input: 'needs-answers' } },
      'rules[0] (split).outcomes.succeeded is required',
    ],
    [{ ...split, dispatch: 'yes' }, 'rules[0] (split).dispatch must be true or false'],
    // A rule saved before D123 meets the ordinary check too.
    [{ ...split, needsFeedback: true }, 'rules[0] (split).needsFeedback: not a rule field'],
    [
      { ...split, outcomes: { ...split.outcomes, cancelled: 'done' } },
      'rules[0] (split).outcomes.cancelled: the item does not move on it',
    ],
    [
      { ...split, outcomes: { ...split.outcomes, 'Looks good': 'done' } },
      'rules[0] (split).outcomes.Looks good: a name such as needs_design',
    ],
    [
      { ...split, outcomes: { ...split.outcomes, approve: 'approved' } },
      'rules[0] (split).outcomes.approve: status "approved" is not in workflow.statuses',
    ],
    [
      { ...split, maxAttempts: 0 },
      'rules[0] (split).maxAttempts must be a whole number of at least 1',
    ],
    [{ ...split, session: 'always' }, 'rules[0] (split).session must be one of fresh, per-item'],
    [{ ...split, prompt: 3 }, 'rules[0] (split).prompt must be text'],
    // The default has no splitting: a rule claiming it needs a station for it.
    [split, 'rules[0] (split).claim: status "splitting" is not in workflow.statuses', DEFAULT_FLOW],
  ])('refuses a rule that cannot work: %j', (rule, message, base: object = { workflow }) => {
    expect(() => parse({ ...base, rules: [rule] })).toThrow(message)
  })

  it('refuses any rule but a dispatch one unless every task status is mapped, since its agent may make and walk tasks (D109)', () => {
    const raw = {
      workflow: stations(['refining', 'in-progress', 'in-review', 'blocked'], {
        taskStatuses: { 'to-do': 'T', manual: 'M', done: 'D' },
      }),
      rules: [
        {
          id: 'execute',
          watch: 'in-progress',
          agent: 'fake',
          outcomes: { succeeded: 'in-review', needs_input: 'blocked', blocked_manual: 'blocked' },
        },
      ],
    }
    expect(() => parse(raw)).toThrow(
      'workflow.taskStatuses must map in-progress, in-review: rule execute runs tasks',
    )
  })

  it('keeps a dispatch rule to what the engine can reach, and maps the four task statuses it moves (D102)', () => {
    const dispatch = {
      id: 'dispatch',
      watch: 'in-progress',
      agent: 'fake',
      dispatch: true,
      outcomes: { succeeded: 'in-review', blocked_manual: 'blocked' },
    }
    expect(parse(withRules([dispatch])).rules[0]).toMatchObject({ dispatch: true, prompt: '' })
    expect(() => parse(withRules([{ ...dispatch, outcomes: { succeeded: 'in-review' } }]))).toThrow(
      'rules[0] (dispatch).outcomes.blocked_manual is required on a dispatch rule',
    )
    expect(() => parse(withRules([{ ...dispatch, claim: 'refining' }]))).toThrow(
      'rules[0] (dispatch).claim: a dispatch rule keeps the item in watch',
    )
    expect(() =>
      parse(withRules([{ ...dispatch, outcomes: { ...dispatch.outcomes, approve: 'done' } }])),
    ).toThrow(
      'rules[0] (dispatch).outcomes.approve: a dispatch rule ends only on succeeded or blocked_manual',
    )
    expect(() =>
      parse({
        workflow: stations(['refining', 'in-progress', 'in-review', 'blocked'], {
          taskStatuses: { 'to-do': 'T', manual: 'M', 'in-review': 'R' },
        }),
        rules: [dispatch],
      }),
    ).toThrow('workflow.taskStatuses must map in-progress, done: rule dispatch runs tasks')
  })

  it('refuses two rules watching the same status, or with the same name', () => {
    expect(() => parse(withRules([split, { ...split, id: 'again' }]))).toThrow(
      'rules: split and again both watch ready-to-split',
    )
    expect(() => parse(withRules([split, { ...split, watch: 'refining' }]))).toThrow(
      'rules: two rules are called split',
    )
  })

  const splitStations = ['refining', 'ready-to-split', 'splitting', 'split-review', 'needs-answers']

  it('sends needs_input, failed and max_attempts to the failure station unless the rule says otherwise', () => {
    const raw = {
      workflow: stations(splitStations, { roles: { entry: 'refining', failure: 'refining' } }),
      rules: [
        split,
        {
          ...split,
          id: 'own',
          watch: 'refining',
          outcomes: { ...split.outcomes, failed: 'needs-answers' },
        },
        { ...split, id: 'bare', watch: 'needs-answers', outcomes: { succeeded: 'split-review' } },
      ],
    }
    expect(
      parse(raw).rules.map((r) => [
        r.outcomes.needs_input,
        r.outcomes.failed,
        r.outcomes.max_attempts,
      ]),
    ).toEqual([
      ['needs-answers', 'refining', 'refining'],
      ['needs-answers', 'needs-answers', 'refining'],
      ['refining', 'refining', 'refining'],
    ])
  })
})

describe('saving a flow with stations the tracker lacks', () => {
  it('saves it and keeps what is left unmatched, so the engine still waits (D91)', async () => {
    const raw = defaultFlow('fake')
    const live = createLiveFlow(ctx, { flow: parse(raw), raw })
    const store = {
      saveSettings: async (_doc: string, expected: number | undefined, value: unknown) => ({
        version: (expected ?? 0) + 1,
        value,
        savedBy: 'Eli',
        savedAt: '2026-12-04T00:00:00Z',
      }),
    } as unknown as StorePort
    // A tracker holding only the entry station's key.
    const tracker = {
      listStatuses: async (kind: string) =>
        kind === 'item' ? [{ key: 'to-do', name: 'To Do' }] : [],
      list: async () => [],
    } as unknown as TrackerPort
    const admin: Account = {
      userId: 'u',
      username: 'eli',
      displayName: 'Eli',
      access: 'admin',
      disabled: false,
      createdAt: '2026-12-04T00:00:00Z',
    }
    const saved = await live.save({ tracker, store }, admin, undefined, raw)
    expect(saved.version).toBe(1)
    expect(live.unmatched).toContain('refining')
    expect(live.unmatched).not.toContain('to-do')
  })
})
