import { isMarked, markError } from './core-error'

export class NotFound extends Error {
  override name = 'NotFound'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'NotFound')
  }

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    markError(this, 'NotFound')
  }
}
