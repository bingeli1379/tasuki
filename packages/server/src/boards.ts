import {
  assertEditsInstance,
  boardIdFor,
  boardProblems,
  InvalidInput,
  MAIN_BOARD,
  NotFound,
  saveInstance,
  seesBoard,
  type Account,
  type Board,
  type StorePort,
} from '@tasuki/core'
import type { Engine } from './engine'
import type { LiveFlow } from './flow'
import type { LiveTracker } from './tracker-settings'

// Everything one board runs on (D155): its view of the store, its flow, its tracker and the
// engine working its rules. Built by start.ts, which knows how to open each of them.
export interface BoardRuntime {
  readonly board: Board
  store: StorePort
  flow: LiveFlow
  tracker: LiveTracker
  engine: Engine
}

export interface BoardsView {
  version?: number
  boards: Board[]
}

export interface LiveBoards {
  // Every board, in the order the admin listed them.
  all(): BoardRuntime[]
  // The ones this person sees, in the same order.
  visible(actor: Account): BoardRuntime[]
  // NotFound for a board this person does not see as for one that does not exist, so a
  // board's name does not leak to whoever is kept off it.
  get(actor: Account, id: string): BoardRuntime
  view(actor: Account): BoardsView
  // The whole list as the Boards page edits it: a board without an id is new, one left out is
  // removed. Answers the version saved.
  save(actor: Account, expected: number | undefined, raw: unknown): Promise<number>
}

export async function readBoards(store: StorePort): Promise<{ boards: Board[]; version?: number }> {
  const latest = await store.latestSettings('boards')
  if (latest === undefined) return { boards: [MAIN_BOARD] }
  return { boards: latest.value as Board[], version: latest.version }
}

const asText = (v: unknown): string => (typeof v === 'string' ? v : '')

function parse(raw: unknown, before: readonly Board[]): Board[] {
  if (!Array.isArray(raw)) throw new InvalidInput('boards must be a list')
  const taken = before.map((b) => b.id)
  const boards = raw.map((entry): Board => {
    const o = (entry ?? {}) as Record<string, unknown>
    const name = asText(o['name']).trim()
    let id = asText(o['id'])
    if (id === '') {
      id = boardIdFor(name, taken)
      taken.push(id)
    } else if (!before.some((b) => b.id === id)) throw new InvalidInput(`there is no board ${id}`)
    const people = o['people']
    if (
      people !== undefined &&
      !(Array.isArray(people) && people.every((p) => typeof p === 'string'))
    )
      throw new InvalidInput(`board ${name}: people must be a list of user ids`)
    return { id, name, ...(people === undefined ? {} : { people: people as string[] }) }
  })
  const problems = boardProblems(boards)
  if (problems.length > 0) throw new InvalidInput(problems.join('; '))
  return boards
}

export async function createLiveBoards(
  deps: {
    store: StorePort
    open(board: Board): Promise<BoardRuntime>
    // Once its engine is idle; its cards and settings stay in the store under its id.
    close(runtime: BoardRuntime): Promise<void>
  },
  initial: { boards: Board[]; version?: number },
): Promise<LiveBoards> {
  const { store } = deps
  let version = initial.version
  let runtimes: BoardRuntime[] = []
  for (const b of initial.boards) runtimes.push(await deps.open(b))
  const visible = (actor: Account) => runtimes.filter((r) => seesBoard(actor, r.board))
  return {
    all: () => runtimes,
    visible,
    get(actor, id) {
      const found = visible(actor).find((r) => r.board.id === id)
      if (found === undefined) throw new NotFound(`there is no board ${id}`)
      return found
    },
    view(actor) {
      return {
        ...(version === undefined ? {} : { version }),
        boards: visible(actor).map((r) => r.board),
      }
    },
    async save(actor, expected, raw) {
      assertEditsInstance(actor)
      const next = parse(
        raw,
        runtimes.map((r) => r.board),
      )
      const leaving = runtimes.filter((r) => !next.some((b) => b.id === r.board.id))
      for (const r of leaving)
        if ((await r.store.liveRuns()).length > 0)
          throw new InvalidInput(
            `agents are running on ${r.board.name}: stop them before removing it`,
          )
      const saved = await saveInstance(store, 'boards', actor, expected, next)
      const opened: BoardRuntime[] = []
      for (const b of next) {
        const kept = runtimes.find((r) => r.board.id === b.id)
        opened.push(kept === undefined ? await deps.open(b) : Object.assign(kept, { board: b }))
      }
      runtimes = opened
      for (const r of leaving) await deps.close(r)
      version = saved.version
      return saved.version
    },
  }
}
