import { describeChanges, type SettingChange } from './flow-changes'

// One part of another board's flow that can be taken over on its own (D155): a station, a rule,
// the roles, the station order, the hold label. Its details are what taking it changes here.
export interface FlowPick {
  id: string
  text: string
  details: SettingChange[]
}

type Raw = Record<string, unknown>

const obj = (value: unknown): Raw =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {}
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(obj) : [])
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const idOf = (r: Raw): string => String(r['id'])

// The tracker status a station is keyed to is this board's own: Jira's In Progress is not a
// GitHub label. It never comes over, and a station that differs only there does not differ.
const keyless = (station: Raw): Raw => {
  const rest = { ...station }
  delete rest['key']
  return rest
}

function parts(flow: unknown) {
  const workflow = obj(obj(flow)['workflow'])
  return {
    workflow,
    stations: list(workflow['statuses']),
    roles: obj(workflow['roles']),
    rules: list(obj(flow)['rules']),
    hold: obj(obj(flow)['labels'])['hold'],
  }
}

const stationsOnly = (stations: Raw[]): unknown => ({ workflow: { statuses: stations } })
const rulesOnly = (rules: Raw[]): unknown => ({ rules })

// What differs between the flow here and the one on another board, each a part to take or
// leave. Both as the settings page holds them.
export function flowPicks(here: unknown, from: unknown): FlowPick[] {
  const a = parts(here)
  const b = parts(from)
  const picks: FlowPick[] = []
  const pick = (id: string, text: string, before: unknown, after: unknown): void => {
    picks.push({ id, text, details: describeChanges(before, after) })
  }
  const stationsHere = new Map(a.stations.map((s) => [idOf(s), s]))
  const stationsThere = new Map(b.stations.map((s) => [idOf(s), s]))
  for (const [id, s] of stationsThere) {
    const mine = stationsHere.get(id)
    if (mine === undefined)
      pick(`station:${id}`, `Add the status ${id}`, stationsOnly([]), stationsOnly([keyless(s)]))
    else if (!same(keyless(mine), keyless(s)))
      pick(
        `station:${id}`,
        `Change the status ${id}`,
        stationsOnly([keyless(mine)]),
        stationsOnly([keyless(s)]),
      )
  }
  for (const [id, s] of stationsHere)
    if (!stationsThere.has(id))
      pick(`station:${id}`, `Remove the status ${id}`, stationsOnly([keyless(s)]), stationsOnly([]))
  const shared = (ids: string[], other: Map<string, Raw>) => ids.filter((id) => other.has(id))
  if (
    !same(shared(a.stations.map(idOf), stationsThere), shared(b.stations.map(idOf), stationsHere))
  )
    picks.push({
      id: 'order',
      text: 'Put the statuses in its order',
      details: [{ text: `Order there: ${b.stations.map(idOf).join(', ')}` }],
    })
  if (!same(a.roles, b.roles))
    pick(
      'roles',
      'Take its roles',
      { workflow: { roles: a.roles } },
      { workflow: { roles: b.roles } },
    )
  const rulesHere = new Map(a.rules.map((r) => [idOf(r), r]))
  const rulesThere = new Map(b.rules.map((r) => [idOf(r), r]))
  for (const [id, r] of rulesThere) {
    const mine = rulesHere.get(id)
    if (mine === undefined) pick(`rule:${id}`, `Add the rule ${id}`, rulesOnly([]), rulesOnly([r]))
    else if (!same(mine, r))
      pick(`rule:${id}`, `Change the rule ${id}`, rulesOnly([mine]), rulesOnly([r]))
  }
  for (const [id, r] of rulesHere)
    if (!rulesThere.has(id))
      pick(`rule:${id}`, `Remove the rule ${id}`, rulesOnly([r]), rulesOnly([]))
  if (!same(a.hold, b.hold))
    pick('hold', 'Take its hold label', { labels: { hold: a.hold } }, { labels: { hold: b.hold } })
  return picks
}

// The flow here with the picked parts of the other one taken over. A station taken keeps the
// tracker status it has here; a new one has none until it is mapped. The settings page puts it
// in the form, and saving it is an ordinary save.
export function applyPicks(here: unknown, from: unknown, picked: readonly string[]): unknown {
  const a = parts(here)
  const b = parts(from)
  const take = new Set(picked)
  let stations = [...a.stations]
  const stationsThere = new Map(b.stations.map((s) => [idOf(s), s]))
  for (const [i, s] of b.stations.entries()) {
    const id = idOf(s)
    if (!take.has(`station:${id}`)) continue
    const at = stations.findIndex((m) => idOf(m) === id)
    if (at >= 0) {
      const key = stations[at]?.['key']
      stations[at] = { ...keyless(s), ...(key === undefined ? {} : { key }) }
      continue
    }
    // After the station it follows there, when this board has it.
    const before = b.stations
      .slice(0, i)
      .reverse()
      .find((p) => stations.some((m) => idOf(m) === idOf(p)))
    const after = before === undefined ? -1 : stations.findIndex((m) => idOf(m) === idOf(before))
    stations.splice(after + 1, 0, keyless(s))
  }
  stations = stations.filter(
    (s) => !(take.has(`station:${idOf(s)}`) && !stationsThere.has(idOf(s))),
  )
  if (take.has('order')) {
    const rank = (s: Raw) => {
      const i = b.stations.findIndex((p) => idOf(p) === idOf(s))
      return i < 0 ? Number.MAX_SAFE_INTEGER : i
    }
    stations = stations
      .map((s, i) => ({ s, i }))
      .sort((x, y) => rank(x.s) - rank(y.s) || x.i - y.i)
      .map(({ s }) => s)
  }
  let rules = [...a.rules]
  const rulesThere = new Map(b.rules.map((r) => [idOf(r), r]))
  for (const r of b.rules) {
    const id = idOf(r)
    if (!take.has(`rule:${id}`)) continue
    const at = rules.findIndex((m) => idOf(m) === id)
    if (at >= 0) rules[at] = r
    else rules.push(r)
  }
  rules = rules.filter((r) => !(take.has(`rule:${idOf(r)}`) && !rulesThere.has(idOf(r))))
  const flow = obj(here)
  const labels = obj(flow['labels'])
  return {
    ...flow,
    workflow: {
      ...a.workflow,
      statuses: stations,
      ...(take.has('roles') ? { roles: b.roles } : {}),
    },
    rules,
    ...(take.has('hold') ? { labels: { ...labels, hold: b.hold } } : {}),
  }
}
