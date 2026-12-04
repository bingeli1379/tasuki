import { isMarked, markError } from './core-error'

export class Forbidden extends Error {
  override name = 'Forbidden'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'Forbidden')
  }

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    markError(this, 'Forbidden')
  }
}
