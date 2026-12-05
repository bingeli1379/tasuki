import type { Access, Account } from '../../domain/account'
import type { CancelMode, CancelReason, Denial, Outcome, Run, Verdict } from '../../domain/run'
import type { Ref } from '../../domain/work-unit'
import type { SourceLink } from '../../domain/source-link'

export interface NewRun {
  target: Ref
  item: Ref
  rule: string
  agent: string
  attempt: number
  // The status the item was claimed from.
  from: string
  workspace: string
  leaseSeconds: number
}

export interface NewAccount {
  // The store makes one when left out.
  userId?: string
  username: string
  displayName: string
  access: Access
  // Only for accounts the store keeps the password of (auth-builtin).
  passwordHash?: string
  externalId?: string
}

export interface AccountChange {
  displayName?: string
  access?: Access
  disabled?: boolean
  externalId?: string
}

export interface Session {
  userId: string
  // The ttl it was issued under: once the config says otherwise it is over (D89).
  ttl: string
  // Unset when the ttl is never.
  expiresAt?: string
  createdAt: string
}

// The settings kept in the store, each with versions of its own: the flow (D91), edited by
// an admin or a maintainer; the instance's, the tracker's (D105), the agents (D107), the
// repositories (D120) and the list of boards (D155), by an admin only. The flow, the tracker
// and the board document are each board's own, kept as doc@board (scopedStore).
export type BoardDoc = 'flow' | 'tracker' | 'board'
export type SettingsDoc =
  | BoardDoc
  | 'instance'
  | 'agents'
  | 'repos'
  | 'boards'
  | `${BoardDoc}@${string}`

// One save of a settings document. The store keeps it as given; the engine checks it.
export interface SettingsVersion {
  version: number
  value: unknown
  // The name of whoever saved it, copied at the time; empty when nobody signs in.
  savedBy: string
  savedAt: string
}

export interface ApiToken {
  id: string
  userId: string
  name: string
  expiresAt?: string
  createdAt: string
}

// The engine's own state: Runs, the global pause, the settings, and who may sign in with what. A plugin role, like the tracker (D78).
// The store stamps every time from the Clock.
// A unit's status among those sharing its tracker status. from is set only while the engine
// moves it to another group: the status it leaves, which is where it still is until the
// tracker has moved it (D104). at is the unit's updatedAt when the entry was written: a status
// change in the tracker after it means a person moved the unit there and back (D140).
export interface UnitStation {
  status: string
  from?: string
  at?: string
}

// The compare in setUnitStatus's compare-and-set, for a store that compares in code.
export const sameUnitStation = (a?: UnitStation, b?: UnitStation): boolean =>
  a?.status === b?.status && a?.from === b?.from && a?.at === b?.at

export interface StorePort {
  // Throws RunConflict when the target already has a live Run (invariant 1).
  createRun(run: NewRun): Promise<Run>
  // Throws NotFound for an unknown id.
  getRun(id: string): Promise<Run>
  renewLease(id: string, leaseSeconds: number): Promise<void>
  // The agent did something: lastActivityAt becomes now.
  touch(id: string): Promise<void>
  recordSession(id: string, sessionId: string): Promise<void>
  // The agent's latest process group: a runner may start its CLI again within one Run (D137).
  recordProcess(id: string, host: string, pid: number): Promise<void>
  // What the agent's CLI refused it, as the runner read it when the agent exited (D107).
  recordDenials(id: string, denials: Denial[]): Promise<void>
  // Keeps the first report; throws InvalidInput on a second one or once the Run is over.
  report(id: string, verdict: Verdict, summary: string): Promise<void>
  // Counts what the agent made, for checking its verdict later.
  bumpProduced(id: string, key: 'questions' | 'tasks'): Promise<void>
  // to: where the engine moved the item, when it moved it.
  finishRun(id: string, outcome: Outcome, to?: string): Promise<void>
  // Only on a live Run. The first request's time stays. A later hard one turns a soft cancel
  // hard, and its reason replaces the soft one's: it is what ended the Run, e.g. Stop pressed
  // while the hold label it sets was already seen. Nothing turns a hard cancel back.
  requestCancel(id: string, mode: CancelMode, by: CancelReason): Promise<void>
  liveRuns(): Promise<Run[]>
  // Newest first.
  runsFor(target: Ref): Promise<Run[]>
  // The global pause (stop-and-recovery.md). Survives a restart; a new store starts paused,
  // so nothing runs until someone turns the engine on (D114).
  isPaused(): Promise<boolean>
  setPaused(paused: boolean): Promise<void>
  // The newest Run of each target, where that Run ended in outcome.
  latestRunsEndedIn(outcome: Outcome): Promise<Run[]>

  // Undefined until the first save of that document.
  latestSettings(doc: SettingsDoc): Promise<SettingsVersion | undefined>
  // Compare-and-set on the version latestSettings gave, undefined before the first save.
  // Throws SettingsConflict when another save came in between. Each document counts its
  // versions up from 1.
  saveSettings(
    doc: SettingsDoc,
    expected: number | undefined,
    value: unknown,
    savedBy: string,
  ): Promise<SettingsVersion>
  // Every save of that document, newest first.
  settingsHistory(doc: SettingsDoc): Promise<SettingsVersion[]>

  // Which status each item or task is in where several share its tracker status (D104); a
  // unit with no entry is in the first of them. Only refs that have one come back.
  unitStatuses(refs: readonly Ref[]): Promise<Record<Ref, UnitStation>>
  // Compare-and-set on the whole entry, undefined meaning none: false, writing nothing, when
  // the entry is not expected. next undefined clears it.
  setUnitStatus(
    ref: Ref,
    expected: UnitStation | undefined,
    next: UnitStation | undefined,
  ): Promise<boolean>

  // Every issue a source brought in (D154), whichever source it came from.
  sourceLinks(): Promise<SourceLink[]>
  // Writes the link of link.issue, replacing the one it had.
  saveSourceLink(link: SourceLink): Promise<void>

  // Throws InvalidInput when the userId, the username or the externalId is taken.
  createAccount(account: NewAccount): Promise<Account>
  getAccount(userId: string): Promise<Account | undefined>
  findAccount(username: string): Promise<Account | undefined>
  findAccountByExternalId(externalId: string): Promise<Account | undefined>
  // Oldest first.
  listAccounts(): Promise<Account[]>
  // Throws NotFound for an unknown userId.
  updateAccount(userId: string, change: AccountChange): Promise<Account>
  passwordHash(userId: string): Promise<string | undefined>
  setPasswordHash(userId: string, hash: string): Promise<void>
  // With its sessions and API tokens. What it wrote keeps the name it was written under.
  deleteAccount(userId: string): Promise<void>

  // Tokens are kept by their hash only; the token itself is never stored.
  createSession(tokenHash: string, session: Omit<Session, 'createdAt'>): Promise<void>
  getSession(tokenHash: string): Promise<Session | undefined>
  deleteSession(tokenHash: string): Promise<void>
  createApiToken(tokenHash: string, token: Omit<ApiToken, 'id' | 'createdAt'>): Promise<ApiToken>
  apiTokenByHash(tokenHash: string): Promise<ApiToken | undefined>
  // Oldest first.
  apiTokensOf(userId: string): Promise<ApiToken[]>
  deleteApiToken(id: string): Promise<void>
}
