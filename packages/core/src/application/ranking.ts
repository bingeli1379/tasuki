import type { TrackerPort } from './ports/tracker'

// A card that changes column goes to its bottom, whoever moved it: a person, a rule's outcome
// or recovery (D115). Moves inside a column are the person's own, through rank.
export function withRanking(tracker: TrackerPort): TrackerPort {
  const wrapped: Partial<TrackerPort> = {
    transition: async (ref, expectedFrom, to) => {
      const moved = await tracker.transition(ref, expectedFrom, to)
      if (moved.kind !== 'item' || expectedFrom === to) return moved
      // On Jira the list may lag behind the move; only the others in the column count.
      const last = (await tracker.list('item', [to])).filter((u) => u.ref !== ref).at(-1)
      if (last === undefined) return moved
      try {
        await tracker.rank(ref, { after: last.ref })
      } catch {
        // The move is done either way: a card left at its old place in the order is not worth
        // reporting the move as failed, which would send the engine after it again.
      }
      return moved
    },
  }
  return Object.assign(Object.create(tracker) as TrackerPort, wrapped)
}
