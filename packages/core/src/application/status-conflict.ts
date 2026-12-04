import type { WorkUnit } from '../domain/work-unit'
import { isMarked, markError } from './core-error'

// A compare-and-set transition found the unit somewhere other than expectedFrom.
// Carries the unit as it is now, so the caller can show where it went.
export class StatusConflict extends Error {
  override name = 'StatusConflict'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'StatusConflict')
  }

  readonly current: WorkUnit

  constructor(expectedFrom: string, current: WorkUnit) {
    super(`${current.ref} is in ${current.status}, not ${expectedFrom}`)
    this.current = current
    markError(this, 'StatusConflict')
  }
}
