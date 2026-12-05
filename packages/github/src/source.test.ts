import { describeSourceContract } from '@tasuki/testkit'
import { describe, expect, it } from 'vite-plus/test'
import { createHttp, type GitHubHttp } from './client'
import { parseOptions } from './index'
import { createGitHubSource } from './source'

interface FakeIssue {
  number: number
  title: string
  body: string | null
  state: string
  assignees: string[]
  pull_request?: object
  comments: { user: { login: string }; created_at: string; body: string }[]
}

// GitHub's issue endpoints as the source calls them, pages of two so paging is exercised.
function fakeGitHub(repo = 'o/r') {
  const issues = new Map<number, FakeIssue>()
  let clock = 0
  const url = (n: number) => `https://github.com/${repo}/issues/${n}`
  const raw = (i: FakeIssue) => ({
    number: i.number,
    html_url: url(i.number),
    title: i.title,
    body: i.body,
    state: i.state,
    assignees: i.assignees.map((login) => ({ login })),
    ...(i.pull_request === undefined ? {} : { pull_request: i.pull_request }),
  })
  const page = <T>(all: T[], path: string) => {
    const at = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1')
    const more = all.length > at * 2
    return {
      status: 200,
      body: all.slice((at - 1) * 2, at * 2),
      ...(more
        ? { next: `https://api.github.com${path.replace(/&page=\d+/, '')}&page=${at + 1}` }
        : {}),
    }
  }
  const http: GitHubHttp = async (method, rawPath, body) => {
    const path = rawPath.replace('https://api.github.com', '')
    const base = `/repos/${repo}/issues`
    if (method === 'GET' && path.startsWith(`${base}?`)) {
      const who = /assignee=([^&]+)/.exec(path)?.[1]
      const open = [...issues.values()].filter(
        (i) => i.state === 'open' && (who === undefined || i.assignees.includes(who)),
      )
      return page(open.map(raw), path)
    }
    if (method === 'GET' && path.startsWith(`/repos/${repo}/assignees?`))
      return page(
        [
          { login: 'eli', avatar_url: 'https://avatars.example/eli' },
          { login: 'ann', avatar_url: 'https://avatars.example/ann' },
          { login: 'bo' },
        ],
        path,
      )
    const m = new RegExp(`^${base}/(\\d+)(/comments)?`).exec(path)
    const issue = m === null ? undefined : issues.get(Number(m[1]))
    if (issue === undefined) return { status: 404, body: { message: 'Not Found' } }
    if (m?.[2] !== undefined) {
      if (method === 'POST') {
        issue.comments.push({
          user: { login: 'tasuki-bot' },
          created_at: new Date(++clock * 1000).toISOString(),
          body: (body as { body: string }).body,
        })
        return { status: 201, body: {} }
      }
      return page(issue.comments, path)
    }
    if (method === 'PATCH') {
      issue.state = (body as { state: string }).state
      return { status: 200, body: raw(issue) }
    }
    return { status: 200, body: raw(issue) }
  }
  const add = (title: string, body: string | null, more: Partial<FakeIssue> = {}) => {
    const number = issues.size + 1
    issues.set(number, { number, title, body, state: 'open', assignees: [], comments: [], ...more })
    return number
  }
  return { http, issues, add, url }
}

describeSourceContract('github (fake)', async () => {
  const gh = fakeGitHub()
  return {
    source: createGitHubSource(gh.http, { repo: 'o/r', token: 't' }),
    open: async (title, body, comments = []) => {
      const n = gh.add(title, body === '' ? null : body)
      for (const c of comments)
        gh.issues.get(n)?.comments.push({
          user: { login: 'eli' },
          created_at: `2026-12-05T00:00:0${gh.issues.get(n)?.comments.length}Z`,
          body: c,
        })
      return gh.url(n)
    },
    closeElsewhere: async (key) => {
      const issue = gh.issues.get(Number(/\d+$/.exec(key)?.[0]))
      if (issue !== undefined) issue.state = 'closed'
    },
  }
})

describe('github source', () => {
  it('takes every open issue with its assignees, leaves pull requests out, and reads every page (D158)', async () => {
    const gh = fakeGitHub()
    gh.add('mine 1', 'a', { assignees: ['eli'] })
    gh.add('a pull request', 'b', { assignees: ['eli'], pull_request: {} })
    gh.add('theirs', 'c', { assignees: ['ann'] })
    gh.add('mine 2', 'd', { assignees: ['eli'] })
    gh.add('mine 3', null, { assignees: ['eli'] })
    const everyone = createGitHubSource(gh.http, { repo: 'o/r', token: 't' })
    const mine = createGitHubSource(gh.http, { repo: 'o/r', token: 't', assignee: 'eli' })
    // The assignee says whose the agents work on, not what comes in.
    expect(await mine.list()).toEqual(await everyone.list())
    expect(await mine.list()).toEqual([
      {
        key: gh.url(1),
        name: '#1',
        url: gh.url(1),
        title: 'mine 1',
        body: 'a',
        closed: false,
        assignees: ['eli'],
      },
      {
        key: gh.url(3),
        name: '#3',
        url: gh.url(3),
        title: 'theirs',
        body: 'c',
        closed: false,
        assignees: ['ann'],
      },
      {
        key: gh.url(4),
        name: '#4',
        url: gh.url(4),
        title: 'mine 2',
        body: 'd',
        closed: false,
        assignees: ['eli'],
      },
      {
        key: gh.url(5),
        name: '#5',
        url: gh.url(5),
        title: 'mine 3',
        body: '',
        closed: false,
        assignees: ['eli'],
      },
    ])
    expect(mine.assignee).toBe('eli')
    expect(everyone.assignee).toBeUndefined()
  })

  it('lists who issues can be assigned to, with their pictures, over every page', async () => {
    const gh = fakeGitHub()
    const source = createGitHubSource(gh.http, { repo: 'o/r', token: 't' })
    expect(await source.people?.()).toEqual([
      { id: 'eli', name: 'eli', avatar: 'https://avatars.example/eli' },
      { id: 'ann', name: 'ann', avatar: 'https://avatars.example/ann' },
      { id: 'bo', name: 'bo' },
    ])
  })

  it('reaches an issue of another repo by its URL, and refuses a key that is not one', async () => {
    const gh = fakeGitHub('other/repo')
    gh.add('elsewhere', 'x')
    const source = createGitHubSource(gh.http, { repo: 'o/r', token: 't' })
    expect((await source.get(gh.url(1)))?.issue.title).toBe('elsewhere')
    await expect(source.get('https://gitlab.com/o/r/-/issues/1')).rejects.toThrow(
      'not a GitHub issue URL',
    )
  })

  it('says what is wrong with the options', () => {
    expect(() => parseOptions({ repo: 'nope', token: 't' })).toThrow('owner/name')
    expect(() => parseOptions({ repo: 'o/r' })).toThrow('token')
    expect(parseOptions({ repo: ' o/r ', token: 't', assignee: '' })).toEqual({
      repo: 'o/r',
      token: 't',
    })
  })
})

// The real thing (D154): GITHUB_TOKEN with write access to issues on GITHUB_TEST_REPO. Each run
// opens a handful of issues there and closes them at the end.
const real = process.env['TASUKI_TEST_GITHUB'] === '1'
if (real) {
  const token = process.env['GITHUB_TOKEN'] ?? ''
  const repo = process.env['GITHUB_TEST_REPO'] ?? ''
  describeSourceContract('github', async () => {
    const http = createHttp(token)
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await http(method, path, body)
      if (res.status >= 400) throw new Error(`${method} ${path}: ${res.status}`)
      return res.body as { html_url: string; number: number }
    }
    return {
      source: createGitHubSource(http, { repo, token }),
      open: async (title, body, comments = []) => {
        const issue = await call('POST', `/repos/${repo}/issues`, { title, body })
        for (const c of comments)
          await call('POST', `/repos/${repo}/issues/${issue.number}/comments`, { body: c })
        return issue.html_url
      },
      closeElsewhere: async (key) => {
        await call('PATCH', `/repos/${repo}/issues/${/\d+$/.exec(key)?.[0]}`, { state: 'closed' })
      },
    }
  })
}
