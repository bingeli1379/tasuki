import { describe, expect, it } from 'vite-plus/test'
import { completionAt, piecesOf } from './skill-completion'

const names = ['sdd:apply', 'sdd:propose', 'sdd:quick', 'skills:notes']

describe('completing a skill in a prompt (D126)', () => {
  it('offers the rest of the first match after a slash, and how many more match', () => {
    expect(completionAt('Then /sdd:a', 11, names)).toEqual({
      ghost: 'pply',
      others: 0,
      name: 'sdd:apply',
    })
    expect(completionAt('/sdd', 4, names)).toEqual({
      ghost: ':apply',
      others: 2,
      name: 'sdd:apply',
    })
    expect(completionAt('/', 1, names)?.others).toBe(3)
  })

  it('offers nothing mid-line, mid-word, past a full name or with no match', () => {
    expect(completionAt('/sdd:a more', 6, names)).toBeUndefined()
    expect(completionAt('a/sdd', 5, names)).toBeUndefined()
    expect(completionAt('/sdd:apply', 10, names)).toBeUndefined()
    expect(completionAt('/zzz', 4, names)).toBeUndefined()
    expect(completionAt('/sdd:a\nnext', 6, names)?.ghost).toBe('pply')
  })

  it("colours only the agent's own skills, where a word starts", () => {
    expect(piecesOf('Run /sdd:apply then /nope:x or a/sdd:quick.', names)).toEqual([
      { text: 'Run ' },
      { text: '/sdd:apply', skill: true },
      { text: ' then /nope:x or a/sdd:quick.' },
    ])
    expect(piecesOf('Use /sdd:quick.', names)).toEqual([
      { text: 'Use ' },
      { text: '/sdd:quick', skill: true },
      { text: '.' },
    ])
  })
})
