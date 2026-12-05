import type { SourceLink } from '../domain/source-link'
import type { WorkUnit } from '../domain/work-unit'
import type { SourcePort } from './ports/source'
import type { StorePort } from './ports/store'
import type { TrackerPort } from './ports/tracker'

// An item brought in from a source carries its issue as it is now, body and comments each a
// section (D153), so the agent reads the whole thread the moment it starts (D154). Read on get
// only: list feeds the board every round and stays off the source.
//
// Whose it is comes from the issue as of the last sync, kept on its link, since the local
// tracker has no people of its own (D158). That is what the engine claims by, against the
// source's assignee, and what the board filters on.
export function withSourcedItems(
  tracker: TrackerPort,
  source: SourcePort,
  store: StorePort,
): TrackerPort {
  const whose = (unit: WorkUnit, link: SourceLink | undefined): WorkUnit => {
    if (unit.kind !== 'item' || link === undefined || link.assignees.length === 0) return unit
    const mine = source.assignee
    const assignee =
      mine !== undefined && link.assignees.includes(mine) ? mine : (link.assignees[0] as string)
    return { ...unit, assignee, assigneeName: assignee, assignees: link.assignees }
  }
  const linkOf = async (ref: string): Promise<SourceLink | undefined> =>
    (await store.sourceLinks()).find((l) => l.ref === ref)
  const withIssue = async (unit: WorkUnit): Promise<WorkUnit> => {
    if (unit.kind !== 'item') return unit
    const link = await linkOf(unit.ref)
    if (link === undefined) return unit
    const mapped = whose(unit, link)
    const found = await source.get(link.issue)
    if (found === undefined) return mapped
    const { issue, comments } = found
    return {
      ...mapped,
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
  const people = source.people?.bind(source)
  const wrapped = Object.assign(Object.create(tracker) as TrackerPort, {
    get: async (ref: string) => withIssue(await tracker.get(ref)),
    list: async (...args: Parameters<TrackerPort['list']>) => {
      const [units, links] = await Promise.all([tracker.list(...args), store.sourceLinks()])
      const byRef = new Map(links.map((l) => [l.ref, l]))
      return units.map((u) => whose(u, byRef.get(u.ref)))
    },
    ...(people === undefined ? {} : { people }),
  })
  // The engine works on the source's assignee's items, read on each use as a tracker's is.
  return Object.defineProperty(wrapped, 'assignee', { get: () => source.assignee })
}
