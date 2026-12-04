// A plugin installed beside the config resolves its own copy of core, whose error classes are
// not the engine's, so `instanceof` by the prototype chain would miss them and a NotFound would
// answer 500. The mark sits in the global symbol registry, which every copy shares, and each
// class's instanceof reads it instead (D146).
const MARK = Symbol.for('@tasuki/core.error')

export function markError(error: Error, name: string): void {
  Object.defineProperty(error, MARK, { value: name })
}

export const isMarked = (value: unknown, name: string): boolean =>
  typeof value === 'object' && value !== null && (value as { [MARK]?: unknown })[MARK] === name
