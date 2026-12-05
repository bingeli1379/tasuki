import {
  assertEditsInstance,
  InvalidInput,
  MAIN_BOARD,
  needsSetup,
  scopedStore,
  type Account,
  type Clock,
  type OptionField,
  type StorePort,
} from '@tasuki/core'
import { readBoards } from './boards'
import type { PluginRef } from './config'
import { defaultFlow } from './flow'
import {
  checkRequired,
  getPath,
  isObject,
  keepSecrets,
  secretKeys,
  withoutSecrets,
  type Raw,
} from './options-form'
import { offeredPlugins, type OfferedPlugin } from './plugin-catalog'
import { loadStore, loadStoreForm, NO_STATUSES } from './plugin-loader'
import type { Secrets } from './secrets'
import { setupTokenFor } from './sign-ins'
import { writeStorePointer } from './store-pointer'

// What the Store page shows: never a secret, only whether it is set.
export interface StoreView {
  plugin: string
  // board: picked on this page; config: the config file's; default: neither says, so sqlite.
  source: 'board' | 'config' | 'default'
  options: Raw
  secretsSet: string[]
  fields: OptionField[]
}

export interface StoreSettings {
  view(actor: Account): Promise<StoreView>
  // The official store plugins, installed or not (D146).
  plugins(actor: Account): OfferedPlugin[]
  form(actor: Account, plugin: string): Promise<{ fields: OptionField[] }>
  // Switches to another store's world: nothing moves over (D131). setup is where the first
  // admin of an empty store signs up, as the start-up log would print it.
  save(actor: Account, plugin: unknown, options: unknown): Promise<{ setup?: string }>
}

export interface StoreDeps {
  store: StorePort
  current: PluginRef & { source: 'board' | 'config' | 'default' }
  secrets: Secrets
  clock: Clock
  configDir: string
  dataDir: string
  // Whether people sign in, so an empty store needs a first admin.
  signsIn: boolean
  // The engine comes back up on the new store, after this answer has gone out.
  restart(): void
}

export function createStoreSettings(deps: StoreDeps): StoreSettings {
  const { current, configDir } = deps
  const formOf = async (plugin: string) => {
    try {
      return await loadStoreForm(plugin, configDir)
    } catch (e) {
      throw new InvalidInput(e instanceof Error ? e.message : String(e))
    }
  }
  const options = (isObject(current.options) ? current.options : {}) as Raw
  return {
    async view(actor) {
      assertEditsInstance(actor)
      const form = await loadStoreForm(current.plugin, configDir)
      const secret = secretKeys(form, options)
      return {
        plugin: current.plugin,
        source: current.source,
        options: withoutSecrets(options, secret),
        secretsSet: secret.filter((k) => getPath(options, k) !== undefined),
        fields: form?.fields ?? [],
      }
    },
    plugins(actor) {
      assertEditsInstance(actor)
      return offeredPlugins('store', configDir)
    },
    async form(actor, plugin) {
      assertEditsInstance(actor)
      return { fields: (await formOf(plugin))?.fields ?? [] }
    },
    async save(actor, rawPlugin, rawOptions) {
      assertEditsInstance(actor)
      if (typeof rawPlugin !== 'string' || rawPlugin === '')
        throw new InvalidInput('plugin must be a package name or a folder')
      if (rawOptions !== undefined && !isObject(rawOptions))
        throw new InvalidInput('options must be an object')
      const form = await formOf(rawPlugin)
      // A secret left blank keeps the one in use when the plugin stays the same.
      const next = keepSecrets(
        rawOptions ?? {},
        secretKeys(form, rawOptions ?? {}),
        rawPlugin === current.plugin ? options : undefined,
      )
      const missing = checkRequired(next, form)
      if (missing !== undefined) throw new InvalidInput(missing)
      // A Run belongs to the store it started in; on the other one nobody would finish it.
      if ((await deps.store.liveRuns()).length > 0)
        throw new InvalidInput('agents are running: stop them before changing the store')
      let opened: StorePort
      try {
        opened = await loadStore(rawPlugin, next, configDir, {
          clock: deps.clock,
          configDir,
          dataDir: deps.dataDir,
          statuses: NO_STATUSES,
        })
      } catch (e) {
        throw new InvalidInput(e instanceof Error ? e.message : String(e))
      }
      // The token the next start reads back, shown here because nobody at the board sees its log.
      const setup =
        deps.signsIn && (await needsSetup(opened)) ? setupTokenFor(deps.dataDir) : undefined
      // A store with no flow starts like a fresh init, its default rules on the agent init picked:
      // the one the rules here run on (D114, D132). Nothing else comes over (D131).
      // From the first board here, onto the one board a new store starts with (D155).
      const first = (await readBoards(deps.store)).boards[0]?.id ?? MAIN_BOARD.id
      const agent = (
        (await scopedStore(deps.store, first).latestSettings('flow'))?.value as {
          rules?: { agent?: unknown }[]
        }
      )?.rules?.[0]?.agent
      const fresh = scopedStore(opened, MAIN_BOARD.id)
      if (typeof agent === 'string' && (await fresh.latestSettings('flow')) === undefined)
        await fresh.saveSettings('flow', undefined, defaultFlow(agent), actor.displayName)
      writeStorePointer(deps.dataDir, deps.secrets, { plugin: rawPlugin, options: next })
      deps.restart()
      return setup === undefined ? {} : { setup: `/?setup=${encodeURIComponent(setup)}` }
    },
  }
}
