import type { Rule } from '../../domain/rule'
import type { Run } from '../../domain/run'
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

// Where an answer sends the item: an agent stopped on questions when its rule's last Run on the
// item ended in needs_input and moved it to the status it is in. The answer goes back to the
// status that rule watches now, so a flow changed since still sends it somewhere real.
export function answerTarget(
  status: string,
  // The item's own Runs, newest first.
  runs: readonly Run[],
  rules: readonly Rule[],
): string | undefined {
  const [last] = runs
  if (last?.outcome !== 'needs_input' || last.to !== status) return undefined
  const watch = rules.find((r) => r.id === last.rule)?.watch
  return watch === status ? undefined : watch
}

// A person answers the questions an agent stopped on and sends the item to answerTarget, so
// the rule picks it up again with the answer in its comments.
export async function answerItem(
  tracker: TrackerPort,
  store: StorePort,
  flow: { workflow: Workflow; rules: readonly Rule[] },
  input: AnswerItemInput,
): Promise<WorkUnit> {
  if (input.answer.trim() === '') throw new InvalidInput('the answer is empty')
  const item = await tracker.get(input.ref)
  if (item.status !== input.from) throw new StatusConflict(input.from, item)
  const to = answerTarget(item.status, await store.runsFor(input.ref), flow.rules)
  if (to === undefined)
    throw new InvalidInput(
      `no agent is waiting on an answer for ${input.ref}: comment, then move it where it should go`,
    )
  // The comment goes first: the rule may claim the item the moment it moves, and its agent
  // works from this comment.
  await tracker.addComment({ target: input.ref, author: 'human', kind: 'note', body: input.answer })
  return moveItem(tracker, flow.workflow, { ref: input.ref, from: input.from, to })
}
