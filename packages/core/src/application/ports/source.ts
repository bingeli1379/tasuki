import type { Person } from './tracker'

// Where items come from when the board itself lives in tasuki, as GitHub or GitLab issues
// (D154). An issue goes in when it is open and leaves when tasuki is done with it; everything
// in between stays on the local tracker.
export interface SourceIssue {
  // Unique across every repo or project the source could ever point at, e.g. its web URL, so
  // a link kept from another repo never matches one of this repo's issues.
  key: string
  // What people call it, e.g. #12.
  name: string
  url: string
  title: string
  body: string
  closed: boolean
  // Who it is assigned to over there, by the id people() lists them under (D158).
  assignees: readonly string[]
}

export interface SourceComment {
  author: string
  createdAt: string
  body: string
}

export interface SourcePort {
  // Every open issue, all of them on the board (D158). May lag writes by a few seconds, as
  // GitHub's does: callers check a change it suggests with get.
  list(): Promise<SourceIssue[]>
  // Whose issues the agents work on, as a tracker's assignee; unset: everyone's (D158).
  readonly assignee?: string
  // Who issues can be assigned to, for the board's filter.
  people?(): Promise<Person[]>
  // Reads the issue itself, never behind. undefined when it is gone: deleted, moved away, or
  // out of the token's reach.
  get(key: string): Promise<{ issue: SourceIssue; comments: SourceComment[] } | undefined>
  comment(key: string, body: string): Promise<void>
  close(key: string): Promise<void>
  reopen(key: string): Promise<void>
}
