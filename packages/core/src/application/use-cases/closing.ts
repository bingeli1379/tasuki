import type { Run } from '../../domain/run'
import { ENGINE_OUTCOMES } from '../../domain/rule'
import type { Ref } from '../../domain/work-unit'
import type { SourcePort } from '../ports/source'
import type { StorePort } from '../ports/store'

// A Run that finished with something to say: not one that failed, gave up or was stopped.
const succeeded = (r: Run): boolean =>
  r.state === 'finished' &&
  r.summary !== undefined &&
  r.summary.trim() !== '' &&
  r.outcome !== undefined &&
  ![...ENGINE_OUTCOMES, 'cancelled', 'abandoned'].includes(r.outcome)

// What a person moving an item brought in from a source to done is offered to leave on its
// issue: what each Run that got somewhere said, oldest first, empty when none did. Only a
// draft: the agents' words reach the issue only if the person keeps them (D158). undefined for
// an item no source brought in.
export async function closingDraft(
  deps: { store: StorePort; source: SourcePort },
  ref: Ref,
): Promise<{ issue: { name: string; url: string }; draft: string } | undefined> {
  const link = (await deps.store.sourceLinks()).find((l) => l.ref === ref)
  if (link === undefined) return undefined
  const found = await deps.source.get(link.issue)
  const runs = (await deps.store.runsFor(ref))
    .filter(succeeded)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  return {
    issue: { name: found?.issue.name ?? link.issue, url: found?.issue.url ?? link.issue },
    draft:
      runs.length === 0
        ? ''
        : [
            `Done in tasuki as ${ref}.`,
            ...runs.map((r) => `**${r.rule}**: ${r.summary?.trim() ?? ''}`),
          ].join('\n\n'),
  }
}

// What the person chose to leave on the issue, kept for the sync that closes it; blank leaves
// nothing. Before the move to done, so the sync never sees the item there without it. A ref no
// source brought in has no issue to tell.
export async function chooseClosing(
  store: StorePort,
  ref: Ref,
  closing: string | undefined,
): Promise<void> {
  const link = (await store.sourceLinks()).find((l) => l.ref === ref)
  if (link === undefined) return
  const { closing: _, ...rest } = link
  const text = closing?.trim() ?? ''
  await store.saveSourceLink(text === '' ? rest : { ...rest, closing: text })
}
