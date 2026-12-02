import type { Ref, WorkUnit } from '../../domain/work-unit'
import type { Workflow } from '../../domain/workflow'
import { InvalidInput } from '../invalid-input'
import type { StorePort } from '../ports/store'
import type { TrackerPort } from '../ports/tracker'
import { StatusConflict } from '../status-conflict'
import { moveItem } from './move-item'

export interface AnswerItemInput {
  ref: Ref
  // What the person saw, as in moveItem.
  from: string
  answer: string
}

// A person answers the questions an agent stopped on and sends the item back to the status its
// Run started from, so the rule picks it up again with the answer in its comments.
export async function answerItem(
  tracker: TrackerPort,
  store: StorePort,
  workflow: Workflow,
  input: AnswerItemInput,
): Promise<WorkUnit> {
  if (input.answer.trim() === '') throw new InvalidInput('the answer is empty')
  const item = await tracker.get(input.ref)
  if (item.status !== input.from) throw new StatusConflict(input.from, item)
  const [last] = await store.runsFor(input.ref)
  if (last?.from === undefined || last.to !== item.status || last.from === item.status)
    throw new InvalidInput(
      `no agent sent ${input.ref} here: comment, then move it where it should go`,
    )
  // The comment goes first: the rule may claim the item the moment it moves, and its agent
  // works from this comment.
  await tracker.addComment({ target: input.ref, author: 'human', kind: 'note', body: input.answer })
  return moveItem(tracker, workflow, { ref: input.ref, from: input.from, to: last.from })
}
