// Completing a skill in a rule's prompt the way the claude terminal does: what is typed after a
// slash, up to the caret, is matched against the agent's skills; the first match's rest shows
// in grey after the caret and Tab takes it (D126).

// A slash command as a prompt writes it, where a word starts.
const NAME = /(^|\s)(\/[\w.-]+(?::[\w.-]+)?)/g
const TYPING = /(?:^|\s)\/([\w.:-]*)$/

export interface Completion {
  // The rest of the first match, to show after the caret.
  ghost: string
  // How many more match.
  others: number
  // The first match's name, e.g. sdd:apply.
  name: string
}

// Only at the end of a line: grey text in front of what follows would push it out of place.
export function completionAt(
  text: string,
  caret: number,
  names: readonly string[],
): Completion | undefined {
  const after = text.slice(caret)
  if (after !== '' && !after.startsWith('\n')) return undefined
  const typed = TYPING.exec(text.slice(0, caret))?.[1]
  if (typed === undefined) return undefined
  const matches = names.filter((n) => n.startsWith(typed) && n !== typed)
  const [first] = matches
  if (first === undefined) return undefined
  return { ghost: first.slice(typed.length), others: matches.length - 1, name: first }
}

export interface Piece {
  text: string
  // A slash command naming one of the agent's skills.
  skill?: boolean
  // Offered, not typed: the rest of a skill being typed.
  ghost?: boolean
}

// The prompt cut where the agent's skills are named, to colour them.
export function piecesOf(text: string, names: readonly string[]): Piece[] {
  const pieces: Piece[] = []
  let at = 0
  for (const m of text.matchAll(NAME)) {
    // A full stop after it ends the sentence, not the name.
    const command = (m[2] ?? '').replace(/\.+$/, '')
    if (!names.includes(command.slice(1))) continue
    const start = (m.index ?? 0) + (m[1]?.length ?? 0)
    if (start > at) pieces.push({ text: text.slice(at, start) })
    pieces.push({ text: command, skill: true })
    at = start + command.length
  }
  if (at < text.length) pieces.push({ text: text.slice(at) })
  return pieces
}
