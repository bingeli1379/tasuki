import { isMarked, markError } from './core-error'

// A settings document was saved by someone else since it was read.
export class SettingsConflict extends Error {
  override name = 'SettingsConflict'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'SettingsConflict')
  }

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    markError(this, 'SettingsConflict')
  }
}
