import { describeSourceContract } from '@tasuki/testkit'
import { describe, expect, it } from 'vite-plus/test'
import { createHttp, type GitLabHttp } from './client'
import { parseOptions } from './index'
import { createGitLabSource } from './source'

const BASE = 'https://gitlab.example.com'

interface FakeIssue {
  iid: number
  title: string
  description: string | null
  state: string
  assignees: string[]
  notes: { author: { username: string }; created_at: string; body: string; system: boolean }[]
}

// GitLab's issue endpoints as the source calls them, pages of two so paging is exercised.
function fakeGitLab(project = 'group/sub/proj') {
  const issues = new Map<number, FakeIssue>()
  let clock = 0
  const url = (n: number) => `${BASE}/${project}/-/issues/${n}`
  const raw = (i: FakeIssue) => ({
    iid: i.iid,
    web_url: url(i.iid),
    title: i.title,
    description: i.description,
    state: i.state,
    assignees: i.assignees.map((username) => ({ username })),
  })
  const page = <T>(all: T[], path: string) => {
    const at = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? '1')
    const more = all.length > at * 2
    return {
      status: 200,
      body: all.slice((at - 1) * 2, at * 2),
      ...(more ? { next: `${BASE}/api/v4${path.replace(/&page=\d+/, '')}&page=${at + 1}` } : {}),
    }
  }
  const http: GitLabHttp = async (method, rawPath, body) => {
    const path = rawPath.replace(`${BASE}/api/v4`, '')
    const base = `/projects/${encodeURIComponent(project)}/issues`
    if (method === 'GET' && path.startsWith(`${base}?`)) {
      const who = /assignee_username=([^&]+)/.exec(path)?.[1]
      const open = [...issues.values()].filter(
        (i) => i.state === 'opened' && (who === undefined || i.assignees.includes(who)),
      )
      return page(open.map(raw), path)
    }
    if (
      method === 'GET' &&
      path.startsWith(`/projects/${encodeURIComponent(project)}/members/all?`)
    )
      return page(
        [
          { username: 'eli', name: 'Eli Ye', avatar_url: 'https://gitlab.example/eli.png' },
          { username: 'ann', name: 'Ann', avatar_url: null },
          { username: 'bo' },
        ],
        path,
      )
    const m = /^(.+)\/(\d+)(\/notes)?/.exec(path)
    const issue = m?.[1] === base ? issues.get(Number(m[2])) : undefined
    if (issue === undefined) return { status: 404, body: { message: '404 Not found' } }
    if (m?.[3] !== undefined) {
      if (method === 'POST') {
        issue.notes.push({
          author: { username: 'tasuki-bot' },
          created_at: new Date(++clock * 1000).toISOString(),
          body: (body as { body: string }).body,
          system: false,
        })
        return { status: 201, body: {} }
      }
      return page(issue.notes, path)
    }
    if (method === 'PUT') {
      issue.state = (body as { state_event: string }).state_event === 'close' ? 'closed' : 'opened'
      return { status: 200, body: raw(issue) }
    }
    return { status: 200, body: raw(issue) }
  }
  const add = (title: string, description: string | null, more: Partial<FakeIssue> = {}) => {
    const iid = issues.size + 1
    issues.set(iid, { iid, title, description, state: 'opened', assignees: [], notes: [], ...more })
    return iid
  }
  return { http, issues, add, url }
}

const options = { baseUrl: BASE, project: 'group/sub/proj', token: 't' }

describeSourceContract('gitlab (fake)', async () => {
  const gl = fakeGitLab()
  return {
    source: createGitLabSource(gl.http, options),
    open: async (title, body, comments = []) => {
      const n = gl.add(title, body === '' ? null : body)
      const notes = gl.issues.get(n)?.notes ?? []
      for (const c of comments)
        notes.push({
          author: { username: 'eli' },
          created_at: `2026-12-05T00:00:0${notes.length}Z`,
          body: c,
          system: false,
        })
      return gl.url(n)
    },
    closeElsewhere: async (key) => {
      const issue = gl.issues.get(Number(/\d+$/.exec(key)?.[0]))
      if (issue !== undefined) issue.state = 'closed'
    },
  }
})

describe('gitlab source', () => {
  it('takes every open issue with its assignees, reads every page, and leaves out what GitLab says itself (D158)', async () => {
    const gl = fakeGitLab()
    gl.add('mine 1', 'a', { assignees: ['eli'] })
    gl.add('theirs', 'b', { assignees: ['ann'] })
    gl.add('mine 2', null, {
      assignees: ['eli'],
      notes: [
        {
          author: { username: 'eli' },
          created_at: '1',
          body: 'changed the description',
          system: true,
        },
        { author: { username: 'ann' }, created_at: '2', body: 'Looks fine.', system: false },
      ],
    })
    gl.add('mine 3', 'c', { assignees: ['eli'] })
    const mine = createGitLabSource(gl.http, { ...options, assignee: 'eli' })
    expect((await mine.list()).map((i) => [i.name, i.title, i.body, i.assignees])).toEqual([
      ['#1', 'mine 1', 'a', ['eli']],
      ['#2', 'theirs', 'b', ['ann']],
      ['#3', 'mine 2', '', ['eli']],
      ['#4', 'mine 3', 'c', ['eli']],
    ])
    expect(mine.assignee).toBe('eli')
    expect(await mine.people?.()).toEqual([
      { id: 'eli', name: 'Eli Ye', avatar: 'https://gitlab.example/eli.png' },
      { id: 'ann', name: 'Ann' },
      { id: 'bo', name: 'bo' },
    ])
    expect((await mine.get(gl.url(3)))?.comments).toEqual([
      { author: 'ann', createdAt: '2', body: 'Looks fine.' },
    ])
  })

  it('reaches an issue of another project by its URL, and refuses one from another GitLab', async () => {
    const gl = fakeGitLab('other/repo')
    gl.add('elsewhere', 'x')
    const source = createGitLabSource(gl.http, options)
    expect((await source.get(gl.url(1)))?.issue.title).toBe('elsewhere')
    expect((await source.get(`${BASE}/other/repo/-/work_items/1`))?.issue.title).toBe('elsewhere')
    await expect(source.get('https://github.com/o/r/issues/1')).rejects.toThrow('not an issue URL')
  })

  it('says what is wrong with the options, gitlab.com when no address is given', () => {
    expect(parseOptions({ project: '/g/p/', token: 't' })).toEqual({
      baseUrl: 'https://gitlab.com',
      project: 'g/p',
      token: 't',
    })
    expect(parseOptions({ baseUrl: 'https://git.me/', project: 'g/p', token: 't' }).baseUrl).toBe(
      'https://git.me',
    )
    expect(() => parseOptions({ project: 'p', token: 't' })).toThrow('group/name')
    expect(() => parseOptions({ baseUrl: 'git.me', project: 'g/p', token: 't' })).toThrow('address')
    expect(() => parseOptions({ project: 'g/p' })).toThrow('token')
  })
})

// The real thing (D154): GITLAB_TOKEN with the api scope on GITLAB_TEST_PROJECT, at GITLAB_URL
// (gitlab.com when unset). Each run opens a handful of issues there and closes them at the end.
if (process.env['TASUKI_TEST_GITLAB'] === '1') {
  const baseUrl = process.env['GITLAB_URL'] ?? 'https://gitlab.com'
  const token = process.env['GITLAB_TOKEN'] ?? ''
  const project = process.env['GITLAB_TEST_PROJECT'] ?? ''
  describeSourceContract('gitlab', async () => {
    const http = createHttp(baseUrl, token)
    const at = `/projects/${encodeURIComponent(project)}/issues`
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await http(method, path, body)
      if (res.status >= 400) throw new Error(`${method} ${path}: ${res.status}`)
      return res.body as { web_url: string; iid: number }
    }
    return {
      source: createGitLabSource(http, { baseUrl, project, token }),
      open: async (title, body, comments = []) => {
        const issue = await call('POST', at, { title, description: body })
        for (const c of comments) await call('POST', `${at}/${issue.iid}/notes`, { body: c })
        return issue.web_url
      },
      closeElsewhere: async (key) => {
        await call('PUT', `${at}/${/\d+$/.exec(key)?.[0]}`, { state_event: 'close' })
      },
    }
  })
}
