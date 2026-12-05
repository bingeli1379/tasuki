import type { AuthPort } from './ports/auth'
import type { Clock } from './ports/clock'
import type { RunnerPort } from './ports/runner'
import type { SourcePort } from './ports/source'
import type { StorePort } from './ports/store'
import type { TrackerPort } from './ports/tracker'
import type { StatusMap } from './status-map'

export const API_VERSION = 1

export interface PluginContext {
  clock: Clock
  // The folder the config file is in; relative paths in plugin options resolve against it.
  configDir: string
  dataDir: string
  // The board a tracker or a source serves (D155). A tracker that keeps its own items keeps
  // each board's apart: sqlite already does, its dataDir being the board's folder; one that
  // borrows the store's database puts its tables beside the store's under a name of its own.
  board?: string
  statuses: StatusMap
  // How git reaches a url that falls under an entry with an SSH key on the Repositories page
  // (D120): that entry's url, and the ssh command offering its key. Undefined, or no answer,
  // and git signs in as this machine does.
  gitAccess?: (url: string) => { url: string; sshCommand: string } | undefined
}

export type TrackerFactory = (
  ctx: PluginContext,
  options: unknown,
) => TrackerPort | Promise<TrackerPort>

export type StoreFactory = (ctx: PluginContext, options: unknown) => StorePort | Promise<StorePort>

// An issue source (D154): the board lives on the store's tracker, the issues come from here.
export type SourceFactory = (
  ctx: PluginContext,
  options: unknown,
) => SourcePort | Promise<SourcePort>

export type RunnerFactory = (
  ctx: PluginContext,
  options: unknown,
) => RunnerPort | Promise<RunnerPort>

// auth-builtin keeps its accounts in the engine's store.
export interface AuthContext extends PluginContext {
  store: StorePort
}

export type AuthFactory = (ctx: AuthContext, options: unknown) => AuthPort | Promise<AuthPort>

// One field of the form the settings page draws for a plugin's options (D105).
export interface OptionField {
  // A dot path into the options, e.g. issueTypes.item.
  key: string
  label: string
  // A secret is kept encrypted and never shown again once saved (D106). A list is strings,
  // one per line on the page; json is any JSON value, an object for most.
  // secrets: names the person picks, each mapped to a value sealed like a secret.
  // boolean: a checkbox, true when ticked and left out of the options when not.
  type: 'text' | 'textarea' | 'secret' | 'secrets' | 'select' | 'list' | 'json' | 'boolean'
  required?: boolean
  description?: string
  placeholder?: string
  // The choices of a select that are known without looking anything up.
  choices?: OptionChoice[]
  // A select that takes several: the options hold an array of the values picked. Required, a
  // lookup ticks every choice while none is (D152).
  multiple?: boolean
  // Shown, and required, only while another field holds this value, e.g. an API key only
  // while the sign-in picked is api-key. Hidden, what it holds is kept.
  showWhen?: { key: string; value: string }
  // A list, or a json object of named entries, shown one entry to a row with this on the
  // button that adds one, e.g. "Add plugin"; the page can put a line of its own under each.
  add?: string
  // Only narrows which of the tracker's items the engine takes, e.g. an assignee: changing it
  // moves no item off the board, so it needs no empty board (D133).
  narrows?: boolean
}

export interface OptionChoice {
  value: string
  label: string
}

// One of the rows a row opens into, e.g. a plugin of a claude marketplace.
export interface RowChoice extends OptionChoice {
  description?: string
  // Why it cannot be picked; left out, it can.
  unavailable?: string
}

export interface OptionsForm {
  fields: OptionField[]
  // The options a new one starts from on the page, and a built-in agent a store never saved
  // to runs on (D110).
  defaults?: Record<string, unknown>
  // The choices of the select fields, looked up from what is filled in so far, e.g. a Jira
  // project's issue types once its address and token are in. Keyed by field key; throws, with
  // a message for the person filling the form, when what is filled cannot find them.
  choices?: (options: unknown) => Promise<Record<string, OptionChoice[]>>
  // A runner's: how "allow always" on a call a person was asked about goes into its options,
  // the list field and the entry, e.g. claude's allowedTools and Bash(git push). Without it a
  // call can only be allowed once (D107).
  allow?: (call: { tool: string; input: unknown }) => { key: string; entry: string }
  // A row of a list field (one with add) that holds many, e.g. a claude marketplace: the rows
  // a person can pick to put in its place, or undefined for an ordinary row. Throws, with a
  // message for the person, when what the row names cannot be read.
  expand?: (key: string, value: string, ctx: PluginContext) => Promise<RowChoice[] | undefined>
}

export interface Plugin {
  name: string
  apiVersion: number
  tracker?: TrackerFactory
  store?: StoreFactory
  runner?: RunnerFactory
  auth?: AuthFactory
  source?: SourceFactory
  // How the settings page asks for each role's options; a role without one gets no form. A
  // source's is drawn on the Tracker page, where it is picked in a tracker's place.
  forms?: { tracker?: OptionsForm; runner?: OptionsForm; store?: OptionsForm; source?: OptionsForm }
}

export function definePlugin(plugin: Plugin): Plugin {
  return plugin
}
