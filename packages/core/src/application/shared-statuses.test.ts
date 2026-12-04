import { describe, expect, it } from 'vite-plus/test'
import type { Transition } from '../domain/transition'
import type { WorkUnit } from '../domain/work-unit'
import { storeStub } from '../testing/store-stub'
import { trackerStub } from '../testing/tracker-stub'
import { sameUnitStation, type UnitStation } from './ports/store'
import type { TrackerPort } from './ports/tracker'
import { withSharedStatuses } from './shared-statuses'
import { StatusConflict } from './status-conflict'
import { createStatusMap, type StatusMap } from './status-map'

// Jira-like: To Do holds refining and split-done, In Progress holds in-progress and reviewing.
const map = createStatusMap({
  item: {
    refining: 'todo',
    'split-done': 'todo',
    'in-progress': 'doing',
    reviewing: 'doing',
    done: 'done',
  },
  task: { 'to-do': 'todo', 'in-progress': 'doing', done: 'done' },
})

// timed: the tracker keeps when each unit last changed and when its status did, as Jira does.
function setup(statuses: StatusMap = map, timed = false) {
  const map = statuses
  let now = 0
  const at = (n: number) => new Date(Date.UTC(2026, 11, 4, 0, 0, n)).toISOString()
  const times = new Map<string, { updated: number; changed?: number }>()
  const touch = (ref: string, status: boolean) => {
    now += 1
    times.set(ref, { ...times.get(ref), updated: now, ...(status ? { changed: now } : {}) })
  }
  const asked: string[] = []
  // What the tracker holds: each unit's tracker key.
  const keys = new Map<string, { kind: 'item' | 'task'; key: string }>()
  const entries = new Map<string, UnitStation>()
  const calls: string[] = []
  let next = 1
  const unit = (ref: string): WorkUnit => {
    const held = keys.get(ref)
    if (held === undefined) throw new Error(`no ${ref}`)
    return {
      ref,
      kind: held.kind,
      title: ref,
      body: '',
      status: map.fromTracker(held.kind, held.key) ?? held.key,
      labels: [],
      version: '1',
      ...(timed ? { updatedAt: at(times.get(ref)?.updated ?? 0) } : {}),
    }
  }
  const doctored: Transition[][] = []
  const parents = new Map<string, string>()
  // Runs inside the tracker's move, before and after it takes effect.
  const hooks: {
    before?: (() => Promise<void>) | undefined
    after?: (() => Promise<void>) | undefined
  } = {}
  const tracker: TrackerPort = trackerStub({
    list: async (kind, statuses) => {
      const wanted = statuses.map((s) => map.toTracker(kind, s))
      return [...keys]
        .filter(([, h]) => h.kind === kind && wanted.includes(h.key))
        .map(([ref]) => unit(ref))
    },
    get: async (ref) => unit(ref),
    createItem: async (item) => {
      const ref = `T-${next++}`
      keys.set(ref, { kind: 'item', key: map.toTracker('item', item.status) })
      touch(ref, false)
      return unit(ref)
    },
    transition: async (ref, from, to) => {
      const held = keys.get(ref)
      if (held === undefined) throw new Error(`no ${ref}`)
      calls.push(`${ref} ${from} → ${to}`)
      await hooks.before?.()
      if (held.key !== map.toTracker(held.kind, from)) throw new StatusConflict(from, unit(ref))
      held.key = map.toTracker(held.kind, to)
      touch(ref, true)
      await hooks.after?.()
      return unit(ref)
    },
    createTask: async (item, task) => {
      const ref = `T-${next++}`
      keys.set(ref, { kind: 'task', key: map.toTracker('task', task.status) })
      parents.set(ref, item)
      return unit(ref)
    },
    children: async (item) => [...parents].filter(([, p]) => p === item).map(([ref]) => unit(ref)),
    deleteTask: async (ref) => void keys.delete(ref),
    ...(timed
      ? {
          lastStatusChange: async (ref: string) => {
            asked.push(ref)
            const changed = times.get(ref)?.changed
            return changed === undefined ? undefined : at(changed)
          },
        }
      : {}),
    deleteItem: async (ref) => void keys.delete(ref),
    doctor: async (transitions) => {
      doctored.push([...transitions])
      return []
    },
  })
  const store = storeStub({
    unitStatuses: async (refs) =>
      Object.fromEntries(
        refs.flatMap((r) => {
          const e = entries.get(r)
          return e === undefined ? [] : [[r, e]]
        }),
      ),
    setUnitStatus: async (ref, expected, next) => {
      if (!sameUnitStation(entries.get(ref), expected)) return false
      if (next === undefined) entries.delete(ref)
      else entries.set(ref, next)
      return true
    },
  })
  const shared = withSharedStatuses(tracker, store, map)
  const add = async (status: string) =>
    (await shared.createItem({ title: '', body: '', status })).ref
  // What a person does in the tracker itself.
  const person = {
    move: (ref: string, key: string) => {
      const held = keys.get(ref)
      if (held) held.key = key
      touch(ref, true)
    },
    comment: (ref: string) => touch(ref, false),
  }
  return { shared, keys, entries, calls, doctored, add, hooks, person, asked }
}

describe('withSharedStatuses (D104)', () => {
  it('moves inside a group in the store only, and reads the station back', async () => {
    const { shared, keys, entries, calls, add } = setup()
    const ref = await add('refining')
    expect((await shared.transition(ref, 'refining', 'split-done')).status).toBe('split-done')
    expect(calls).toEqual([])
    expect(keys.get(ref)?.key).toBe('todo')
    expect(entries.get(ref)).toEqual({ status: 'split-done' })
    expect((await shared.get(ref)).status).toBe('split-done')
    await shared.transition(ref, 'split-done', 'refining')
    expect(entries.has(ref)).toBe(false)
    expect((await shared.get(ref)).status).toBe('refining')
  })

  it('lists only the stations asked for, though the tracker holds them under one status', async () => {
    const { shared, add } = setup()
    const a = await add('refining')
    const b = await add('split-done')
    const refs = async (statuses: string[]) =>
      (await shared.list('item', statuses)).map((u) => `${u.ref} ${u.status}`)
    expect(await refs(['refining'])).toEqual([`${a} refining`])
    expect(await refs(['split-done'])).toEqual([`${b} split-done`])
    expect(await refs(['refining', 'split-done'])).toEqual([`${a} refining`, `${b} split-done`])
  })

  it('moves across groups in the tracker, then records the station it lands in', async () => {
    const { shared, keys, entries, calls, add } = setup()
    const ref = await add('split-done')
    expect((await shared.transition(ref, 'split-done', 'reviewing')).status).toBe('reviewing')
    expect(calls).toEqual([`${ref} split-done → reviewing`])
    expect(keys.get(ref)?.key).toBe('doing')
    expect(entries.get(ref)).toEqual({ status: 'reviewing' })
    await shared.transition(ref, 'reviewing', 'done')
    expect(entries.has(ref)).toBe(false)
    expect((await shared.get(ref)).status).toBe('done')
  })

  it('refuses a move from the wrong station of the right group, in or out of the group', async () => {
    const { shared, calls, add } = setup()
    const ref = await add('refining')
    await expect(shared.transition(ref, 'split-done', 'refining')).rejects.toBeInstanceOf(
      StatusConflict,
    )
    await expect(shared.transition(ref, 'split-done', 'in-progress')).rejects.toMatchObject({
      current: { status: 'refining' },
    })
    expect(calls).toEqual([])
  })

  it('loses a race inside a group as a StatusConflict', async () => {
    const { shared, entries, add } = setup()
    const ref = await add('refining')
    const moves = await Promise.allSettled([
      shared.transition(ref, 'refining', 'split-done'),
      shared.transition(ref, 'refining', 'split-done'),
    ])
    expect(moves.map((m) => m.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(entries.get(ref)).toEqual({ status: 'split-done' })
  })

  it('follows the tracker once the item was moved off the group there, for good', async () => {
    const { shared, keys, entries, add } = setup()
    const ref = await add('split-done')
    const held = keys.get(ref)
    if (held) held.key = 'done'
    expect((await shared.get(ref)).status).toBe('done')
    expect(entries.has(ref)).toBe(false)
    if (held) held.key = 'todo'
    expect((await shared.list('item', ['refining'])).map((u) => u.ref)).toEqual([ref])
  })

  it('records an item created past the first station, and forgets a deleted one', async () => {
    const { shared, entries, add } = setup()
    const ref = await add('split-done')
    expect(entries.get(ref)).toEqual({ status: 'split-done' })
    expect(entries.size).toBe(1)
    await add('refining')
    expect(entries.size).toBe(1)
    await shared.deleteItem(ref)
    expect(entries.has(ref)).toBe(false)
  })

  it('leaves tasks to the tracker, though their statuses share names with shared stations', async () => {
    const { shared, keys, calls } = setup()
    keys.set('T-9', { kind: 'task', key: 'todo' })
    const moved = await shared.transition('T-9', 'to-do', 'in-progress')
    expect(moved.status).toBe('in-progress')
    expect(calls).toEqual(['T-9 to-do → in-progress'])
  })

  it('does not ask the tracker’s doctor about moves inside a group', async () => {
    const { shared, doctored } = setup()
    await shared.doctor?.([
      { kind: 'item', from: 'refining', to: 'split-done' },
      { kind: 'item', from: 'split-done', to: 'in-progress' },
      { kind: 'task', from: 'to-do', to: 'in-progress' },
    ])
    expect(doctored).toEqual([
      [
        { kind: 'item', from: 'split-done', to: 'in-progress' },
        { kind: 'task', from: 'to-do', to: 'in-progress' },
      ],
    ])
  })

  it('while it moves across groups, reads the station it leaves until the tracker has it, then the one it lands in', async () => {
    const { shared, entries, hooks, add } = setup()
    const ref = await add('split-done')
    const seen: string[] = []
    hooks.before = async () => void seen.push((await shared.get(ref)).status)
    hooks.after = async () => void seen.push((await shared.get(ref)).status)
    await shared.transition(ref, 'split-done', 'reviewing')
    // reviewing is not the first of In Progress: read as in-progress, it would be another station.
    expect(seen).toEqual(['split-done', 'reviewing'])
    expect(entries.get(ref)).toEqual({ status: 'reviewing' })
  })

  it('a move cut short after the tracker moved still reads where it landed, and one the tracker refused where it was', async () => {
    const { shared, keys, entries, hooks, add } = setup()
    const ref = await add('split-done')
    hooks.after = () => Promise.reject(new Error('engine died'))
    await expect(shared.transition(ref, 'split-done', 'reviewing')).rejects.toThrow('engine died')
    // As a restart would find it: the entry left saying where it was going.
    entries.set(ref, { status: 'reviewing', from: 'split-done' })
    expect((await shared.get(ref)).status).toBe('reviewing')
    expect(keys.get(ref)?.key).toBe('doing')

    const other = await add('split-done')
    hooks.after = undefined
    hooks.before = () => Promise.reject(new Error('Jira is down'))
    await expect(shared.transition(other, 'split-done', 'reviewing')).rejects.toThrow(
      'Jira is down',
    )
    expect(entries.get(other)).toEqual({ status: 'split-done' })
    entries.set(other, { status: 'reviewing', from: 'split-done' })
    expect((await shared.get(other)).status).toBe('split-done')
  })

  it('tasks may share a tracker status too: moves inside it stay in the store, and auto-resume reads the real one', async () => {
    const tasksShare = createStatusMap({
      item: { refining: 'todo', done: 'done' },
      task: {
        'to-do': 'todo',
        'in-progress': 'doing',
        'in-review': 'doing',
        manual: 'doing',
        done: 'done',
      },
    })
    const { shared, keys, entries, calls, add } = setup(tasksShare)
    const item = await add('refining')
    const task = await shared.createTask(item, {
      title: '',
      body: '',
      status: 'to-do',
      origin: 'splitter',
      blockedBy: [],
    })
    await shared.transition(task.ref, 'to-do', 'in-progress')
    expect(await shared.transition(task.ref, 'in-progress', 'manual')).toMatchObject({
      status: 'manual',
    })
    expect(calls).toEqual([`${task.ref} to-do → in-progress`])
    expect(entries.get(task.ref)).toEqual({ status: 'manual' })
    expect((await shared.children(item)).map((t) => t.status)).toEqual(['manual'])
    expect((await shared.list('task', ['manual'])).map((t) => t.ref)).toEqual([task.ref])
    expect(await shared.list('task', ['in-progress'])).toEqual([])
    // A person finishes it in Jira: off the group, the tracker wins.
    const held = keys.get(task.ref)
    if (held) held.key = 'done'
    expect((await shared.get(task.ref)).status).toBe('done')
    expect(entries.has(task.ref)).toBe(false)
    entries.set(task.ref, { status: 'manual' })
    await shared.deleteItem(item)
    expect(entries.size).toBe(0)
  })

  it('drops the entry once a person moved the unit out of the group and back, though the tracker shows the group (D140)', async () => {
    const { shared, entries, person, add } = setup(map, true)
    const ref = await add('split-done')
    person.move(ref, 'doing')
    person.move(ref, 'todo')
    // Nobody read it while it was away: only the time tells.
    expect((await shared.get(ref)).status).toBe('refining')
    expect(entries.has(ref)).toBe(false)
  })

  it('keeps the entry when only something else changed, and asks the tracker once for it', async () => {
    const { shared, entries, person, add, asked } = setup(map, true)
    const ref = await add('split-done')
    expect((await shared.get(ref)).status).toBe('split-done')
    expect(asked).toEqual([])
    person.comment(ref)
    expect((await shared.get(ref)).status).toBe('split-done')
    expect((await shared.get(ref)).status).toBe('split-done')
    expect(asked).toEqual([ref])
    expect(entries.get(ref)?.status).toBe('split-done')
  })

  it('does not take its own moves for a person’s, inside a group or across', async () => {
    const { shared, add, asked } = setup(map, true)
    const ref = await add('refining')
    await shared.transition(ref, 'refining', 'split-done')
    expect((await shared.get(ref)).status).toBe('split-done')
    await shared.transition(ref, 'split-done', 'reviewing')
    expect((await shared.get(ref)).status).toBe('reviewing')
    expect(asked).toEqual([])
  })
})
