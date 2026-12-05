import {
  API_VERSION,
  type AuthContext,
  type AuthPort,
  type OptionsForm,
  type Plugin,
  type PluginContext,
  type RunnerPort,
  type SourcePort,
  type StatusMap,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expandHome } from './config'

// What a store is handed for ctx.statuses: the mapping lives in the flow, which the store holds,
// so the store is loaded before there is one, and it never needs one.
export const NO_STATUSES: StatusMap = {
  toTracker: () => {
    throw new Error('a store has no status mapping')
  },
  fromTracker: () => undefined,
  mapped: () => [],
}

async function step<T>(plugin: string, what: string, run: () => T | Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    throw new Error(`plugin "${plugin}": ${what}: ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    })
  }
}

// Plugins resolve from the config's folder, the way a project resolves its own dependencies,
// then from where the engine is installed, which is where the built-in ones come along with a
// global install (D98). A folder works too, from ~ or the config's folder. Any failure refuses
// to start (D48).
function resolvePlugin(rawName: string, configDir: string): string {
  const name = expandHome(rawName)
  try {
    return createRequire(join(configDir, 'package.json')).resolve(name)
  } catch (e) {
    try {
      return createRequire(import.meta.url).resolve(name)
    } catch {
      throw e
    }
  }
}

export function pluginInstalled(name: string, configDir: string): boolean {
  try {
    resolvePlugin(name, configDir)
    return true
  } catch {
    return false
  }
}

async function loadPlugin(name: string, configDir: string): Promise<Plugin> {
  const entry = await step(name, 'resolve', () => resolvePlugin(name, configDir))
  const mod = await step(
    name,
    'import',
    () => import(pathToFileURL(entry).href) as Promise<{ default?: Plugin }>,
  )
  return step(name, 'check export', () => {
    const p = mod.default
    if (typeof p?.name !== 'string' || typeof p.apiVersion !== 'number') {
      throw new Error('default export is not a definePlugin(...) result')
    }
    if (p.apiVersion !== API_VERSION)
      throw new Error(`apiVersion ${p.apiVersion}, engine expects ${API_VERSION}`)
    return p
  })
}

async function load<R extends 'tracker' | 'store' | 'runner' | 'auth' | 'source'>(
  name: string,
  configDir: string,
  role: R,
): Promise<NonNullable<Plugin[R]>> {
  const p = await loadPlugin(name, configDir)
  return step(name, 'check export', () => {
    const factory = p[role]
    if (factory === undefined) throw new Error(`does not provide a ${role}`)
    return factory
  })
}

// The form the settings page draws for a tracker plugin's options, or a source's, which is
// picked on the same page (D154); none when it gives none.
export async function loadTrackerForm(
  name: string,
  configDir: string,
): Promise<OptionsForm | undefined> {
  const p = await loadPlugin(name, configDir)
  if (p.tracker !== undefined) return p.forms?.tracker
  if (p.source !== undefined) return p.forms?.source
  throw new Error(`plugin "${name}": does not provide a tracker or a source`)
}

// Picked on the Tracker page, a plugin with a source and no tracker puts the board on the
// store's tracker (D154).
export async function providesSource(name: string, configDir: string): Promise<boolean> {
  const p = await loadPlugin(name, configDir)
  return p.tracker === undefined && p.source !== undefined
}

// The form the Store page asks a store plugin's options with (D131, D132); none when it
// gives none.
export async function loadStoreForm(
  name: string,
  configDir: string,
): Promise<OptionsForm | undefined> {
  const p = await loadPlugin(name, configDir)
  if (p.store === undefined) throw new Error(`plugin "${name}": does not provide a store`)
  return p.forms?.store
}

export async function providesTracker(name: string, configDir: string): Promise<boolean> {
  return (await loadPlugin(name, configDir)).tracker !== undefined
}

// The form the Agents page draws for a runner plugin's options; none when it gives none.
export async function loadRunnerForm(
  name: string,
  configDir: string,
): Promise<OptionsForm | undefined> {
  const p = await loadPlugin(name, configDir)
  if (p.runner === undefined) throw new Error(`plugin "${name}": does not provide a runner`)
  return p.forms?.runner
}

export async function loadTracker(
  name: string,
  options: unknown,
  configDir: string,
  ctx: PluginContext,
): Promise<TrackerPort> {
  const tracker = await load(name, configDir, 'tracker')
  return step(name, 'create tracker', () => tracker(ctx, options))
}

export async function loadSource(
  name: string,
  options: unknown,
  configDir: string,
  ctx: PluginContext,
): Promise<SourcePort> {
  const source = await load(name, configDir, 'source')
  return step(name, 'create source', () => source(ctx, options))
}

export async function loadStore(
  name: string,
  options: unknown,
  configDir: string,
  ctx: PluginContext,
): Promise<StorePort> {
  const store = await load(name, configDir, 'store')
  return step(name, 'create store', () => store(ctx, options))
}

export async function loadRunner(
  name: string,
  options: unknown,
  configDir: string,
  ctx: PluginContext,
): Promise<RunnerPort> {
  const runner = await load(name, configDir, 'runner')
  return step(name, 'create runner', () => runner(ctx, options))
}

export async function loadAuth(
  name: string,
  options: unknown,
  configDir: string,
  ctx: AuthContext,
): Promise<AuthPort> {
  const auth = await load(name, configDir, 'auth')
  return step(name, 'create auth', () => auth(ctx, options))
}
