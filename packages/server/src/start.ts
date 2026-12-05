import { serve } from '@hono/node-server'
import {
  clearHeartbeat,
  needsSetup,
  unmatchedStatuses,
  type Clock,
  type TrackerPort,
} from '@tasuki/core'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createApp, type AppAuth } from './app'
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
  const config = loadConfig(configPath)
  const base = { clock, configDir: config.configDir, dataDir: config.dataDir }
  // The store holds the flow, and the flow says how the tracker keys its statuses, so the
  // store comes first; the mapping it hands plugins follows every save (D91). A store sees
  // none of it.
  const store = await loadStore(config.store.plugin, config.store.options, config.configDir, {
    ...base,
    statuses: NO_STATUSES,
  })
  const secrets = loadSecrets(config.dataDir)
  const saved = await readTrackerSettings(store, secrets, config.configDir, config.store.plugin)
  const instance = await loadInstance(store, pollDefaultFor(saved.settings.plugin))
  const savedAgents = await readAgentSettings(store, secrets, config.configDir)
  const repos = createLiveRepos(
    { store, secrets, clock, dataDir: config.dataDir },
    await readRepoSettings(store, secrets),
  )
  // Fetched behind the start: a Run waits for the one it needs anyway (D120).
  void repos.sync(0)
  const flow = await loadFlow(store, {
    agents: Object.keys(savedAgents.settings),
    defaultMaxAttempts: instance.current().limits.defaultMaxAttempts,
  })
  // A plugin fetching from git uses the keys on the Repositories page (D120).
  const ctx = { ...base, statuses: flow.statuses, gitAccess: (url: string) => repos.access(url) }
  const engineId = engineIdOf(config.dataDir)
  const otherEngine = async (t: TrackerPort) =>
    (await engineCheck(t, clock, engineId, instance.current().pollSeconds))[0]?.message
  const live = await createLiveTracker(
    {
      store,
      flow,
      instance,
      secrets,
      ctx: base,
      storePlugin: config.store.plugin,
      engineId,
      otherEngine,
    },
    saved,
  )
  const tracker = live.port
  const second = await otherEngine(tracker)
  if (second !== undefined) throw new Error(second)
  // The engine before this one died with agents running: they write to workspaces and the
  // tracker unsupervised until ended (D137).
  for (const r of await endOrphans(store, clock))
    console.log(`ended the agent a previous engine left running: Run ${r.id} on ${r.target}`)
  flow.unmatched = await unmatchedStatuses(tracker, flow.current().statuses)
  const agents = await createLiveAgents({ store, flow, secrets, ctx }, savedAgents)
  // All of it is put right on the settings pages, so it is only printed (D95): an agent with an
  // error starts nothing until it is fixed, and the board and the Agents page say why (D119).
  printFindings([
    ...(await trackerChecks(tracker, live.current().plugin, flow)),
    ...(await agents.check()),
  ])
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
  let auth: AppAuth | undefined
  let setupToken: string | undefined
  if (config.auth !== undefined) {
    const port = await loadAuth(config.auth.plugin, config.auth.options, config.configDir, {
      ...ctx,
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

  // Agents run on this machine: an engine bound to every address is reached on loopback, one
  // bound to a single address only there.
  const wildcard = config.host === '0.0.0.0' || config.host === '::'
  const agentHost =
    wildcard || isLoopback(config.host)
      ? '127.0.0.1'
      : config.host.includes(':')
        ? `[${config.host}]`
        : config.host
  const listening = `http://${config.host.includes(':') ? `[${config.host}]` : config.host}:${config.port}`
  const boardUrl = config.publicUrl ?? (options.webDir === undefined ? undefined : listening)
  const server = serve({
    fetch: createApp({
      tracker,
      trackerSettings: live,
      storeSettings,
      store,
      flow,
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
  const engine = createEngine({
    tracker,
    store,
    clock,
    flow,
    limits: () => instance.current().limits,
    workspaceRoot: join(config.dataDir, 'workspaces'),
    repos,
    logDir: join(config.dataDir, 'logs'),
    runners: () => agents.runners(),
    blockedAgents: () => agents.blocked(),
    syncSource: () => live.sync(),
    tokens,
    approvals,
    mcpUrl: `http://${agentHost}:${config.port}/agent-mcp`,
    engineId,
  })
  // A clean stop frees the project at once instead of three poll rounds later.
  const release = (): Promise<void> =>
    clearHeartbeat(tracker, engineId).catch((e: unknown) =>
      console.error(`clearing the heartbeat: ${String(e)}`),
    )
  if (stopping === undefined)
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        releasePidFile(config.dataDir)
        void stopping?.().finally(() => process.exit(0))
      })
  stopping = release
  // The first round runs at start, so Runs a crash left behind are recovered right away.
  await engine.tick()
  let down = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  // Each wait reads the interval again, so a save on the General page needs no restart.
  const poll = (): void => {
    if (down) return
    pollTimer = setTimeout(
      () => void engine.tick().finally(poll),
      instance.current().pollSeconds * 1000,
    )
  }
  poll()
  // Stop reaches the agent within a second, not a poll interval later.
  const enforcer = setInterval(() => void engine.enforce(), 1000)
  console.log(`data dir: ${config.dataDir}`)
  console.log(`tracker: ${live.current().plugin}`)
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
  console.log(
    `flow: ${flow.saved().version === undefined ? 'the default, never saved' : `version ${flow.saved().version}`}`,
  )
  console.log(
    `rules: ${
      flow
        .current()
        .rules.map((r) => r.id)
        .join(', ') || 'none'
    }`,
  )
  console.log(`tasuki listening on ${listening}`)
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
