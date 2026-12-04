import { exitFor, type Rule } from '../../domain/rule'
import { nextAttempt, type Run } from '../../domain/run'
import type { StatusNames } from '../../domain/workflow'
import { RunConflict } from '../run-conflict'
import type { StorePort } from '../ports/store'
import type { TrackerPort } from '../ports/tracker'
import { StatusConflict } from '../status-conflict'
import { claimTasks, hasNewNote } from './dispatch'

export interface ClaimDeps {
  tracker: TrackerPort
  store: StorePort
  named: StatusNames
}

export interface ClaimLimits {
  maxConcurrentRuns: number
  leaseSeconds: number
  // <dataDir>/workspaces; each item gets its own folder under it.
  workspaceRoot: string
  // Items with this label are left alone (invariant 5).
  holdLabel: string
}

export interface Claimed {
  run: Run
  rule: Rule
}

// One Poller round: every item sitting in a rule's watch status gets a Run, up to the
// concurrency limit. Returns the Runs that now need an agent started.
export async function claimItems(
  { tracker, store, named }: ClaimDeps,
  rules: readonly Rule[],
  limits: ClaimLimits,
): Promise<Claimed[]> {
  const live = await store.liveRuns()
  const busy = new Set(live.map((r) => r.target))
  // An item whose tasks are running is not claimed by another rule (invariant 1).
  const busyItems = new Set(live.map((r) => r.item))
  let slots = limits.maxConcurrentRuns - live.length
  const claimed: Claimed[] = []
  const waiting = await tracker.list(
    'item',
    rules.map((r) => r.watch),
  )
  for (const rule of rules) {
    for (const item of waiting.filter((i) => i.status === rule.watch)) {
      if (slots <= 0) return claimed
      if (rule.dispatch) {
        if (busy.has(item.ref) || item.labels.includes(limits.holdLabel)) continue
        // A person wrote since the item's last Run: an agent reads the whole item and turns
        // it into tasks before the engine runs any more of them (D123).
        if (!busyItems.has(item.ref)) {
          const runs = await store.runsFor(item.ref)
          if (await hasNewNote(tracker, item.ref, runs)) {
            const run = await claimItem({ tracker, store, named }, rule, item.ref, runs, limits)
            if (run !== undefined) {
              busy.add(item.ref)
              busyItems.add(item.ref)
              slots--
              claimed.push({ run, rule })
            }
            continue
          }
        }
        const runs = await claimTasks({ tracker, store }, rule, item, busy, slots, limits)
        for (const run of runs) busy.add(run.target)
        slots -= runs.length
        claimed.push(...runs.map((run) => ({ run, rule })))
        continue
      }
      if (busyItems.has(item.ref) || item.labels.includes(limits.holdLabel)) continue
      const run = await claimItem(
        { tracker, store, named },
        rule,
        item.ref,
        await store.runsFor(item.ref),
        limits,
      )
      if (run === undefined) continue
      busy.add(item.ref)
      busyItems.add(item.ref)
      slots--
      claimed.push({ run, rule })
    }
  }
  return claimed
}

// Starts a Run on the item itself. undefined when another engine got there first, the rule
// gave up on it, or someone moved it since the list.
async function claimItem(
  { tracker, store, named }: ClaimDeps,
  rule: Rule,
  ref: string,
  runs: readonly Run[],
  limits: ClaimLimits,
): Promise<Run | undefined> {
  const previous = runs.find((r) => r.rule === rule.id)
  const attempt = nextAttempt(previous)
  // The Run goes first: a crash before the claim leaves only a lease that expires,
  // with the item still where it was (architecture.md).
  let run: Run
  try {
    run = await store.createRun({
      target: ref,
      item: ref,
      rule: rule.id,
      agent: rule.agent,
      attempt,
      from: rule.watch,
      workspace: `${limits.workspaceRoot}/${ref}`,
      leaseSeconds: limits.leaseSeconds,
    })
  } catch (e) {
    if (e instanceof RunConflict) return undefined
    throw e
  }
  if (attempt > rule.maxAttempts) {
    await giveUp(tracker, store, named, rule, run)
    return undefined
  }
  if (rule.claim !== undefined) {
    try {
      await tracker.transition(ref, rule.watch, rule.claim)
    } catch (e) {
      // Someone moved it since the list: theirs wins.
      if (!(e instanceof StatusConflict)) throw e
      await store.finishRun(run.id, 'cancelled')
      return undefined
    }
  }
  return run
}

// max_attempts is recorded as a Run of its own (D38), so pulling the item back later starts
// it over at 1.
async function giveUp(
  tracker: TrackerPort,
  store: StorePort,
  named: StatusNames,
  rule: Rule,
  run: Run,
): Promise<void> {
  const to = exitFor(rule, 'max_attempts')
  try {
    if (to !== undefined) await tracker.transition(run.target, rule.watch, to)
  } catch (e) {
    if (!(e instanceof StatusConflict)) throw e
    await store.finishRun(run.id, 'cancelled')
    return
  }
  await store.finishRun(run.id, 'max_attempts', to)
  await tracker.addComment({
    target: run.target,
    author: 'engine',
    kind: 'system',
    body:
      to === undefined
        ? `\`${rule.id}\` gave up after ${rule.maxAttempts} attempts that never finished. Left where it is.`
        : `Moved ${named(rule.watch)} → ${named(to)}: \`${rule.id}\` gave up after ${rule.maxAttempts} attempts that never finished.`,
  })
}
