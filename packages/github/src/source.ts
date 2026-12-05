import type { Person, SourceComment, SourceIssue, SourcePort } from '@tasuki/core'
import { GitHubHttpError, type GitHubHttp, type GitHubResponse } from './client'

export interface GitHubOptions {
  // owner/name
  repo: string
  token: string
  // A login: the agents work only on issues assigned to it, while every open issue comes onto
  // the board. Unset: everyone's (D158).
  assignee?: string
}

interface RawIssue {
  number: number
  html_url: string
  title: string
  body: string | null
  state: string
  assignees?: { login: string }[]
  pull_request?: unknown
}

interface RawComment {
  user: { login: string } | null
  created_at: string
  body: string | null
}

// Each key is the issue's web URL, which names its repo too, so a link kept from a repo the
// Tracker page no longer points at still reaches its own issue (D154).
function pathOf(key: string): string {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/.exec(key)
  if (m === null) throw new Error(`not a GitHub issue URL: ${key}`)
  return `/repos/${m[1]}/${m[2]}/issues/${m[3]}`
}

const toIssue = (r: RawIssue): SourceIssue => ({
  key: r.html_url,
  name: `#${r.number}`,
  url: r.html_url,
  title: r.title,
  body: r.body ?? '',
  closed: r.state === 'closed',
  assignees: (r.assignees ?? []).map((a) => a.login),
})

export function createGitHubSource(http: GitHubHttp, options: GitHubOptions): SourcePort {
  const call = async (method: string, path: string, body?: unknown): Promise<GitHubResponse> => {
    const res = await http(method, path, body)
    if (res.status >= 400) {
      const message = (res.body as { message?: string } | undefined)?.message ?? ''
      throw new GitHubHttpError(`GitHub ${method} ${path}: ${res.status} ${message}`, res.status)
    }
    return res
  }
  const all = async <T>(path: string): Promise<T[]> => {
    const out: T[] = []
    for (let next: string | undefined = path; next !== undefined;) {
      const res: GitHubResponse = await call('GET', next)
      out.push(...(res.body as T[]))
      next = res.next
    }
    return out
  }
  return {
    ...(options.assignee === undefined ? {} : { assignee: options.assignee }),
    people: () => people(http, options.repo),
    async list() {
      const raw = await all<RawIssue>(`/repos/${options.repo}/issues?state=open&per_page=100`)
      // The issues list carries pull requests too.
      return raw.filter((r) => r.pull_request === undefined).map(toIssue)
    },
    async get(key) {
      const path = pathOf(key)
      let issue: RawIssue
      try {
        issue = (await call('GET', path)).body as RawIssue
      } catch (e) {
        // 404 gone or out of reach, 410 deleted.
        if (e instanceof GitHubHttpError && (e.status === 404 || e.status === 410)) return undefined
        throw e
      }
      const comments = await all<RawComment>(`${path}/comments?per_page=100`)
      return {
        issue: toIssue(issue),
        comments: comments.map((c): SourceComment => ({
          author: c.user?.login ?? 'ghost',
          createdAt: c.created_at,
          body: c.body ?? '',
        })),
      }
    },
    async comment(key, body) {
      await call('POST', `${pathOf(key)}/comments`, { body })
    },
    async close(key) {
      await call('PATCH', pathOf(key), { state: 'closed', state_reason: 'completed' })
    },
    async reopen(key) {
      await call('PATCH', pathOf(key), { state: 'open' })
    },
  }
}

// Who issues in the repo can be assigned to, for the Tracker page and the board's filter.
export async function people(http: GitHubHttp, repo: string): Promise<Person[]> {
  const out: Person[] = []
  for (
    let next: string | undefined = `/repos/${repo}/assignees?per_page=100`;
    next !== undefined;
  ) {
    const res: GitHubResponse = await http('GET', next)
    if (res.status >= 400) {
      const message = (res.body as { message?: string } | undefined)?.message ?? ''
      throw new Error(`GitHub could not read ${repo}: ${res.status} ${message}`)
    }
    out.push(
      ...(res.body as { login: string; avatar_url?: string }[]).map((u) => ({
        id: u.login,
        name: u.login,
        ...(u.avatar_url === undefined ? {} : { avatar: u.avatar_url }),
      })),
    )
    next = res.next
  }
  return out
}
