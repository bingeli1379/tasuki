import { scopedStore } from '@tasuki/core'
import { createSqliteStore, migrate, openDatabase, STORE_MIGRATIONS } from '@tasuki/sqlite'
import { describe, expect, it } from 'vite-plus/test'

// The same store seen from two boards that both have a TSK-1 (D155).
function twoBoards() {
  const db = openDatabase(':memory:')
  migrate(db, STORE_MIGRATIONS)
  const store = createSqliteStore(db, { now: () => new Date('2026-12-05T08:00:00Z') })
  return { store, a: scopedStore(store, 'a'), b: scopedStore(store, 'b') }
}

const newRun = (target: string) => ({
  target,
  item: target,
  rule: 'split',
  agent: 'claude',
  attempt: 1,
  from: 'ready-to-split',
  workspace: '/w',
  leaseSeconds: 60,
})

describe('scopedStore (D155)', () => {
  it('keeps each board’s Runs apart, the same ref on both included', async () => {
    const { store, a, b } = twoBoards()
    const onA = await a.createRun(newRun('TSK-1'))
    const onB = await b.createRun(newRun('TSK-1'))
    expect(onA.target).toBe('TSK-1')
    expect((await a.liveRuns()).map((r) => r.id)).toEqual([onA.id])
    expect((await b.runsFor('TSK-1')).map((r) => r.id)).toEqual([onB.id])
    expect((await a.getRun(onA.id)).item).toBe('TSK-1')
    // The whole engine still counts both against its limits.
    expect(await store.liveRuns()).toHaveLength(2)
    await a.finishRun(onA.id, 'failed')
    expect((await a.latestRunsEndedIn('failed')).map((r) => r.target)).toEqual(['TSK-1'])
    expect(await b.latestRunsEndedIn('failed')).toEqual([])
  })

  it('gives each board its own flow, tracker and board documents, and shares the rest', async () => {
    const { a, b } = twoBoards()
    await a.saveSettings('flow', undefined, { on: 'a' }, 'eli')
    await b.saveSettings('instance', undefined, { poll: 1 }, 'eli')
    expect((await a.latestSettings('flow'))?.value).toEqual({ on: 'a' })
    expect(await b.latestSettings('flow')).toBeUndefined()
    expect((await a.latestSettings('instance'))?.value).toEqual({ poll: 1 })
    expect(await a.settingsHistory('tracker')).toEqual([])
  })

  it('keeps stations and source links apart, and shares the pause', async () => {
    const { a, b } = twoBoards()
    await a.setUnitStatus('TSK-1', undefined, { status: 'split-done' })
    expect(await a.unitStatuses(['TSK-1'])).toEqual({ 'TSK-1': { status: 'split-done' } })
    expect(await b.unitStatuses(['TSK-1'])).toEqual({})
    await b.saveSourceLink({
      issue: 'https://github.com/o/r/issues/1',
      ref: 'TSK-1',
      closed: false,
      assignees: [],
    })
    expect(await a.sourceLinks()).toEqual([])
    expect((await b.sourceLinks())[0]?.ref).toBe('TSK-1')
    await a.setPaused(true)
    expect(await b.isPaused()).toBe(true)
  })
})
