import type { WorkUnit } from '../domain/work-unit'
import type { SourcePort } from './ports/source'
import type { StorePort } from './ports/store'
import type { TrackerPort } from './ports/tracker'

// An item brought in from a source carries its issue as it is now, body and comments each a
// section (D153), so the agent reads the whole thread the moment it starts (D154). Read on get
// only: list feeds the board every round and stays off the source.
export function withSourcedItems(
  tracker: TrackerPort,
  source: SourcePort,
  store: StorePort,
): TrackerPort {
  const withIssue = async (unit: WorkUnit): Promise<WorkUnit> => {
    if (unit.kind !== 'item') return unit
    const link = (await store.sourceLinks()).find((l) => l.ref === unit.ref)
    if (link === undefined) return unit
    const found = await source.get(link.issue)
    if (found === undefined) return unit
    const { issue, comments } = found
    return {
      ...unit,
      sections: [
        ...(unit.sections ?? []),
        { name: `${issue.name} · ${issue.url}`, body: issue.body },
        ...comments.map((c) => ({
          name: `${c.author} on ${issue.name}, ${c.createdAt}`,
          body: c.body,
        })),
      ],
    }
  }
  return Object.assign(Object.create(tracker) as TrackerPort, {
    get: async (ref: string) => withIssue(await tracker.get(ref)),
  })
}
