import { describe, expect, it } from 'vite-plus/test'
import { applyPicks, flowPicks } from './flow-apply'

// Two boards' flows as the settings page holds them (D155).
const jira = {
  workflow: {
    statuses: [
      { id: 'to-do', key: '10003' },
      { id: 'ready', key: '10006' },
      { id: 'review', key: '10004', handledBy: 'person', outcomes: ['done'] },
      { id: 'done', key: '10005' },
    ],
    roles: { entry: 'to-do', failure: 'to-do', done: 'done' },
  },
  rules: [
    { id: 'split', watch: 'ready', agent: 'claude', prompt: 'Split it.' },
    { id: 'old', watch: 'ready', agent: 'claude', prompt: 'Old.' },
  ],
  labels: { hold: 'hold' },
}
const github = {
  workflow: {
    statuses: [
      { id: 'to-do' },
      { id: 'ready' },
      { id: 'ai-review', name: 'AI Review' },
      { id: 'review', handledBy: 'person', outcomes: ['to-do', 'done'] },
      { id: 'done' },
    ],
    roles: { entry: 'to-do', failure: 'review', done: 'done' },
  },
  rules: [
    { id: 'split', watch: 'ready', agent: 'claude', prompt: 'Split it, small.' },
    { id: 'review', watch: 'ai-review', agent: 'codex', prompt: 'Review it.' },
  ],
  labels: { hold: 'paused' },
}

describe('taking parts of another board’s flow (D155)', () => {
  it('lists what differs, a tracker status alone never a difference', () => {
    expect(flowPicks(jira, github).map((p) => [p.id, p.text])).toEqual([
      ['station:ai-review', 'Add the status ai-review'],
      ['station:review', 'Change the status review'],
      ['roles', 'Take its roles'],
      ['rule:split', 'Change the rule split'],
      ['rule:review', 'Add the rule review'],
      ['rule:old', 'Remove the rule old'],
      ['hold', 'Take its hold label'],
    ])
    expect(flowPicks(jira, jira)).toEqual([])
    expect(
      flowPicks(jira, github)
        .find((p) => p.id === 'rule:split')
        ?.details.map((d) => d.text),
    ).toEqual(['Rule split prompt changed'])
  })

  it('takes only what is picked, keeping this board’s tracker statuses', () => {
    const taken = applyPicks(jira, github, [
      'station:ai-review',
      'station:review',
      'rule:review',
      'rule:old',
    ]) as typeof jira
    expect(taken.workflow.statuses).toEqual([
      { id: 'to-do', key: '10003' },
      { id: 'ready', key: '10006' },
      // New here, after the status it follows there, and mapped to nothing yet.
      { id: 'ai-review', name: 'AI Review' },
      { id: 'review', handledBy: 'person', outcomes: ['to-do', 'done'], key: '10004' },
      { id: 'done', key: '10005' },
    ])
    expect(taken.workflow.roles).toEqual(jira.workflow.roles)
    expect(taken.rules.map((r) => [r.id, r.prompt])).toEqual([
      ['split', 'Split it.'],
      ['review', 'Review it.'],
    ])
    expect(taken.labels).toEqual({ hold: 'hold' })
  })

  it('takes the roles, the hold label and the order when picked', () => {
    const reordered = {
      ...github,
      workflow: { ...github.workflow, statuses: [...github.workflow.statuses].reverse() },
    }
    expect(flowPicks(jira, reordered).some((p) => p.id === 'order')).toBe(true)
    const taken = applyPicks(jira, reordered, ['roles', 'hold', 'order']) as typeof jira
    expect(taken.workflow.statuses.map((s) => s.id)).toEqual(['done', 'review', 'ready', 'to-do'])
    expect(taken.workflow.roles.failure).toBe('review')
    expect(taken.labels.hold).toBe('paused')
  })
})
