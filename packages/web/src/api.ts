// What the server sends back. Mirrors @tasuki/core's types for the fields the board uses.
export interface Item {
  ref: string
  title: string
  body: string
  // Read-only text the tracker keeps beside the body, as Jira's paragraph fields (D153).
  sections?: { name: string; body: string }[]
  status: string
  labels: string[]
  version: string
  // The tracker's id and name of who it is assigned to (D133).
  assignee?: string
  assigneeName?: string
}

export interface Comment {
  id: string
  author: 'human' | 'agent' | 'engine'
  authorName?: string
  kind: 'note' | 'question' | 'system'
  body: string
  createdAt: string
  // Written by the person reading, so they may delete it.
  mine?: boolean
}

export interface Attachment {
  id: string
  filename: string
  mimeType: string
  size: number
}

export interface Run {
  id: string
  // The item, or one of its tasks when a dispatch rule runs them one by one (D102).
  target: string
  rule: string
  // The agent its rule named, by its name on the Agents page.
  agent: string
  attempt: number
  // Where the item was claimed from and where the engine moved it; older Runs have neither.
  from?: string
  to?: string
  state: 'running' | 'finished'
  outcome?: string
  // Set once a person asked it to stop; hard ends the agent within seconds.
  cancelMode?: 'soft' | 'hard'
  // What the agent said in report_result.
  summary?: string
  startedAt: string
  finishedAt?: string
  // What its CLI refused it, once it is over (D107).
  denials?: { tool: string; input: unknown }[]
}

// A call an agent waits on a person for (D107).
export interface Approval {
  id: string
  runId: string
  item: string
  agent: string
  tool: string
  input: unknown
  askedAt: string
}

// What a call would run, in a line: a shell command as typed, anything else as JSON.
export const callText = (input: unknown): string => {
  const command = (input as { command?: unknown } | null)?.command
  return typeof command === 'string' ? command : JSON.stringify(input)
}

// A tool of an MCP server as a person reads it: mcp__atlassian__getPeopleInfo is
// getPeopleInfo on atlassian.
export const toolOf = (tool: string): { name: string; server?: string } => {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool)
  return mcp === null ? { name: tool } : { name: mcp[2] ?? tool, server: mcp[1] ?? '' }
}

// A call made with nothing to tell, e.g. an MCP tool that takes no arguments.
export const hasInput = (input: unknown): boolean =>
  input !== null &&
  input !== undefined &&
  !(typeof input === 'object' && Object.keys(input).length === 0)

export interface Task {
  ref: string
  title: string
  status: string
  // What the tracker calls a status no task status is keyed to (D153).
  statusName?: string
  origin?: 'refine' | 'splitter' | 'human'
  // Refs of tasks it waits for.
  blockedBy: string[]
}

export interface TaskDetail {
  task: Task & {
    parent: string
    body: string
    sections?: { name: string; body: string }[]
    version: string
  }
  // Oldest first; the engine's say why it or an agent moved the task.
  comments: Comment[]
  // Newest first: the Runs a dispatch rule started on it.
  runs: Run[]
}

export interface ItemDetail {
  item: Item
  comments: Comment[]
  // Where answering sends it, when an agent stopped on it with questions.
  answerTo?: string
  attachments: Attachment[]
  // Oldest first.
  tasks: Task[]
  // Newest first, the live ones on its tasks in front.
  runs: Run[]
}

export type Access = 'admin' | 'maintainer' | 'member'

export interface Account {
  userId: string
  username: string
  displayName: string
  access: Access
  disabled: boolean
  createdAt: string
  // Set once someone added from an outside system has signed in.
  externalId?: string
}

export interface AuthState {
  // none: nobody signs in; builtin: tasuki keeps the accounts; external: another system does.
  mode: 'none' | 'builtin' | 'external'
  needsSetup: boolean
  me?: Account
}

export interface ApiToken {
  id: string
  name: string
  expiresAt?: string
  createdAt: string
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly data: { error?: string; item?: Item },
  ) {
    super(data.error ?? `HTTP ${status}`)
  }
}

// One of the boards an engine serves (D155).
export interface Board {
  id: string
  name: string
  // Who sees it besides the admins, by userId; unset: everyone.
  people?: string[]
}

// The board the page shows, named in its address as ?board=id. Everything a board owns is
// asked of it; a switch loads the page again on the other one.
let board: string | undefined
export const currentBoard = (): string =>
  (board ??= new URLSearchParams(globalThis.location?.search ?? '').get('board') ?? '')
export function showBoard(id: string): void {
  board = id
  const url = new URL(location.href)
  if (url.searchParams.get('board') === id) return
  url.searchParams.set('board', id)
  history.replaceState(history.state, '', url)
}
export const boardLink = (id: string): string => {
  const url = new URL(location.href)
  url.searchParams.set('board', id)
  return url.pathname + url.search
}

const OWNED = /^\/api\/(flow|tracker|board|items|tasks|people)(?=[/?]|$)/
const onBoard = (path: string): string =>
  path.replace(
    OWNED,
    (_, what: string) => `/api/boards/${encodeURIComponent(currentBoard())}/${what}`,
  )

export async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(onBoard(path), init)
  const data: unknown = await res.json()
  // The session ended (its ttl, sign-out elsewhere, a disabled account): back to the sign-in
  // page. Not for signing in itself, whose 401 is a wrong password.
  if (res.status === 401 && !path.startsWith('/api/auth/')) location.reload()
  if (!res.ok) throw new ApiError(res.status, data as { error?: string })
  return data as T
}

export const sendJson = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export const attachmentUrl = (ref: string, id: string): string =>
  onBoard(`/api/items/${encodeURIComponent(ref)}/attachments/${encodeURIComponent(id)}`)

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
