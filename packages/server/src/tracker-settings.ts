import {
  assertEditsInstance,
  clearHeartbeat,
  InvalidInput,
  saveInstance,
  chooseClosing,
  closingDraft,
  syncSource,
  withSourcedItems,
  itemStatusNames,
  unmatchedStatuses,
  withRanking,
  withSharedStatuses,
  withUnkeyedItems,
  unkeyedStation,
  type Account,
  type OptionChoice,
  type OptionField,
  type OptionsForm,
  type PluginContext,
  type SourcePort,
  type StorePort,
  type TrackerPort,
} from '@tasuki/core'
import type { LiveFlow } from './flow'
import { offeredPlugins, type OfferedPlugin } from './plugin-catalog'
import {
  loadSource,
  loadTracker,
  loadTrackerForm,
  providesSource,
  providesTracker,
} from './plugin-loader'
import {
  checkRequired,
  getPath,
  isObject,
  keepSecrets,
  mapSecrets,
  sameOptions,
  secretKeys,
  withoutSecrets,
  type Raw,
} from './options-form'
import type { Secrets } from './secrets'

// Which tracker the engine runs on, kept in the store and edited by an admin on the Tracker
// page (D105). Options hold their secrets in the clear here; only the store sees them sealed.
export interface TrackerSettings {
  plugin: string
  options: Record<string, unknown>
}

// Until an admin picks one (D1).
export const DEFAULT_TRACKER: TrackerSettings = { plugin: '@tasuki/sqlite', options: {} }

// What the Tracker page shows: never a secret, only whether it is set.
export interface TrackerView {
  version?: number
  plugin: string
  options: Raw
  secretsSet: string[]
  fields: OptionField[]
  lookup: boolean
}

export interface LiveTracker {
  // Forwards to the tracker in use, so whatever holds it follows a save.
  readonly port: TrackerPort
  current(): TrackerSettings
  view(): Promise<TrackerView>
  // The official tracker plugins, installed or not (D146).
  plugins(): OfferedPlugin[]
  // One round of bringing a source's issues in and closing the finished ones (D154); nothing
  // when the board is on a tracker of its own.
  sync(): Promise<void>
  // Whether the board's items come from a source, whose issues a move to done closes (D158).
  sourced(): boolean
  // What a person moving ref to done is offered to leave on its issue; undefined when it came
  // from no source (D158).
  closingDraft(
    ref: string,
  ): Promise<{ issue: { name: string; url: string }; draft: string } | undefined>
  // Before moving ref to `to`: into done on a sourced board, keeps what the person chose to
  // leave on the issue, blank or left out for nothing (D158). Board and user MCP alike (D57).
  chooseClosing(ref: string, to: string, closing: string | undefined): Promise<void>
  // The form of any tracker plugin, for switching to it on the page.
  form(plugin: string): Promise<{ fields: OptionField[]; lookup: boolean }>
  choices(actor: Account, plugin: string, options: unknown): Promise<Record<string, OptionChoice[]>>
  save(
    actor: Account,
    expected: number | undefined,
    plugin: unknown,
    options: unknown,
  ): Promise<number>
}

export interface TrackerDeps {
  store: StorePort
  flow: LiveFlow
  secrets: Secrets
  ctx: Omit<PluginContext, 'statuses'>
  // The store's plugin, whose tracker holds the board when a source is picked (D154).
  storePlugin: string
  engineId: string
  // Told once the board moved to another tracker, whose poll default may differ.
  switched?: () => void
  // An error message when another engine already runs the rules on this tracker (D66).
  otherEngine(tracker: TrackerPort): Promise<string | undefined>
}

// The tracker as last saved, its secrets opened. Never saved, it is the store's plugin when
// that is a tracker too, so a store picked in init brings its tracker along (D131).
export async function readTrackerSettings(
  store: StorePort,
  secrets: Secrets,
  configDir: string,
  storePlugin: string,
): Promise<{ settings: TrackerSettings; version?: number }> {
  const latest = await store.latestSettings('tracker')
  if (latest === undefined)
    return {
      settings: (await providesTracker(storePlugin, configDir))
        ? { plugin: storePlugin, options: {} }
        : DEFAULT_TRACKER,
    }
  const value = latest.value as TrackerSettings
  const form = await loadTrackerForm(value.plugin, configDir)
  return {
    settings: {
      plugin: value.plugin,
      options: mapSecrets(value.options, secretKeys(form, value.options), (v) => secrets.open(v)),
    },
    version: latest.version,
  }
}

// What a saved choice runs on: the plugin's own tracker, or, for a source, the store plugin's
// tracker with its options left blank (the built-in sqlite when the store has none) and the
// issue read into each item brought in (D154).
export async function openTracker(
  settings: TrackerSettings,
  deps: { configDir: string; ctx: PluginContext; store: StorePort; storePlugin: string },
): Promise<{ tracker: TrackerPort; source?: SourcePort }> {
  const { configDir, ctx, store, storePlugin } = deps
  if (!(await providesSource(settings.plugin, configDir)))
    return { tracker: await loadTracker(settings.plugin, settings.options, configDir, ctx) }
  const source = await loadSource(settings.plugin, settings.options, configDir, ctx)
  const local = (await providesTracker(storePlugin, configDir)) ? storePlugin : '@tasuki/sqlite'
  const tracker = await loadTracker(local, {}, configDir, ctx)
  return { tracker: withSourcedItems(tracker, source, store), source }
}

export async function createLiveTracker(
  deps: TrackerDeps,
  initial: { settings: TrackerSettings; version?: number },
): Promise<LiveTracker> {
  const { store, flow, secrets, ctx } = deps
  const build = async (
    settings: TrackerSettings,
  ): Promise<{ tracker: TrackerPort; source?: SourcePort }> => {
    const opened = await openTracker(settings, {
      configDir: ctx.configDir,
      ctx: { ...ctx, statuses: flow.statuses },
      store,
      storePlugin: deps.storePlugin,
    })
    return {
      ...opened,
      tracker: withRanking(
        withSharedStatuses(
          withUnkeyedItems(opened.tracker, flow.statuses, () =>
            unkeyedStation(flow.current().workflow.roles),
          ),
          store,
          flow.statuses,
        ),
      ),
    }
  }
  let settings = initial.settings
  let version = initial.version
  const first = await build(settings)
  let target = first.tracker
  let source = first.source
  const port = new Proxy({} as TrackerPort, {
    get: (_, key) => {
      const v = target[key as keyof TrackerPort]
      return typeof v === 'function' ? v.bind(target) : v
    },
    has: (_, key) => key in target,
  })
  const formOf = async (plugin: string) => {
    try {
      return await loadTrackerForm(plugin, ctx.configDir)
    } catch (e) {
      throw new InvalidInput(e instanceof Error ? e.message : String(e))
    }
  }
  // A secret left blank keeps the one in use when the plugin stays the same.
  const filled = (plugin: string, options: Raw, form: OptionsForm | undefined): Raw =>
    keepSecrets(
      options,
      secretKeys(form, options),
      plugin === settings.plugin ? settings.options : undefined,
    )
  return {
    port,
    current: () => settings,
    async view() {
      const form = await loadTrackerForm(settings.plugin, ctx.configDir)
      const secret = secretKeys(form, settings.options)
      return {
        ...(version === undefined ? {} : { version }),
        plugin: settings.plugin,
        options: withoutSecrets(settings.options, secret),
        secretsSet: secret.filter((k) => getPath(settings.options, k) !== undefined),
        fields: form?.fields ?? [],
        lookup: form?.choices !== undefined,
      }
    },
    plugins: () => offeredPlugins('tracker', ctx.configDir),
    async sync() {
      if (source === undefined) return
      const { workflow } = flow.current()
      await syncSource(
        { tracker: port, store, source, named: itemStatusNames(workflow) },
        workflow.roles,
        workflow.statuses.map((s) => s.id).filter((id) => !flow.unmatched.includes(id)),
      )
    },
    sourced: () => source !== undefined,
    async closingDraft(ref) {
      return source === undefined ? undefined : closingDraft({ store, source }, ref)
    },
    async chooseClosing(ref, to, closing) {
      if (source === undefined || to !== flow.current().workflow.roles.done) return
      await chooseClosing(store, ref, closing)
    },
    async form(plugin) {
      const form = await formOf(plugin)
      return { fields: form?.fields ?? [], lookup: form?.choices !== undefined }
    },
    async choices(actor, plugin, options) {
      assertEditsInstance(actor)
      const form = await formOf(plugin)
      if (form?.choices === undefined) return {}
      try {
        return await form.choices(filled(plugin, isObject(options) ? options : {}, form))
      } catch (e) {
        throw new InvalidInput(e instanceof Error ? e.message : String(e))
      }
    },
    async save(actor, expected, rawPlugin, rawOptions) {
      assertEditsInstance(actor)
      if (typeof rawPlugin !== 'string' || rawPlugin === '')
        throw new InvalidInput('plugin must be a package name or a folder')
      if (rawOptions !== undefined && !isObject(rawOptions))
        throw new InvalidInput('options must be an object')
      const form = await formOf(rawPlugin)
      const next: TrackerSettings = {
        plugin: rawPlugin,
        options: filled(rawPlugin, rawOptions ?? {}, form),
      }
      const secret = secretKeys(form, next.options, settings.options)
      const missing = checkRequired(next.options, form)
      if (missing !== undefined) throw new InvalidInput(missing)
      // Only the secrets changed: the same tracker with a new token, nothing to move off it.
      // A field that only narrows whose items are taken moves nothing either, but it picks
      // another heartbeat to keep (D133).
      const narrowing = (form?.fields ?? []).filter((f) => f.narrows === true).map((f) => f.key)
      const differs = (ignored: string[]) =>
        next.plugin !== settings.plugin ||
        !sameOptions(
          withoutSecrets(next.options, ignored),
          withoutSecrets(settings.options, ignored),
        )
      const moves = differs([...secret, ...narrowing])
      const retargets = differs(secret)
      // A looked-up value only means something in the place it was looked up in: one kept
      // from another Jira project saves fine and then finds nothing.
      if (retargets && form?.choices !== undefined) {
        let looked: Record<string, OptionChoice[]>
        try {
          looked = await form.choices(next.options)
        } catch (e) {
          throw new InvalidInput(e instanceof Error ? e.message : String(e))
        }
        for (const f of form.fields) {
          const at = getPath(next.options, f.key)
          const list = looked[f.key]
          if (list === undefined) continue
          for (const value of Array.isArray(at) ? at : [at]) {
            if (typeof value !== 'string' || value === '') continue
            if (!list.some((c) => c.value === value))
              throw new InvalidInput(
                `${f.label}: ${value} is not one to pick here, look it up again`,
              )
          }
        }
      }
      if (moves) {
        if ((await store.liveRuns()).length > 0)
          throw new InvalidInput('agents are running: stop them before changing the tracker')
        // A status the tracker lacks holds nothing, and Jira refuses to search for one.
        const ids = flow
          .current()
          .workflow.statuses.map((s) => s.id)
          .filter((id) => !flow.unmatched.includes(id))
        const left = await port.list('item', ids)
        const refs = left.map((i) => i.ref).join(', ')
        if (left.length > 0)
          throw new InvalidInput(
            next.plugin === settings.plugin
              ? `the board still has items, and these settings change only on an empty board: ${refs}`
              : `empty the board before switching trackers; its items do not move over: ${refs}`,
          )
      }
      let built: { tracker: TrackerPort; source?: SourcePort }
      try {
        built = await build(next)
      } catch (e) {
        throw new InvalidInput(e instanceof Error ? e.message : String(e))
      }
      if (retargets) {
        const other = await deps.otherEngine(built.tracker)
        if (other !== undefined) throw new InvalidInput(other)
      }
      const saved = await saveInstance(store, 'tracker', actor, expected, {
        plugin: next.plugin,
        options: mapSecrets(next.options, secret, (v) => secrets.seal(v)),
      })
      const before = target
      target = built.tracker
      source = built.source
      settings = next
      version = saved.version
      if (retargets) await clearHeartbeat(before, deps.engineId).catch(() => {})
      if (moves) deps.switched?.()
      flow.unmatched = await unmatchedStatuses(port, flow.current().statuses)
      return saved.version
    },
  }
}
