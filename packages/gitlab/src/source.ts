import type { Person, SourceComment, SourceIssue, SourcePort } from '@tasuki/core'
import { GitLabHttpError, type GitLabHttp, type GitLabResponse } from './client'

export interface GitLabOptions {
  // https://gitlab.com, or a GitLab of one's own.
  baseUrl: string
  // The project's path, group/subgroup/name.
  project: string
  token: string
  // A username: the agents work only on issues assigned to it, while every open issue comes
  // onto the board. Unset: everyone's (D158).
  assignee?: string
}

interface RawIssue {
  iid: number
  web_url: string
  title: string
  description: string | null
  state: string
  assignees?: { username: string }[]
}

interface RawNote {
  author: { username: string } | null
  created_at: string
  body: string
  // What GitLab writes itself: "changed the description", "closed".
  system: boolean
}

const toIssue = (r: RawIssue): SourceIssue => ({
  key: r.web_url,
  name: `#${r.iid}`,
  url: r.web_url,
  title: r.title,
  body: r.description ?? '',
  closed: r.state === 'closed',
  assignees: (r.assignees ?? []).map((a) => a.username),
})

const projectPath = (project: string) => `/projects/${encodeURIComponent(project)}`

export function createGitLabSource(http: GitLabHttp, options: GitLabOptions): SourcePort {
  // Each key is the issue's web URL, which names its project too, so a link kept from a project
  // the Tracker page no longer points at still reaches its own issue (D154). gitlab.com hands out
  // /-/work_items/N since issues became work items (seen 2026-12-05); the REST API still reads
  // them at /issues/N.
  const pathOf = (key: string): string => {
    const prefix = `${options.baseUrl}/`
    const m = key.startsWith(prefix)
      ? /^(.+)\/-\/(?:issues|work_items)\/(\d+)$/.exec(key.slice(prefix.length))
      : null
    if (m === null) throw new Error(`not an issue URL of ${options.baseUrl}: ${key}`)
    return `${projectPath(m[1] ?? '')}/issues/${m[2]}`
  }
  const call = async (method: string, path: string, body?: unknown): Promise<GitLabResponse> => {
    const res = await http(method, path, body)
    if (res.status >= 400) {
      const message = JSON.stringify((res.body as { message?: unknown } | undefined)?.message ?? '')
      throw new GitLabHttpError(`GitLab ${method} ${path}: ${res.status} ${message}`, res.status)
    }
    return res
  }
  const all = async <T>(path: string): Promise<T[]> => {
    const out: T[] = []
    for (let next: string | undefined = path; next !== undefined;) {
      const res: GitLabResponse = await call('GET', next)
      out.push(...(res.body as T[]))
      next = res.next
    }
    return out
  }
  return {
    ...(options.assignee === undefined ? {} : { assignee: options.assignee }),
    people: () => people(http, options.project),
    async list() {
      const raw = await all<RawIssue>(
        `${projectPath(options.project)}/issues?state=opened&per_page=100`,
      )
      return raw.map(toIssue)
    },
    async get(key) {
      const path = pathOf(key)
      let issue: RawIssue
      try {
        issue = (await call('GET', path)).body as RawIssue
      } catch (e) {
        if (e instanceof GitLabHttpError && e.status === 404) return undefined
        throw e
      }
      const notes = await all<RawNote>(`${path}/notes?sort=asc&order_by=created_at&per_page=100`)
      return {
        issue: toIssue(issue),
        comments: notes
          .filter((n) => !n.system)
          .map((n): SourceComment => ({
            author: n.author?.username ?? 'ghost',
            createdAt: n.created_at,
            body: n.body,
          })),
      }
    },
    async comment(key, body) {
      await call('POST', `${pathOf(key)}/notes`, { body })
    },
    async close(key) {
      await call('PUT', pathOf(key), { state_event: 'close' })
    },
    async reopen(key) {
      await call('PUT', pathOf(key), { state_event: 'reopen' })
    },
  }
}

// Who issues in the project can be assigned to, for the Tracker page and the board's filter.
export async function people(http: GitLabHttp, project: string): Promise<Person[]> {
  const out: Person[] = []
  for (
    let next: string | undefined = `${projectPath(project)}/members/all?per_page=100`;
    next !== undefined;
  ) {
    const res: GitLabResponse = await http('GET', next)
    if (res.status >= 400)
      throw new Error(
        `GitLab could not read ${project}: ${res.status} ${JSON.stringify((res.body as { message?: unknown } | undefined)?.message ?? '')}`,
      )
    out.push(
      ...(res.body as { username: string; name?: string; avatar_url?: string | null }[]).map(
        (u) => ({
          id: u.username,
          name: u.name ?? u.username,
          ...(typeof u.avatar_url === 'string' ? { avatar: u.avatar_url } : {}),
        }),
      ),
    )
    next = res.next
  }
  return out
}
