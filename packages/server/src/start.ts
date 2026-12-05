import { serve } from '@hono/node-server'
import {
  clearHeartbeat,
  needsSetup,
  scopedStore,
  unmatchedStatuses,
  type Board,
  type Clock,
  type TrackerPort,
} from '@tasuki/core'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createApp, type AppAuth } from './app'
import { createLiveBoards, readBoards, type BoardRuntime, type LiveBoards } from './boards'
import { isLoopback, loadConfig } from './config'
import { createLiveAgents, readAgentSettings } from './agent-settings'
import { createLiveRepos, readRepoSettings } from './repos'
import { createApprovals } from './approvals'
import { engineCheck, engineIdOf, printFindings, trackerChecks } from './doctor'
import { createEngine } from './engine'
import { releasePidFile, runningPid, writePidFile } from './engine-process'
import { loadFlow } from './flow'
import { loadInstance, pollDefaultFor } from './instance'
import { loadAuth, loadStore, NO_STATUSES } from './plugin-loader'
import { loadSecrets } from './secrets'
import { createLiveTracker, readTrackerSettings } from './tracker-settings'
import { endOrphans } from './orphans'
import { createRunTokens } from './run-tokens'
import { createLoginThrottle, createSetupToken, createSignIns } from './sign-ins'
import { createStoreSettings } from './store-settings'

export interface StartOptions {
  // The built board, served at / when set; in development Vite serves it instead.
  webDir?: string
  // `start --host`: open to every address (D157).
  host?: boolean
}

// `tasuki start`: loads everything the config names, refuses on what the file gets wrong, then
// serves and polls until the process is stopped. A store picked on the Store page brings the
// whole engine back up on it, in this same process (D131).
export async function startEngine(
  configPath: string | undefined,
  clock: Clock,
  options: StartOptions = {},
): Promise<void> {
  let up = await boot(configPath, clock, options)
  void (async () => {
    for (;;) {
      await up.restarting
      up = await boot(configPath, clock, options)
    }
  })().catch((e: unknown) => {
    console.error(`starting again on the new store: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  })
}

// What a stop signal does to the engine up now; bound once, whichever boot it is.
let stopping: (() => Promise<void>) | undefined

// Resolves once the engine is up. restarting settles after a restart was asked for and this
// engine is down; it is wrapped, as an async function returning a promise would wait for it.
async function boot(
  configPath: string | undefined,
  clock: Clock,
  options: StartOptions,
): Promise<{ restarting: Promise<void> }> {
  const config = loadConfig(configPath, undefined, { host: options.host === true })
  const base = { clock, configDir: config.configDir, dataDir: config.dataDir }
  // The store holds the flows, and a flow says how its tracker keys its statuses, so the store
  // comes first; the mapping it hands plugins follows every save (D91). A store sees none of it.
  const store = await loadStore(config.store.plugin, config.store.options, config.configDir, {
    ...base,
    statuses: NO_STATUSES,
  })
  const secrets = loadSecrets(config.dataDir)
  const savedBoards = await readBoards(store)
  const firstTracker = await Promise.all(
    savedBoards.boards.map(
      async (b) =>
        (
          await readTrackerSettings(
            scopedStore(store, b.id),
            secrets,
            config.configDir,
            config.store.plugin,
          )
        ).settings.plugin,
    ),
  )
  const instance = await loadInstance(store, pollDefaultFor(firstTracker))
  const savedAgents = await readAgentSettings(store, secrets, config.configDir)
  const repos = createLiveRepos(
    { store, secrets, clock, dataDir: config.dataDir },
    await readRepoSettings(store, secrets),
  )
  // Fetched behind the start: a Run waits for the one it needs anyway (D120).
  void repos.sync(0)
  // A plugin fetching from git uses the keys on the Repositories page (D120).
  const gitAccess = (url: string) => repos.access(url)
  const engineId = engineIdOf(config.dataDir)
  // Set once every board is open; the agents only read it when one is saved.
  let boards: LiveBoards | undefined
  const agents = await createLiveAgents(
    {
      store,
      flows: () => boards?.all().map((r) => r.flow) ?? [],
      secrets,
      ctx: { ...base, statuses: NO_STATUSES, gitAccess },
    },
    savedAgents,
  )
  // The engine before this one died with agents running: they write to workspaces and the
  // tracker unsupervised until ended (D137).
  for (const r of await endOrphans(store, clock))
    console.log(`ended the agent a previous engine left running: Run ${r.id} on ${r.target}`)
  let restart = (): void => {}
  const restarting = new Promise<void>((r) => {
    restart = r
  })
  const storeSettings = createStoreSettings({
    store,
    current: { ...config.store, source: config.storeSource },
    secrets,
    clock,
    configDir: config.configDir,
    dataDir: config.dataDir,
    signsIn: config.auth !== undefined,
    // Late enough for the page to get its answer, setup link included.
    restart: () => setTimeout(restart, 200),
  })
  const tokens = createRunTokens()
  // Allowing a call for good is a save of its agent on the Agents page (D107).
  const approvals = createApprovals(clock, (actor, a) =>
    agents.allow(actor, a.agent, { tool: a.tool, input: a.input }),
  )
  // Agents run on this machine: an engine bound to every address is reached on loopback, one
  // bound to a single address only there.
  const wildcard = config.host === '0.0.0.0' || config.host === '::'
  const agentHost =
    wildcard || isLoopback(config.host)
      ? '127.0.0.1'
      : config.host.includes(':')
        ? `[${config.host}]`
        : config.host

  // Everything a board runs on (D155): its share of the store, its own folder for what a
  // tracker keeps in files (sqlite's tracker.db) and for its workspaces, its own heartbeat.
  const open = async (board: Board): Promise<BoardRuntime> => {
    const boardStore = scopedStore(store, board.id)
    const dataDir = join(config.dataDir, 'boards', board.id)
    mkdirSync(dataDir, { recursive: true })
    const id = `${engineId}#${board.id}`
    const flow = await loadFlow(boardStore, {
      agents: Object.keys(agents.current()),
      defaultMaxAttempts: instance.current().limits.defaultMaxAttempts,
    })
    const otherEngine = async (t: TrackerPort) =>
      (await engineCheck(t, clock, id, instance.current().pollSeconds))[0]?.message
    const tracker = await createLiveTracker(
      {
        store: boardStore,
        flow,
        secrets,
        ctx: { ...base, dataDir, board: board.id, gitAccess },
        storePlugin: config.store.plugin,
        engineId: id,
        otherEngine,
        switched: () =>
          instance.rebase(
            pollDefaultFor(boards?.all().map((r) => r.tracker.current().plugin) ?? []),
          ),
      },
      await readTrackerSettings(boardStore, secrets, config.configDir, config.store.plugin),
    )
    const second = await otherEngine(tracker.port)
    if (second !== undefined) throw new Error(`board ${board.name}: ${second}`)
    flow.unmatched = await unmatchedStatuses(tracker.port, flow.current().statuses)
    // All of it is put right on the settings pages, so it is only printed (D95).
    printFindings(
      (await trackerChecks(tracker.port, tracker.current().plugin, flow)).map((f) => ({
        ...f,
        where: `${f.where} on ${board.name}`,
      })),
    )
    const engine = createEngine({
      tracker: tracker.port,
      store: boardStore,
      clock,
      flow,
      limits: () => instance.current().limits,
      workspaceRoot: join(dataDir, 'workspaces'),
      repos,
      logDir: join(config.dataDir, 'logs'),
      runners: () => agents.runners(),
      blockedAgents: () => agents.blocked(),
      syncSource: () => tracker.sync(),
      othersLive: async () =>
        (await store.liveRuns()).length - (await boardStore.liveRuns()).length,
      tokens,
      approvals,
      mcpUrl: `http://${agentHost}:${config.port}/agent-mcp`,
      engineId: id,
      board: board.id,
    })
    return { board, store: boardStore, flow, tracker, engine }
  }
  const live = await createLiveBoards(
    {
      store,
      open,
      async close(r) {
        await r.engine.settled()
        await clearHeartbeat(r.tracker.port, `${engineId}#${r.board.id}`).catch(() => {})
      },
    },
    savedBoards,
  )
  boards = live
  printFindings(await agents.check())

  let auth: AppAuth | undefined
  let setupToken: string | undefined
  if (config.auth !== undefined) {
    const port = await loadAuth(config.auth.plugin, config.auth.options, config.configDir, {
      ...base,
      statuses: NO_STATUSES,
      store,
    })
    mkdirSync(config.dataDir, { recursive: true })
    const setup = createSetupToken(config.dataDir, await needsSetup(store))
    setupToken = setup.token
    auth = {
      port,
      signIns: createSignIns(store, clock, config.auth),
      throttle: createLoginThrottle(),
      setup,
      ...(config.auth.ttlSeconds === undefined ? {} : { ttlSeconds: config.auth.ttlSeconds }),
    }
  }

  const listening = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`
  // Bound to every address, this machine opens it at localhost: 0.0.0.0 is no address to open.
  const local = wildcard ? `http://localhost:${config.port}` : listening
  const boardUrl = config.publicUrl ?? (options.webDir === undefined ? undefined : local)
  const server = serve({
    fetch: createApp({
      boards: live,
      store,
      storeSettings,
      instance,
      agentSettings: agents,
      repos,
      approvals,
      tokens,
      ...(auth === undefined ? {} : { auth }),
      ...(config.publicUrl === undefined ? {} : { publicUrl: config.publicUrl }),
      ...(agentHost === '127.0.0.1' ? {} : { agentHost }),
      ...(options.webDir === undefined ? {} : { webDir: options.webDir }),
    }).fetch,
    port: config.port,
    hostname: config.host,
  })
  // Up before the first round: an engine that cannot take the port must not poll on the way
  // to failing, and its error must say why rather than end the process as an unhandled one.
  try {
    await once(server, 'listening')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e
    const pid = runningPid(config.dataDir)
    throw new Error(
      pid === undefined
        ? `${listening} is taken by another program: free it, or set server.port`
        : `tasuki is already running on ${config.dataDir} (pid ${pid}): open ${listening}, or tasuki stop first`,
    )
  }
  // A clean stop frees each board's project at once instead of three poll rounds later.
  const release = async (): Promise<void> => {
    for (const r of live.all())
      await clearHeartbeat(r.tracker.port, `${engineId}#${r.board.id}`).catch((e: unknown) =>
        console.error(`clearing the heartbeat of ${r.board.name}: ${String(e)}`),
      )
  }
  if (stopping === undefined)
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        releasePidFile(config.dataDir)
        void stopping?.().finally(() => process.exit(0))
      })
  stopping = release
  // One round goes through the boards one after another, so two never claim the same free slot
  // under the machine's limit (D155).
  const round = async (): Promise<void> => {
    for (const r of live.all()) await r.engine.tick()
  }
  // The first round runs at start, so Runs a crash left behind are recovered right away.
  await round()
  let down = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  // Each wait reads the interval again, so a save on the General page needs no restart.
  const poll = (): void => {
    if (down) return
    pollTimer = setTimeout(() => void round().finally(poll), instance.current().pollSeconds * 1000)
  }
  poll()
  // Stop reaches the agent within a second, not a poll interval later.
  const enforcer = setInterval(() => {
    for (const r of live.all()) void r.engine.enforce()
  }, 1000)
  console.log(`data dir: ${config.dataDir}`)
  for (const r of live.all())
    console.log(
      `board ${r.board.name}: tracker ${r.tracker.current().plugin}, flow ${
        r.flow.saved().version === undefined
          ? 'the default, never saved'
          : `version ${r.flow.saved().version}`
      }, rules ${
        r.flow
          .current()
          .rules.map((rule) => rule.id)
          .join(', ') || 'none'
      }`,
    )
  console.log(
    `store: ${config.store.plugin}${config.storeSource === 'board' ? ' (picked on the Store page)' : ''}`,
  )
  console.log(`auth: ${config.auth?.plugin ?? 'none, nobody signs in'}`)
  if (setupToken !== undefined) {
    console.log(
      `no admin yet: sign in with setup token ${setupToken} (also in ${join(config.dataDir, 'setup-token')})`,
    )
    if (boardUrl !== undefined)
      console.log(`or open ${boardUrl}/?setup=${encodeURIComponent(setupToken)}`)
  }
  console.log(`tasuki listening on ${listening}`)
  // Bound to every address, the ones others on the network open, as Vite lists them.
  if (wildcard)
    for (const nic of Object.values(networkInterfaces()).flat())
      if (nic !== undefined && nic.family === 'IPv4' && !nic.internal)
        console.log(`network: http://${nic.address}:${config.port}`)
  if (config.publicUrl !== undefined) console.log(`public url: ${config.publicUrl}`)
  else if (boardUrl !== undefined) console.log(`board: ${boardUrl}`)
  writePidFile(config.dataDir)
  return {
    restarting: restarting.then(async () => {
      down = true
      clearTimeout(pollTimer)
      clearInterval(enforcer)
      const closed = new Promise<void>((r) => server.close(() => r()))
      if ('closeAllConnections' in server) server.closeAllConnections()
      await closed
      await release()
      console.log('store changed on the Store page: starting again')
    }),
  }
}
