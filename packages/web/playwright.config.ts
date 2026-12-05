import { defineConfig, type PlaywrightTestConfig } from '@playwright/test'
import { DEFAULT_WORKFLOW } from '@tasuki/core'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repoRoot = resolve(import.meta.dirname, '../..')
const envFile = join(repoRoot, '.env')
if (existsSync(envFile)) process.loadEnvFile(envFile)

const jiraVars = [
  'JIRA_BASE_URL',
  'JIRA_EMAIL',
  'JIRA_API_TOKEN',
  'JIRA_TEST_PROJECT',
  'JIRA_TEST_ITEM_TYPE',
  'JIRA_TEST_ITEM_STATUSES',
  'JIRA_TEST_TASK_TYPE',
  'JIRA_TEST_TASK_STATUSES',
  'JIRA_TEST_LINK_TYPE',
]
// Only from `pnpm e2e:jira` or `pnpm e2e:jira-direct` (D145): either project empties the Jira
// test project first.
const withJira = process.env['TASUKI_TEST_JIRA'] === '1' && jiraVars.every((v) => process.env[v])

// Only from `pnpm e2e:github` and `pnpm e2e:gitlab` (D154): each project closes every open
// issue in its test repo or project first, as the jira one empties its project.
const withGitHub =
  process.env['TASUKI_TEST_GITHUB'] === '1' &&
  ['GITHUB_TOKEN', 'GITHUB_TEST_REPO'].every((v) => process.env[v])
const withGitLab =
  process.env['TASUKI_TEST_GITLAB'] === '1' &&
  ['GITLAB_TOKEN', 'GITLAB_TEST_PROJECT'].every((v) => process.env[v])
const gitlabUrl = process.env['GITLAB_URL'] ?? 'https://gitlab.com'

// Workers load this file again; reuse the folder the main process made.
process.env['TASUKI_E2E_DIR'] ??= mkdtempSync(join(tmpdir(), 'tasuki-e2e-'))
const dir = process.env['TASUKI_E2E_DIR']

// --project names given on the command line; none means every project runs.
const picked = process.argv.flatMap((arg, i, all) =>
  arg === '--project' ? [all[i + 1]] : arg.startsWith('--project=') ? [arg.slice(10)] : [],
)

// Both Jira projects watch KAN, and a Jira project takes one engine (D66): jira-direct runs only
// when asked for by name, never next to jira. Workers load this file without the command line,
// so they read the main process's pick.
process.env['TASUKI_E2E_JIRA_PROJECTS'] ??= JSON.stringify(
  ['jira', 'jira-direct'].filter((name) =>
    name === 'jira' ? picked.length === 0 || picked.includes(name) : picked.includes(name),
  ),
)
const jiraProjects: string[] = JSON.parse(process.env['TASUKI_E2E_JIRA_PROJECTS'])
if (withJira && jiraProjects.length > 1)
  throw new Error('jira and jira-direct both watch the Jira test project: run them one at a time')

// The Jira project is shared with whatever was tried on it by hand, and the engine under test
// picks up any item in a watched status: a leftover [fake:hang] holds a Run slot for good. So
// every Jira run starts from an empty project. Before the web servers start, so no engine has
// claimed a leftover yet; once, since workers load this file again.
async function emptyJiraProject(): Promise<void> {
  const { JIRA_BASE_URL: base, JIRA_EMAIL, JIRA_API_TOKEN } = process.env
  const headers = {
    Authorization: `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64')}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
  const jql = `project = ${process.env['JIRA_TEST_PROJECT']} AND issuetype = ${process.env['JIRA_TEST_ITEM_TYPE']}`
  const keys: string[] = []
  let nextPageToken: string | undefined
  do {
    const res = await fetch(`${base}/rest/api/3/search/jql`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jql, fields: ['key'], maxResults: 100, nextPageToken }),
    })
    if (!res.ok) throw new Error(`emptying the Jira test project: search ${res.status}`)
    const page = (await res.json()) as { issues: { key: string }[]; nextPageToken?: string }
    keys.push(...page.issues.map((i) => i.key))
    nextPageToken = page.nextPageToken
  } while (nextPageToken !== undefined)
  for (const key of keys) {
    const res = await fetch(`${base}/rest/api/3/issue/${key}?deleteSubtasks=true`, {
      method: 'DELETE',
      headers,
    })
    if (!res.ok && res.status !== 404)
      throw new Error(`emptying the Jira test project: delete ${key} ${res.status}`)
  }
}
if (withJira && jiraProjects.length > 0 && process.env['TASUKI_E2E_JIRA_EMPTIED'] === undefined) {
  process.env['TASUKI_E2E_JIRA_EMPTIED'] = '1'
  await emptyJiraProject()
}

// Every open issue in the test repo comes onto the board, so a run starts with none.
async function closeGitHubIssues(): Promise<void> {
  const headers = {
    Authorization: `Bearer ${process.env['GITHUB_TOKEN']}`,
    Accept: 'application/vnd.github+json',
  }
  const repo = process.env['GITHUB_TEST_REPO']
  for (;;) {
    const res = await fetch(`https://api.github.com/repos/${repo}/issues?state=open&per_page=100`, {
      headers,
    })
    if (!res.ok) throw new Error(`closing the GitHub test issues: list ${res.status}`)
    const open = ((await res.json()) as { number: number; pull_request?: unknown }[]).filter(
      (i) => i.pull_request === undefined,
    )
    if (open.length === 0) return
    for (const i of open) {
      const closed = await fetch(`https://api.github.com/repos/${repo}/issues/${i.number}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
      })
      if (!closed.ok)
        throw new Error(`closing the GitHub test issues: #${i.number} ${closed.status}`)
    }
    // The list lags the closes by a few seconds (D154).
    await new Promise((r) => setTimeout(r, 6000))
  }
}
if (
  withGitHub &&
  (picked.length === 0 || picked.includes('github')) &&
  process.env['TASUKI_E2E_GITHUB_CLOSED'] === undefined
) {
  process.env['TASUKI_E2E_GITHUB_CLOSED'] = '1'
  await closeGitHubIssues()
}

async function closeGitLabIssues(): Promise<void> {
  const at = `${gitlabUrl}/api/v4/projects/${encodeURIComponent(String(process.env['GITLAB_TEST_PROJECT']))}/issues`
  const headers = {
    Authorization: `Bearer ${process.env['GITLAB_TOKEN']}`,
    'Content-Type': 'application/json',
  }
  for (;;) {
    const res = await fetch(`${at}?state=opened&per_page=100`, { headers })
    if (!res.ok) throw new Error(`closing the GitLab test issues: list ${res.status}`)
    const open = (await res.json()) as { iid: number }[]
    if (open.length === 0) return
    for (const i of open) {
      const closed = await fetch(`${at}/${i.iid}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ state_event: 'close' }),
      })
      if (!closed.ok) throw new Error(`closing the GitLab test issues: #${i.iid} ${closed.status}`)
    }
    await new Promise((r) => setTimeout(r, 6000))
  }
}
if (
  withGitLab &&
  (picked.length === 0 || picked.includes('gitlab')) &&
  process.env['TASUKI_E2E_GITLAB_CLOSED'] === undefined
) {
  process.env['TASUKI_E2E_GITLAB_CLOSED'] = '1'
  await closeGitLabIssues()
}

// The poll interval and the agents are instance settings, saved by flow.setup.ts (D105,
// D107). The fake runner is on no page's list, so it is saved through the API.
const agents = { fake: { plugin: '@tasuki/fake-runner', options: { seconds: 10 } } }

// Rules split and execute on the fake runner (S4, S6), and an AI review station
// whose rule sends the item one of two ways (W2). Flow settings live in the store (D91), so
// flow.setup.ts saves them through the API before the board tests start. A rule has no mode
// (D109): the fake runner reads its job off the prompt's "Your job:" line, as the templates
// start.
const rules = [
  {
    id: 'split',
    watch: 'ready-to-split',
    claim: 'splitting',
    agent: 'fake',
    prompt: 'Your job: split the item into tasks.',
    outcomes: { succeeded: 'split-review', needs_input: 'needs-answers' },
  },
  {
    id: 'execute',
    watch: 'in-progress',
    agent: 'fake',
    prompt: "Your job: carry out the item's tasks until every one is done.",
    outcomes: { succeeded: 'in-review', needs_input: 'blocked', blocked_manual: 'blocked' },
  },
  {
    id: 'ai-review',
    watch: 'ai-review',
    agent: 'fake',
    prompt: 'Your job: review the item.',
    outcomes: { succeeded: 'in-review', changes: 'in-progress' },
  },
  // M2 (S13): the engine runs each task on its own, at a station of its own so execute keeps
  // in-progress. KAN has a Parallel status for it (D102).
  {
    id: 'dispatch',
    watch: 'parallel',
    agent: 'fake',
    dispatch: true,
    prompt: 'Your job: carry out task {{task.ref}} of the item.',
    outcomes: { succeeded: 'in-review', blocked_manual: 'blocked' },
  },
]

function engine(name: string, port: number, config: object): string {
  const file = join(dir, `${name}.config.jsonc`)
  writeFileSync(file, JSON.stringify({ dataDir: `./${name}`, server: { port }, ...config }))
  return file
}

// Statuses of its own on top of the default ten, after Done so no drag in the other tests
// has further to go.
const stations = [
  ...DEFAULT_WORKFLOW.statuses,
  { id: 'triage', handledBy: 'person', outcomes: ['ready-to-split'] },
  { id: 'ai-review', name: 'AI Review' },
  { id: 'parallel' },
  // W5 (D104): one more station on Refining's tracker status.
  { id: 'split-done' },
]

// Stations keyed to another one's tracker status.
const sharing: Record<string, string> = { 'split-done': 'refining' }

// Keyed by the KAN status ids the env maps each logical name to. Shared, two stations sit on one
// KAN status and the store tells them apart (D104); direct, every station has one of its own and
// the store keeps nothing, the way a project the statuses were pushed to runs (D135).
function jiraWorkflow(shared: boolean): object {
  const keys: Record<string, string> = JSON.parse(String(process.env['JIRA_TEST_ITEM_STATUSES']))
  const keyOf = (id: string): string | undefined =>
    shared ? keys[sharing[id] ?? id] : sharing[id] === undefined ? keys[id] : undefined
  return {
    statuses: stations
      .filter((s) => keyOf(s.id) !== undefined)
      .map((s) => ({ ...s, key: keyOf(s.id) })),
    roles: DEFAULT_WORKFLOW.roles,
    taskStatuses: JSON.parse(String(process.env['JIRA_TEST_TASK_STATUSES'])),
  }
}

const trackers = [
  {
    name: 'sqlite',
    api: 8788,
    web: 5180,
    config: {},
    flow: {
      workflow: {
        statuses: stations.map((s) => (sharing[s.id] ? { ...s, key: sharing[s.id] } : s)),
        roles: DEFAULT_WORKFLOW.roles,
      },
      rules,
    },
  },
  ...(withJira
    ? jiraProjects.map((name) => ({
        name,
        // One at a time, so the two share ports.
        api: 8789,
        web: 5181,
        config: {},
        // Saved on the Tracker page's API by flow.setup.ts, like an admin would (D105).
        tracker: {
          plugin: '@tasuki/jira-cloud',
          options: {
            baseUrl: process.env['JIRA_BASE_URL'],
            email: process.env['JIRA_EMAIL'],
            apiToken: process.env['JIRA_API_TOKEN'],
            project: process.env['JIRA_TEST_PROJECT'],
            issueTypes: {
              items: [process.env['JIRA_TEST_ITEM_TYPE']],
              task: process.env['JIRA_TEST_TASK_TYPE'],
            },
            dependencyLinkType: process.env['JIRA_TEST_LINK_TYPE'],
          },
        },
        flow: {
          workflow: jiraWorkflow(name === 'jira'),
          rules,
        },
      }))
    : []),
]

// Issues from GitHub and GitLab (D154): an engine and a spec of their own, the board tests
// make cards of their own.
const sourceFlow = {
  workflow: { statuses: DEFAULT_WORKFLOW.statuses, roles: DEFAULT_WORKFLOW.roles },
  rules: rules.filter((r) => r.id === 'split'),
}
const sources = [
  ...(withGitHub
    ? [
        {
          name: 'github',
          api: 8793,
          web: 5184,
          config: {},
          testMatch: 'issues.spec.ts',
          tracker: {
            plugin: '@tasuki/github',
            options: { repo: process.env['GITHUB_TEST_REPO'], token: process.env['GITHUB_TOKEN'] },
          },
          flow: sourceFlow,
        },
      ]
    : []),
  ...(withGitLab
    ? [
        {
          name: 'gitlab',
          api: 8794,
          web: 5185,
          config: {},
          testMatch: 'issues.spec.ts',
          tracker: {
            plugin: '@tasuki/gitlab',
            options: {
              baseUrl: gitlabUrl,
              project: process.env['GITLAB_TEST_PROJECT'],
              token: process.env['GITLAB_TOKEN'],
            },
          },
          flow: sourceFlow,
        },
      ]
    : []),
]

// Official plugins are not CLI dependencies (D146): installed next to the configs, where
// `tasuki plugin add` would put them.
for (const { name } of sources) {
  const at = join(dir, 'node_modules/@tasuki', name)
  if (existsSync(at)) continue
  mkdirSync(join(dir, 'node_modules/@tasuki'), { recursive: true })
  symlinkSync(join(repoRoot, 'packages', name), at)
}

// Signing in on its own engine (S9, D89): the board tests run with nobody signing in. It
// starts from an empty store, so the setup token is in its data folder.
const signIn = {
  name: 'auth',
  api: 8790,
  web: 5182,
  config: { auth: { plugin: '@tasuki/auth-builtin' } },
  testMatch: 'sign-in.spec.ts',
}
process.env['TASUKI_E2E_AUTH_DATA'] = join(dir, signIn.name)

// Signing in through an outside system (S9c), which a small fake service plays.
const SIGN_IN_SERVICE = 8792
const signInHttp = {
  name: 'auth-http',
  api: 8791,
  web: 5183,
  config: {
    auth: {
      plugin: '@tasuki/auth-http',
      options: { url: `http://127.0.0.1:${SIGN_IN_SERVICE}/check` },
    },
  },
  testMatch: 'sign-in-http.spec.ts',
}
process.env['TASUKI_E2E_AUTH_HTTP_DATA'] = join(dir, signInHttp.name)

const SIGN_IN_SPECS = ['sign-in.spec.ts', 'sign-in-http.spec.ts', 'issues.spec.ts']
const engines = [
  ...trackers.map((t) => ({ ...t, testIgnore: SIGN_IN_SPECS })),
  ...sources,
  ...[signIn, signInHttp].filter((e) => picked.length === 0 || picked.includes(e.name)),
]
const services =
  picked.length === 0 || picked.includes(signInHttp.name)
    ? [
        {
          command: `node ${join(import.meta.dirname, 'e2e/fake-sign-in-service.ts')} ${SIGN_IN_SERVICE}`,
          url: `http://127.0.0.1:${SIGN_IN_SERVICE}/`,
        },
      ]
    : []

const config: PlaywrightTestConfig = defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  reporter: process.env['CI'] ? 'github' : 'list',
  projects: [
    // Each tracker's engine starts on the default flow; this saves the one its tests need.
    ...[...trackers, ...sources].map((t) => ({
      name: `${t.name}-flow`,
      testMatch: 'flow.setup.ts',
      use: { baseURL: `http://localhost:${t.web}` },
      metadata: { flow: t.flow, agents, ...('tracker' in t ? { tracker: t.tracker } : {}) },
    })),
    ...[...trackers, signIn, signInHttp].map((t) => ({
      name: t.name,
      use: { baseURL: `http://localhost:${t.web}`, browserName: 'chromium' as const },
      ...('testMatch' in t
        ? { testMatch: t.testMatch }
        : // The settings pages are the same on either flow; jira-direct runs the board.
          t.name === 'jira-direct'
          ? { testMatch: 'board.spec.ts', dependencies: [`${t.name}-flow`] }
          : { testIgnore: SIGN_IN_SPECS, dependencies: [`${t.name}-flow`] }),
    })),
    ...sources.map((t) => ({
      name: t.name,
      use: { baseURL: `http://localhost:${t.web}`, browserName: 'chromium' as const },
      testMatch: t.testMatch,
      dependencies: [`${t.name}-flow`],
    })),
  ],
  webServer: [
    ...services,
    ...engines.flatMap((t) => [
      {
        command: `node ${join(repoRoot, 'packages/cli/dist/index.mjs')} start --config ${engine(t.name, t.api, t.config)}`,
        url: `http://127.0.0.1:${t.api}/api/health`,
        cwd: repoRoot,
        // A stand-in claude first on PATH: the Agents page checks the CLI on every save.
        env: { PATH: `${join(import.meta.dirname, 'e2e/bin')}:${process.env['PATH'] ?? ''}` },
      },
      {
        command: `pnpm exec vp dev --port ${t.web} --strictPort`,
        url: `http://localhost:${t.web}`,
        env: { TASUKI_API_URL: `http://127.0.0.1:${t.api}` },
      },
    ]),
  ],
})

export default config
