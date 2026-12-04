import { isMarked, markError } from './core-error'

// The target already has a live Run (invariant 1).
export class RunConflict extends Error {
  override name = 'RunConflict'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'RunConflict')
  }

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    markError(this, 'RunConflict')
  }
}
