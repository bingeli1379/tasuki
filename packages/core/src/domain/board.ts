import type { Account } from './account'

// One of the boards an engine serves (D155): a tracker or a source, a flow and its cards. The
// id names it in the store and in URLs and never changes; the name is what people see.
export interface Board {
  id: string
  name: string
  // Who sees it besides the admins, by userId. Unset: everyone.
  people?: string[]
}

// Until an admin adds another, the one board every engine starts with.
export const MAIN_BOARD: Board = { id: 'main', name: 'Main' }

const ID = /^[a-z0-9][a-z0-9-]{0,31}$/

export function seesBoard(actor: Account, board: Board): boolean {
  return (
    actor.access === 'admin' || board.people === undefined || board.people.includes(actor.userId)
  )
}

// An id made from a name, free among taken: "GitHub Issues" → github-issues, then -2, -3.
export function boardIdFor(name: string, taken: readonly string[]): string {
  const base =
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'board'
  let id = base
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`
  return id
}

// Problems with a list of boards as an admin saves it; empty when there are none.
export function boardProblems(boards: readonly Board[]): string[] {
  const problems: string[] = []
  if (boards.length === 0) problems.push('keep at least one board')
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const b of boards) {
    if (!ID.test(b.id)) problems.push(`board id "${b.id}" must be lowercase letters, digits and -`)
    if (ids.has(b.id)) problems.push(`two boards have the id ${b.id}`)
    ids.add(b.id)
    const name = b.name.trim()
    if (name === '') problems.push(`board ${b.id} needs a name`)
    if (names.has(name.toLowerCase())) problems.push(`two boards are called ${name}`)
    names.add(name.toLowerCase())
  }
  return problems
}
