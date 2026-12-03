import { describe, expect, it } from 'vite-plus/test'
import type { Comment } from '../../domain/comment'
import { trackerStub } from '../../testing/tracker-stub'
import { InvalidInput } from '../invalid-input'
import { NotFound } from '../not-found'
import { deleteComment } from './delete-comment'

const comment = (over: Partial<Comment>): Comment => ({
  id: '1',
  target: 'X-1',
  author: 'human',
  kind: 'note',
  body: 'b',
  createdAt: '',
  ...over,
})

function setup(comments: Comment[]) {
  const log: string[] = []
  const tracker = trackerStub({
    comments: () => Promise.resolve(comments),
    deleteComment: (target, id) => (log.push(`delete ${target} ${id}`), Promise.resolve()),
    addComment: (c) => (
      log.push(`${c.kind} ${c.body}`),
      Promise.resolve({ ...c, id: '9', createdAt: '' })
    ),
  })
  return { tracker, log }
}

describe('deleteComment (D125)', () => {
  it("deletes a person's own note and leaves a line saying so", async () => {
    const { tracker, log } = setup([comment({ authorName: 'Amy' })])
    await deleteComment(tracker, { ref: 'X-1', id: '1', by: 'Amy' })
    expect(log).toEqual(['delete X-1 1', 'system Deleted a comment.'])
  })

  it('where nobody signs in, every note a person left is theirs, whatever name it shows', async () => {
    for (const c of [comment({}), comment({ authorName: 'The engine on Jira' })]) {
      const { tracker, log } = setup([c])
      await deleteComment(tracker, { ref: 'X-1', id: '1', by: '' })
      expect(log[0]).toBe('delete X-1 1')
    }
  })

  it("refuses another person's note, an agent's, a system line, and a missing one", async () => {
    for (const c of [
      comment({ authorName: 'Bob' }),
      comment({}),
      comment({ author: 'agent', authorName: 'Amy' }),
      comment({ kind: 'system', authorName: 'Amy' }),
    ]) {
      const { tracker, log } = setup([c])
      await expect(
        deleteComment(tracker, { ref: 'X-1', id: '1', by: 'Amy' }),
      ).rejects.toBeInstanceOf(InvalidInput)
      expect(log).toEqual([])
    }
    const { tracker } = setup([])
    await expect(deleteComment(tracker, { ref: 'X-1', id: '1', by: '' })).rejects.toBeInstanceOf(
      NotFound,
    )
  })
})
