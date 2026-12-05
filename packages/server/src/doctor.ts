import {
  otherEngine,
  ruleTransitions,
  unmatchedStatuses,
  withSharedStatuses,
  withUnkeyedItems,
  unkeyedStation,
  type Clock,
  scopedStore,
  type Board,
  type DoctorFinding,
  type StorePort,
  type RunnerPort,
  type TrackerPort,
} from '@tasuki/core'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { styleText } from 'node:util'
import { readBoards } from './boards'
import { loadConfig } from './config'
import { loadFlow, type LiveFlow } from './flow'
import { loadInstance, pollDefaultFor, type LiveInstance } from './instance'
import { loadSecrets } from './secrets'
import { openTracker, readTrackerSettings, type TrackerSettings } from './tracker-settings'
import { readAgentSettings, type AgentsSettings } from './agent-settings'
import { loadAuth, loadRunner, loadStore, NO_STATUSES } from './plugin-loader'
import { gitAccessOf, readRepoSettings, type ReposSettings } from './repos'

export interface Finding extends DoctorFinding {
  // Who it is about: "tracker @tasuki/jira-cloud", "agent claude-main", "engine".
  where: string
}

// The same across restarts on this machine, so the heartbeat a crash left is its own (D66).
export const engineIdOf = (dataDir: string): string => `${hostname()}:${dataDir}`

// Another engine is live while its heartbeat is newer than three poll rounds.
export const freshSeconds = (pollSeconds: number): number => 3 * pollSeconds

async function asked(where: string, check: () => Promise<DoctorFinding[]>): Promise<Finding[]> {
  try {
    return (await check()).map((f) => ({ ...f, where }))
  } catch (e) {
    return [{ level: 'error', where, message: e instanceof Error ? e.message : String(e) }]
  }
}

// The flow against the tracker: statuses it lacks and moves its workflow does not allow
// (config-and-rules.md, check 8). The settings page is where the flow is put right, so the
// start only prints these (D95).
export async function trackerChecks(
  tracker: TrackerPort,
  trackerPlugin: string,
  flow: LiveFlow,
): Promise<Finding[]> {
  const where = `tracker ${trackerPlugin}`
  // One finding for them all: a fresh flow on Jira lacks every status at once, and a line each
  // repeats the same advice a dozen times.
  const unmatched = await asked(where, async () => {
    const statuses = await unmatchedStatuses(tracker, flow.current().statuses)
    if (statuses.length === 0) return []
    return [
      {
        level: 'warning' as const,
        message: `${statuses.length === 1 ? 'not a status' : `${statuses.length} are not statuses`} in the tracker: ${statuses.join(', ')}; no agent starts until the settings page maps ${statuses.length === 1 ? 'it' : 'them'}${
          tracker.pushStatuses === undefined
            ? ''
            : ', or pushes the statuses to the tracker from the Workflow page (D135)'
        }`,
      },
    ]
  })
  if (tracker.doctor === undefined) return unmatched
  const transitions = ruleTransitions(flow.current().rules)
  return [
    ...unmatched,
    ...(await asked(where, async () => (await tracker.doctor?.(transitions)) ?? [])),
  ]
}

// The agent preflight (checks 9 and 10), one runner after another: a CLI probe may take a
// while, and they print in config order.
export async function agentChecks(
  runners: Readonly<Record<string, RunnerPort>>,
): Promise<Finding[]> {
  const found: Finding[] = []
  for (const [name, runner] of Object.entries(runners)) {
    if (runner.doctor !== undefined)
      found.push(...(await asked(`agent ${name}`, async () => (await runner.doctor?.()) ?? [])))
  }
  return found
}

export async function engineCheck(
  tracker: TrackerPort,
  clock: Clock,
  engineId: string,
  pollSeconds: number,
): Promise<Finding[]> {
  return asked('engine', async () => {
    const other = await otherEngine(tracker, clock, engineId, freshSeconds(pollSeconds))
    if (other === undefined) return []
    const ago = Math.round((clock.now().getTime() - Date.parse(other.lastSeen)) / 1000)
    return [
      {
        level: 'error',
        message: `another engine runs the rules on this project: ${other.engineId}, seen ${ago}s ago. Stop it first; one project takes one engine (D66)`,
      },
    ]
  })
}

export function printFindings(findings: readonly Finding[]): void {
  for (const f of findings)
    console.log(
      `${styleText(f.level === 'error' ? ['red', 'bold'] : 'yellow', `${f.level}:`)} ${styleText('dim', `${f.where}:`)} ${f.message}`,
    )
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// `doctor`: every check the start runs, and what loading refuses, listed in full rather than
// stopping at the first. Returns the exit code: 1 when anything is an error.
export async function runDoctor(configPath: string | undefined, clock: Clock): Promise<number> {
  const findings: Finding[] = []
  const fail = (where: string, e: unknown): void => {
    findings.push({ level: 'error', where, message: messageOf(e) })
  }
  const report = (): number => {
    printFindings(findings)
    const errors = findings.filter((f) => f.level === 'error').length
    const summary = `doctor: ${errors} errors, ${findings.length - errors} warnings`
    console.log(styleText(errors > 0 ? 'red' : 'green', summary))
    return errors > 0 ? 1 : 0
  }
  let config: ReturnType<typeof loadConfig>
  try {
    config = loadConfig(configPath)
  } catch (e) {
    fail('config', e)
    return report()
  }
  const base = { clock, configDir: config.configDir, dataDir: config.dataDir }
  // The store holds the flows, and the rules in them are what the rest is checked against.
  let instance: LiveInstance
  let agents: AgentsSettings
  let repos: ReposSettings
  let store: Awaited<ReturnType<typeof loadStore>>
  try {
    store = await loadStore(config.store.plugin, config.store.options, config.configDir, {
      ...base,
      statuses: NO_STATUSES,
    })
  } catch (e) {
    // One picked on the Store page is not in the config file, so say where it came from.
    fail(
      `store ${config.store.plugin}${config.storeSource === 'board' ? ' (picked on the Store page)' : ''}`,
      e,
    )
    return report()
  }
  // Each board's tracker and flow, checked on its own and named in what is found (D155).
  const boards: { board: Board; store: StorePort; tracker: TrackerSettings; flow: LiveFlow }[] = []
  try {
    const secrets = loadSecrets(config.dataDir)
    agents = (await readAgentSettings(store, secrets, config.configDir)).settings
    repos = (await readRepoSettings(store, secrets)).settings
    const listed = (await readBoards(store)).boards
    const trackers = await Promise.all(
      listed.map(async (board) => {
        const scoped = scopedStore(store, board.id)
        return {
          board,
          store: scoped,
          tracker: (
            await readTrackerSettings(scoped, secrets, config.configDir, config.store.plugin)
          ).settings,
        }
      }),
    )
    instance = await loadInstance(store, pollDefaultFor(trackers.map((t) => t.tracker.plugin)))
    for (const t of trackers)
      boards.push({
        ...t,
        flow: await loadFlow(t.store, {
          agents: Object.keys(agents),
          defaultMaxAttempts: instance.current().limits.defaultMaxAttempts,
        }),
      })
  } catch (e) {
    fail('settings', e)
    return report()
  }
  // On the key files the engine wrote: a plugin fetched with a key is checked with it too.
  const dataDir = config.dataDir
  const gitAccess = (url: string) => gitAccessOf(repos, dataDir, url)
  const ctx = { ...base, statuses: NO_STATUSES, gitAccess }
  for (const { board, store: scoped, tracker, flow } of boards) {
    const named = (f: Finding): Finding => ({ ...f, where: `${f.where} on ${board.name}` })
    try {
      const port = withSharedStatuses(
        withUnkeyedItems(
          (
            await openTracker(tracker, {
              configDir: config.configDir,
              ctx: {
                ...base,
                dataDir: join(config.dataDir, 'boards', board.id),
                board: board.id,
                statuses: flow.statuses,
                gitAccess,
              },
              store: scoped,
              storePlugin: config.store.plugin,
            })
          ).tracker,
          flow.statuses,
          () => unkeyedStation(flow.current().workflow.roles),
        ),
        scoped,
        flow.statuses,
      )
      findings.push(
        ...(
          await engineCheck(
            port,
            clock,
            `${engineIdOf(config.dataDir)}#${board.id}`,
            instance.current().pollSeconds,
          )
        ).map(named),
        ...(await trackerChecks(port, tracker.plugin, flow)).map(named),
      )
    } catch (e) {
      fail(`tracker ${tracker.plugin} on ${board.name}`, e)
    }
  }
  // What a rule runs on has to work; an agent no rule picks is the Agents page's to flag.
  const used = new Set(boards.flatMap(({ flow }) => flow.current().rules.map((r) => r.agent)))
  const runners: Record<string, RunnerPort> = {}
  for (const [name, agent] of Object.entries(agents)) {
    if (!used.has(name)) continue
    try {
      runners[name] = await loadRunner(agent.plugin, agent.options, config.configDir, ctx)
    } catch (e) {
      fail(`agent ${name}`, e)
    }
  }
  findings.push(...(await agentChecks(runners)))
  if (config.auth !== undefined) {
    try {
      await loadAuth(config.auth.plugin, config.auth.options, config.configDir, { ...ctx, store })
    } catch (e) {
      fail(`auth ${config.auth.plugin}`, e)
    }
  }
  return report()
}
