import { isMarked, markError } from './core-error'

export class NotFound extends Error {
  override name = 'NotFound'
  // The tracker has the unit, but it is not one of tasuki's: another project, or a type
  // tasuki does not take. Whatever is kept for it locally may still be wanted, as a type
  // changed by mistake gets changed back.
  readonly foreign: boolean

  static [Symbol.hasInstance](value: unknown): boolean {
    return isMarked(value, 'NotFound')
  }

  constructor(message?: string, options?: ErrorOptions & { foreign?: boolean }) {
    super(message, options)
    this.foreign = options?.foreign === true
    markError(this, 'NotFound')
  }
}
