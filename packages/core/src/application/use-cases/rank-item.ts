import type { Ref } from '../../domain/work-unit'
import { InvalidInput } from '../invalid-input'
import type { RankPlace, TrackerPort } from '../ports/tracker'

export interface RankItemInput {
  ref: Ref
  before?: Ref | undefined
  after?: Ref | undefined
}

// A person puts an item where they want it in its column (D115). Unlike a move it leaves no
// comment: the order changes often and is not history anyone follows.
export async function rankItem(tracker: TrackerPort, input: RankItemInput): Promise<void> {
  const place: RankPlace | undefined =
    input.before !== undefined && input.after === undefined
      ? { before: input.before }
      : input.after !== undefined && input.before === undefined
        ? { after: input.after }
        : undefined
  if (place === undefined) throw new InvalidInput('give exactly one of before and after')
  if (input.ref === (input.before ?? input.after))
    throw new InvalidInput(`${input.ref} cannot be placed next to itself`)
  await tracker.rank(input.ref, place)
}
