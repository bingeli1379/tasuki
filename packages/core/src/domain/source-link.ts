import type { Ref } from './work-unit'

// An issue a source brought in and the item it became, with whether the issue was closed when
// the two were last in step, which is how a sync tells which side moved since (D154).
export interface SourceLink {
  issue: string
  ref: Ref
  closed: boolean
}
