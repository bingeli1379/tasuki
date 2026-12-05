import type { Ref } from './work-unit'

// An issue a source brought in and the item it became, with whether the issue was closed when
// the two were last in step, which is how a sync tells which side moved since (D154).
export interface SourceLink {
  issue: string
  ref: Ref
  closed: boolean
  // Who the issue is assigned to, as of the last sync: an issue may have several (D158).
  assignees: readonly string[]
  // What a person chose to leave on the issue when they moved its item to done. Nothing goes
  // on the issue that no person chose to put there (D158).
  closing?: string
}
