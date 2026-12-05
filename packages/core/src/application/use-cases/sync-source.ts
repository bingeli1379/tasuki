import type { Run } from '../../domain/run'
import { ENGINE_OUTCOMES } from '../../domain/rule'
import type { SourceLink } from '../../domain/source-link'
import type { WorkUnit } from '../../domain/work-unit'
import type { Roles } from '../../domain/workflow'
import type { SourcePort } from '../ports/source'
import type { StorePort } from '../ports/store'
import type { TrackerPort } from '../ports/tracker'
import { StatusConflict } from '../status-conflict'

export interface SyncSourceDeps {
  tracker: TrackerPort
  store: StorePort
  source: SourcePort
  // A station's display name, for the line a move leaves.
  named: (status: string) => string
}

// A Run that finished with something to say: not one that failed, gave up or was stopped.
const succeeded = (r: Run): boolean =>
  r.state === 'finished' &&
  r.summary !== undefined &&
  r.summary.trim() !== '' &&
  r.outcome !== undefined &&
  ![...ENGINE_OUTCOMES, 'cancelled', 'abandoned'].includes(r.outcome)

// What the issue is told when tasuki is through with it: each Run that got somewhere, oldest
// first. Undefined when none did, as an issue closed before any agent ran (D154).
async function summaryOf(store: StorePort, item: WorkUnit): Promise<string | undefined> {
  const runs = (await store.runsFor(item.ref))
    .filter(succeeded)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  if (runs.length === 0) return undefined
  return [
    `Done in tasuki as ${item.ref}.`,
    ...runs.map((r) => `**${r.rule}**: ${r.summary?.trim() ?? ''}`),
  ].join('\n\n')
}

// One round of keeping a source's issues and the board in step (D154): open issues come in at
// the entry station; an item reaching done closes its issue with a summary; an issue closed or
// reopened over there moves its item; an item taken out of done reopens its issue. The link's
// closed flag is how the two sides stood after the last sync, so whichever changed since is
// the one that moved, and the issue wins a round where both did.
export async function syncSource(
  deps: SyncSourceDeps,
  roles: Roles,
  stations: readonly string[],
): Promise<void> {
  const { tracker, store, source } = deps
  const links = await store.sourceLinks()
  const linked = new Set(links.map((l) => l.issue))
  const open = await source.list()
  for (const issue of open) {
    if (linked.has(issue.key)) continue
    const item = await tracker.createItem({ title: issue.title, body: '', status: roles.entry })
    await store.saveSourceLink({ issue: issue.key, ref: item.ref, closed: false })
    await tracker.addComment({
      target: item.ref,
      author: 'engine',
      kind: 'system',
      body: `Brought in from ${issue.name}.`,
    })
  }
  if (links.length === 0) return
  const items = new Map((await tracker.list('item', stations)).map((i) => [i.ref, i]))
  const openKeys = new Set(open.map((i) => i.key))
  for (const link of links) {
    // Deleted on the board: it stays gone, and the issue is left alone.
    const item = items.get(link.ref)
    if (item === undefined) continue
    await step(deps, roles, link, item, openKeys).catch((e: unknown) => {
      // Someone moved it in the meantime: next round sees where it is now.
      if (!(e instanceof StatusConflict)) throw e
    })
  }
}

async function step(
  deps: SyncSourceDeps,
  roles: Roles,
  link: SourceLink,
  item: WorkUnit,
  openKeys: ReadonlySet<string>,
): Promise<void> {
  const { tracker, store, source, named } = deps
  // The list lags writes by a few seconds (GitHub's, 2026-12-05: about 5 to show a new issue,
  // 3 to drop a closed one), so it only says where to look: a change it suggests is read off
  // the issue itself before anything moves. Listed while last seen open, or unlisted while
  // last seen closed, agrees with the link and is left at that.
  let closed = link.closed
  if (openKeys.has(link.issue) === link.closed) {
    const found = await source.get(link.issue)
    // Gone altogether: nothing is known.
    if (found === undefined) return
    // Unlisted but open is only out of the list's reach, as an issue assigned to someone else.
    closed = found.issue.closed
  }
  const done = roles.done
  const inDone = done !== undefined && item.status === done
  const save = (next: boolean) => store.saveSourceLink({ ...link, closed: next })
  const move = async (to: string, why: string) => {
    const from = item.status
    await tracker.transition(item.ref, from, to)
    await tracker.addComment({
      target: item.ref,
      author: 'engine',
      kind: 'system',
      body: `Moved ${named(from)} → ${named(to)}: ${why}.`,
    })
  }
  if (closed !== link.closed) {
    if (closed) {
      if (done !== undefined && !inDone) {
        await move(done, 'the issue was closed')
        const summary = await summaryOf(store, item)
        if (summary !== undefined) await source.comment(link.issue, summary)
      }
    } else if (inDone) await move(roles.entry, 'the issue was reopened')
    await save(closed)
    return
  }
  if (inDone && !closed) {
    const summary = await summaryOf(store, item)
    if (summary !== undefined) await source.comment(link.issue, summary)
    await source.close(link.issue)
    await save(true)
  } else if (!inDone && closed) {
    await source.reopen(link.issue)
    await save(false)
  }
}
