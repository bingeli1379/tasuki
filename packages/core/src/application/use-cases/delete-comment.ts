import type { Comment } from '../../domain/comment'
import type { Ref } from '../../domain/work-unit'
import { InvalidInput } from '../invalid-input'
import { NotFound } from '../not-found'
import type { TrackerPort } from '../ports/tracker'
import { logAction } from './log-action'

// A person may take back what they wrote and nothing else: not an agent's or the engine's
// words, nor the line a button left. by is the signed-in person's name, empty where nobody
// signs in: there the one person is everyone, and Jira names such a note after the engine's
// account, not after them (D125).
export const isOwnComment = (comment: Comment, by: string | undefined): boolean =>
  comment.author === 'human' &&
  comment.kind === 'note' &&
  (by === undefined || by === '' || comment.authorName === by)

export async function deleteComment(
  tracker: TrackerPort,
  input: { ref: Ref; id: string; by: string | undefined },
): Promise<void> {
  const comment = (await tracker.comments(input.ref)).find((c) => c.id === input.id)
  if (comment === undefined) throw new NotFound(`${input.ref} has no comment ${input.id}`)
  if (!isOwnComment(comment, input.by))
    throw new InvalidInput('only a comment you wrote yourself can be deleted')
  await tracker.deleteComment(input.ref, input.id)
  await logAction(tracker, input.ref, 'Deleted a comment.')
}
