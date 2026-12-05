import type { Run } from '../domain/run'
import type { Ref } from '../domain/work-unit'
import type { BoardDoc, SettingsDoc, StorePort } from './ports/store'

const BOARD_DOCS: readonly string[] = ['flow', 'tracker', 'board'] satisfies BoardDoc[]

// One board's view of the store (D155): its Runs, stations, source links and its own flow,
// tracker and board documents, kept apart from every other board's by a prefix on each ref
// and a suffix on each document. Accounts, sessions, tokens, the pause and the instance-wide
// settings are the whole engine's and pass through. Two boards can both have a TSK-1.
export function scopedStore(store: StorePort, board: string): StorePort {
  const prefix = `${board}/`
  const into = (ref: Ref): Ref => `${prefix}${ref}`
  const mine = (ref: Ref): boolean => ref.startsWith(prefix)
  const out = (ref: Ref): Ref => ref.slice(prefix.length)
  const run = (r: Run): Run => ({ ...r, target: out(r.target), item: out(r.item) })
  const doc = (d: SettingsDoc): SettingsDoc =>
    BOARD_DOCS.includes(d) ? (`${d}@${board}` as SettingsDoc) : d
  return Object.assign(Object.create(store) as StorePort, {
    createRun: async (r: Parameters<StorePort['createRun']>[0]) =>
      run(await store.createRun({ ...r, target: into(r.target), item: into(r.item) })),
    getRun: async (id: string) => run(await store.getRun(id)),
    liveRuns: async () => (await store.liveRuns()).filter((r) => mine(r.target)).map(run),
    runsFor: async (target: Ref) => (await store.runsFor(into(target))).map(run),
    latestRunsEndedIn: async (outcome: string) =>
      (await store.latestRunsEndedIn(outcome)).filter((r) => mine(r.target)).map(run),
    latestSettings: (d: SettingsDoc) => store.latestSettings(doc(d)),
    saveSettings: (d: SettingsDoc, expected: number | undefined, value: unknown, by: string) =>
      store.saveSettings(doc(d), expected, value, by),
    settingsHistory: (d: SettingsDoc) => store.settingsHistory(doc(d)),
    unitStatuses: async (refs: readonly Ref[]) =>
      Object.fromEntries(
        Object.entries(await store.unitStatuses(refs.map(into))).map(([r, s]) => [out(r), s]),
      ),
    setUnitStatus: (
      ref: Ref,
      ...rest: Parameters<StorePort['setUnitStatus']> extends [Ref, ...infer R] ? R : never
    ) => store.setUnitStatus(into(ref), ...rest),
    sourceLinks: async () =>
      (await store.sourceLinks())
        .filter((l) => mine(l.ref))
        .map((l) => ({ ...l, ref: out(l.ref) })),
    saveSourceLink: (link: Parameters<StorePort['saveSourceLink']>[0]) =>
      store.saveSourceLink({ ...link, ref: into(link.ref) }),
  } satisfies Partial<StorePort>)
}
