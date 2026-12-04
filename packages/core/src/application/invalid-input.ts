import { isMarked, markError } from './core-error'

export class InvalidInput extends Error {
  override name = 'InvalidInput'

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'InvalidInput')
  }

  constructor(message?: string, options?: ErrorOptions) {
    super(message, options)
    markError(this, 'InvalidInput')
  }
}
