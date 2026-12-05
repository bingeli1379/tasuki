import {
  assignedOnly,
  beat,
  claimItems,
  detectOverrides,
  expandPrompt,
  finishRun,
  itemStatusNames,
  NotFound,
  recoverRuns,
  resumeBlocked,
  resumeReleased,
  settleDispatched,
  type Claimed,
  type Clock,
  type RunExit,
  type RunHandle,
  type RunnerPort,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { Limits } from './instance'
import type { LiveFlow } from './flow'
import { CONTRACT, DISPATCH_NOTES, reposSection } from './prompts'
import type { RepoEntry } from './repos'
import type { Approvals } from './approvals'
import type { RunTokens } from './run-tokens'

// How often finished items' workspaces are looked for; the first round looks at once.
const SWEEP_EVERY_MS = 10 * 60 * 1000

// A clone fetched this recently is fresh enough for a Run starting now.
const FETCH_MAX_AGE_MS = 60 * 1000

const TAIL_LINES = 20
const TAIL_CHARS = 2000

export interface EngineDeps {
  tracker: TrackerPort
  store: StorePort
  clock: Clock
  // Read once a round: a save of the flow takes effect on the next one (D91).
  flow: LiveFlow
  // Read again at each use: an admin's save on the General page applies at once (D105).
  limits: () => Limits
  workspaceRoot: string
  // The repositories tasuki keeps a clone of (D120): fetched before a Run, listed in its prompt.
  repos?: {
    dir: string
    list(): RepoEntry[]
    sync(maxAgeMs: number): Promise<void>
    // Takes the worktrees under these folders off the clones before the folders go.
    release(dirs: readonly string[]): Promise<void>
  }
  // Each Run's log is <logDir>/<run id>.log, on this machine whichever store holds the Run.
  logDir: string
  // One per agent name, read at each Run's start: a save on the Agents page applies from the
  // next Run (D107).
  runners: () => Readonly<Record<string, RunnerPort>>
  // Agents whose last check found an error: their rules start nothing (D119).
  blockedAgents?: () => ReadonlySet<string>
  // Brings a source's issues onto the board and closes the finished ones, first thing each
  // round (D154).
  syncSource?: () => Promise<void>
  tokens: RunTokens
  // What its agents wait on a person for; denied once their Run is over (D107).
  approvals: Approvals
  // Where agents reach the MCP facade.
  mcpUrl: string
  // What its heartbeat on the tracker says it is (D66).
  engineId: string
  // The board it works (D155), named on each Run's token.
  board: string
  // Runs going on the engine's other boards: the limit is the whole machine's (D155).
  othersLive?: () => Promise<number>
  log?: (message: string) => void
}

export interface Engine {
  // One Poller round. Rounds never overlap: a call while one is going returns at once.
  tick(): Promise<void>
  // Ends the agents of Runs a person asked to stop, from the local store alone, so it can
  // run every second: SIGTERM for a hard cancel, a soft one turned hard once
  // softGraceSeconds pass, SIGKILL hardGraceSeconds after SIGTERM. Never overlaps either.
  enforce(): Promise<void>
  // Resolves once every agent started so far has exited and its Run is finished.
  settled(): Promise<void>
}

export function createEngine(deps: EngineDeps): Engine {
  const { tracker, store, clock, limits, tokens, log = console.error } = deps
  // Claims and resumes only the items of whoever the tracker is set to, if anyone (D133).
  const mine = assignedOnly(tracker)
  const inFlight = new Set<Promise<void>>()
  // The agents this engine started that have not exited yet, by Run id.
  const agents = new Map<string, { handle: RunHandle; termAt?: number; killed?: boolean }>()
  let ticking = false
  let enforcing = false
  let swept: number | undefined

  // Removes the workspace of an item with no Run going on it once a person took it as finished
  // (in the done station), or it no longer exists in the tracker: what the agent left there is
  // pushed or not wanted. Its worktrees and their local branches go with it (D120).
  async function sweep(done: string | undefined): Promise<void> {
    const now = clock.now().getTime()
    if (swept !== undefined && now - swept < SWEEP_EVERY_MS) return
    swept = now
    const folders = await readdir(deps.workspaceRoot).catch(() => [] as string[])
    if (folders.length === 0) return
    const finished = new Set(
      done === undefined ? [] : (await tracker.list('item', [done])).map((i) => i.ref),
    )
    const busy = new Set((await store.liveRuns()).map((r) => r.item))
    const gone: string[] = []
    let asked = 0
    const missing: string[] = []
    for (const ref of folders.filter((f) => !busy.has(f))) {
      if (finished.has(ref)) {
        gone.push(ref)
        continue
      }
      asked++
      // Only a tracker saying it is not there: a failed request is not a deleted item, and one
      // that is another project's or type's now may be changed back (D153).
      await tracker.get(ref).catch((e: unknown) => {
        if (e instanceof NotFound && !e.foreign) missing.push(ref)
      })
    }
    // Every item asked about gone at once looks like the tracker lost sight of them, as Jira
    // answers 404 to a token that can no longer browse the project, not like people deleting
    // them all between two sweeps (D153).
    if (asked < 2 || missing.length < asked) gone.push(...missing)
    else log(`left ${missing.length} workspaces: the tracker says none of their items exist`)
    if (gone.length === 0) return
    const dirs = gone.map((ref) => join(deps.workspaceRoot, ref))
    await deps.repos?.release(dirs)
    for (const d of dirs) await rm(d, { recursive: true, force: true })
  }

  // Returns once the agent is running. `done` is the rest of its life, settling when its Run
  // is finished; it sits in an object because an async function would flatten it.
  // The last lines the agent printed, for the comment on a Run that died. Empty when it
  // wrote no log.
  async function logTail(path: string): Promise<string> {
    const text = await readFile(path, 'utf8').catch(() => '')
    return text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARS)
  }

  async function start(
    { run, rule }: Claimed,
    named: ReturnType<typeof itemStatusNames>,
  ): Promise<{ done: Promise<void> }> {
    const runner = deps.runners()[rule.agent]
    const token = tokens.issue(run.id, rule, deps.board)
    // The interval is read again each time: a fixed one outlives a shorter lease saved on the
    // General page, and the Run expires while its agent is still alive.
    let renew: NodeJS.Timeout
    const scheduleRenew = (): void => {
      renew = setTimeout(
        () => {
          store.renewLease(run.id, limits().leaseSeconds).catch((e: unknown) => log(String(e)))
          scheduleRenew()
        },
        (limits().leaseSeconds * 1000) / 3,
      )
    }
    scheduleRenew()
    const logPath = join(deps.logDir, `${run.id}.log`)
    let exit: Promise<RunExit>
    try {
      if (runner === undefined) throw new Error(`no runner for agent ${rule.agent}`)
      await mkdir(run.workspace, { recursive: true })
      await mkdir(deps.logDir, { recursive: true })
      const resume =
        rule.session === 'per-item'
          ? (await store.runsFor(run.target)).find(
              (r) => r.agent === rule.agent && r.sessionId !== undefined,
            )?.sessionId
          : undefined
      // A fetch that fails leaves the clone as it was: the Run works on that.
      await deps.repos?.sync(FETCH_MAX_AGE_MS)
      const repos = deps.repos?.list() ?? []
      // At most one write a second, however much the agent prints.
      let touched = 0
      const handle = runner.start({
        runId: run.id,
        target: run.target,
        workspace: run.workspace,
        ...(repos.length === 0 || deps.repos === undefined ? {} : { repos: deps.repos.dir }),
        mcp: { url: deps.mcpUrl, token },
        prompt: expandPrompt(
          [
            CONTRACT,
            reposSection(repos),
            rule.dispatch && run.target === run.item ? DISPATCH_NOTES : rule.prompt,
          ]
            .filter(Boolean)
            .join('\n\n'),
          {
            ref: run.item,
            ...(run.target === run.item ? {} : { task: run.target }),
            runId: run.id,
            workspace: run.workspace,
          },
        ),
        ...(resume === undefined ? {} : { resume }),
        logPath,
        onActivity() {
          const now = clock.now().getTime()
          if (now - touched < 1000) return
          touched = now
          store.touch(run.id).catch((e: unknown) => log(String(e)))
        },
        onSession(id) {
          store.recordSession(run.id, id).catch((e: unknown) => log(String(e)))
        },
        onSpawn(pid) {
          store.recordProcess(run.id, hostname(), pid).catch((e: unknown) => log(String(e)))
        },
      })
      agents.set(run.id, { handle })
      exit = handle.exit
    } catch (e) {
      log(`run ${run.id} on ${run.target}: ${e instanceof Error ? e.message : String(e)}`)
      exit = Promise.resolve({ code: null, signal: null })
    }
    return {
      done: exit.then(async (result) => {
        agents.delete(run.id)
        clearTimeout(renew)
        tokens.revoke(run.id)
        deps.approvals.drop(run.id)
        if (result.denials !== undefined)
          await store.recordDenials(run.id, result.denials).catch((e: unknown) => log(String(e)))
        await finishRun({ tracker, store, named }, rule, run.id, result, await logTail(logPath))
      }),
    }
  }

  return {
    async tick() {
      if (ticking) return
      ticking = true
      try {
        // Stopped or paused, it still holds the project: a second engine must not start.
        await beat(tracker, clock, deps.engineId)
        // A station keyed to a status the tracker lacks would fail at the first move, so
        // nothing runs until the settings page maps it (D91).
        if (deps.flow.unmatched.length > 0) return
        // A source that cannot be reached leaves the board as it is; the round goes on.
        await deps
          .syncSource?.()
          .catch((e: unknown) =>
            log(`syncing issues: ${e instanceof Error ? e.message : String(e)}`),
          )
        const { workflow, rules, holdLabel } = deps.flow.current()
        const named = itemStatusNames(workflow)
        await recoverRuns({ tracker, store, clock, named }, rules)
        await detectOverrides({ tracker, store }, rules, holdLabel)
        // Before claiming, so an item resumed this round is picked up in the same round.
        await resumeBlocked({ tracker: mine, store, named }, rules, holdLabel)
        await resumeReleased({ tracker: mine, store, named }, rules, holdLabel)
        // No agent behind it, so a paused engine still moves an item whose tasks are through.
        await settleDispatched({ tracker: mine, store, named }, rules, {
          leaseSeconds: limits().leaseSeconds,
          workspaceRoot: deps.workspaceRoot,
          holdLabel,
        })
        await sweep(workflow.roles.done).catch((e: unknown) =>
          log(`cleaning workspaces: ${e instanceof Error ? e.message : String(e)}`),
        )
        // Paused, the round still recovers and resumes: none of that starts a Run.
        if (await store.isPaused()) return
        const blocked = deps.blockedAgents?.() ?? new Set<string>()
        const ready = rules.filter((r) => !blocked.has(r.agent))
        const claimed = await claimItems({ tracker: mine, store, named }, ready, {
          maxConcurrentRuns: limits().maxConcurrentRuns - ((await deps.othersLive?.()) ?? 0),
          leaseSeconds: limits().leaseSeconds,
          workspaceRoot: deps.workspaceRoot,
          holdLabel,
        })
        for (const c of claimed) {
          const p = (await start(c, named)).done
            .catch((e: unknown) => log(`run ${c.run.id}: ${String(e)}`))
            .finally(() => inFlight.delete(p))
          inFlight.add(p)
        }
      } catch (e) {
        log(`poll: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        ticking = false
      }
    },
    async enforce() {
      if (enforcing) return
      enforcing = true
      try {
        for (const run of await store.liveRuns()) {
          const agent = agents.get(run.id)
          if (agent === undefined || run.cancelRequestedAt === undefined) continue
          const now = clock.now().getTime()
          if (run.cancelMode === 'soft') {
            if (now - Date.parse(run.cancelRequestedAt) < limits().softGraceSeconds * 1000) continue
            await store.requestCancel(run.id, 'hard', run.cancelRequestedBy ?? 'stop')
          }
          if (agent.termAt === undefined) {
            agent.termAt = now
            agent.handle.terminate('SIGTERM')
          } else if (
            agent.killed !== true &&
            now - agent.termAt >= limits().hardGraceSeconds * 1000
          ) {
            agent.killed = true
            agent.handle.terminate('SIGKILL')
          }
        }
      } catch (e) {
        log(`enforce: ${e instanceof Error ? e.message : String(e)}`)
      } finally {
        enforcing = false
      }
    },
    async settled() {
      while (inFlight.size > 0) await Promise.all(inFlight)
    },
  }
}
