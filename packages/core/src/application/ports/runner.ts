import type { RunExit } from '../../domain/rule'
import type { Ref } from '../../domain/work-unit'
import type { DoctorFinding } from './doctor'

export interface RunSpec {
  runId: string
  target: Ref
  // The item's workspace, already created. The agent's cwd.
  workspace: string
  // The folder of the clones tasuki keeps (D120), when it keeps any: the agent adds worktrees
  // from them, so it has to be able to write there too.
  repos?: string
  // The engine's MCP facade for this Run. The token only reaches this Run's item and stops
  // working once the Run is over.
  mcp: { url: string; token: string }
  // The rule's template with its variables filled in.
  prompt: string
  // A session of this agent on this item to pick up again (rule session per-item). When it
  // cannot be resumed the runner starts a new one instead of failing.
  resume?: string
  // Where the runner writes what the agent prints. The folder exists.
  logPath: string
  // The agent printed something: the Run is not stuck (lastActivityAt, D34).
  onActivity(): void
  // The session this Run ended up in, for a later Run to resume.
  onSession(id: string): void
  // The CLI started as its own process group, led by pid: an engine that dies leaves it
  // running, and the next one ends it (D137). Each start, if the runner starts it again.
  onSpawn(pid: number): void
}

export interface RunHandle {
  readonly exit: Promise<RunExit>
  // Ends the agent's whole process tree with this signal. The engine sends SIGTERM first and
  // SIGKILL once hardGraceSeconds pass without exit settling (stop-and-recovery.md).
  terminate(signal: 'SIGTERM' | 'SIGKILL'): void
}

export interface RunnerPort {
  start(spec: RunSpec): RunHandle
  // The agent preflight (doctor, check 9 and 10): the CLI is there, what the agent needs is
  // installed. Left out by a runner with nothing to check.
  doctor?(): Promise<DoctorFinding[]>
  // Plugins fetched from elsewhere (a git repository), for the Agents page: what each is on.
  // Left out by a runner that fetches nothing.
  plugins?(): FetchedPlugin[]
  // Fetches them again now, rather than waiting for the next check: the one source given, or
  // all of them.
  updatePlugins?(source?: string): Promise<FetchedPlugin[]>
  // How each of its MCP servers stood at the last doctor, by name, for the Agents page.
  connections?(): Record<string, Connection>
  // The skills its agent can call on its own, named as a prompt writes them after a slash, for
  // the Workflow page to complete (D126). One only a person may call is left out: a rule's
  // prompt never starts the Run, so the CLI would not expand it. Left out by a runner that
  // loads none.
  skills?(): AgentSkill[]
}

export interface AgentSkill {
  // e.g. sdd:apply
  name: string
  description: string
}

export interface Connection {
  // As the CLI says it: connected, needs-auth, failed, pending, missing.
  status: string
  // A command that puts it right, e.g. the sign-in for one that needs it.
  fix?: string
}

export interface FetchedPlugin {
  // As the person wrote it.
  source: string
  // The commit the next Run uses; none when it was never fetched.
  commit?: string
  checkedAt?: string
  // Why the last fetch failed; the commit before it stays in use.
  error?: string
}
