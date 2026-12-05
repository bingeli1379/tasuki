// One call to the GitHub REST API: the JSON it answered, and the next page when there is one.
export interface GitHubResponse {
  status: number
  body: unknown
  next?: string
}

// Paths are the API's own, /repos/o/r/issues, or a full next-page URL the API handed back.
export type GitHubHttp = (method: string, path: string, body?: unknown) => Promise<GitHubResponse>

export class GitHubHttpError extends Error {
  override name = 'GitHubHttpError'
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

const API = 'https://api.github.com'
// A request that never answers would hold the poll round with it.
const TIMEOUT_MS = 30_000

export function createHttp(token: string): GitHubHttp {
  return async (method, path, body) => {
    const res = await fetch(path.startsWith('https://') ? path : `${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1]
    const text = await res.text()
    return {
      status: res.status,
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
      ...(next === undefined ? {} : { next }),
    }
  }
}
