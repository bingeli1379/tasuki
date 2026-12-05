// One call to the GitLab REST API: the JSON it answered, and the next page when there is one.
export interface GitLabResponse {
  status: number
  body: unknown
  next?: string
}

// Paths are the API's own, /projects/:id/issues, or a full next-page URL the API handed back.
export type GitLabHttp = (method: string, path: string, body?: unknown) => Promise<GitLabResponse>

export class GitLabHttpError extends Error {
  override name = 'GitLabHttpError'
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

// A request that never answers would hold the poll round with it.
const TIMEOUT_MS = 30_000

export function createHttp(baseUrl: string, token: string): GitLabHttp {
  return async (method, path, body) => {
    const res = await fetch(
      path.startsWith('https://') || path.startsWith('http://') ? path : `${baseUrl}/api/v4${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    )
    const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1]
    const text = await res.text()
    return {
      status: res.status,
      body: text === '' ? undefined : (JSON.parse(text) as unknown),
      ...(next === undefined ? {} : { next }),
    }
  }
}
