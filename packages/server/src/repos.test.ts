import { Forbidden, InvalidInput, type Account } from '@tasuki/core'
import { createSqliteStore, migrate, openDatabase, STORE_MIGRATIONS } from '@tasuki/sqlite'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createAgentMcpServer } from './agent-mcp'
import { reposSection } from './prompts'
import { createLiveRepos, gitAccessOf, readRepoSettings } from './repos'
import { loadSecrets } from './secrets'

const actor = (access: Account['access']): Account => ({
  userId: 'u1',
  username: 'eli',
  displayName: 'Eli',
  access,
  disabled: false,
  createdAt: '2026-12-02T00:00:00.000Z',
})
const admin = actor('admin')

// A repository on this machine standing in for GitHub, on branch trunk.
function remote() {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-remote-'))
  const run = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  run('init', '-q', '-b', 'trunk')
  writeFileSync(join(dir, 'README.md'), 'v1\n')
  run('add', '.')
  run('-c', 'user.email=t@tasuki', '-c', 'user.name=t', 'commit', '-q', '-m', 'v1')
  return { dir, url: `file://${dir}`, head: () => run('rev-parse', 'HEAD') }
}

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'

const setup = () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tasuki-repos-'))
  const db = openDatabase(':memory:')
  migrate(db, STORE_MIGRATIONS)
  let now = new Date('2026-12-02T00:00:00Z')
  const clock = { now: () => now }
  const store = createSqliteStore(db, clock)
  const secrets = loadSecrets(dataDir)
  const live = createLiveRepos(
    { store, secrets, clock, dataDir },
    { settings: { keys: {}, repos: {} } },
  )
  return {
    dataDir,
    store,
    secrets,
    live,
    later: (ms: number) => (now = new Date(now.getTime() + ms)),
  }
}

const gitIn = (path: string, ...args: string[]) =>
  execFileSync('git', ['-C', path, ...args], { encoding: 'utf8' }).trim()

describe('the repositories agents work in (D120)', () => {
  it('keeps a bare clone of each, its branches as origin/*, and lists it for the prompt', async () => {
    const repo = remote()
    const { live, dataDir } = setup()
    await live.save(admin, undefined, { repos: { tasuki: { url: repo.url } } })
    const path = join(dataDir, 'repos', 'tasuki.git')
    expect(live.view()).toEqual({
      version: 1,
      keys: [],
      repos: [
        {
          name: 'tasuki',
          url: repo.url,
          path,
          defaultBranch: 'trunk',
          fetchedAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    })
    expect(gitIn(path, 'rev-parse', 'origin/trunk')).toBe(repo.head())
    // A worktree made the way the prompt says starts from what the remote has.
    const work = join(mkdtempSync(join(tmpdir(), 'tasuki-ws-')), 'tasuki')
    gitIn(path, 'worktree', 'add', '-q', work, '-b', 'feature/T-1', 'origin/trunk')
    expect(gitIn(work, 'rev-parse', 'HEAD')).toBe(repo.head())
    const prompt = reposSection(live.list())
    expect(prompt).toContain(`- tasuki (${repo.url}): ${path}`)
    expect(prompt).toContain('origin/trunk')
    expect(reposSection([])).toBe('')
  })

  it('fetches again only what is older than asked, and every one when asked for 0', async () => {
    const repo = remote()
    const { live, later } = setup()
    await live.save(admin, undefined, { repos: { tasuki: { url: repo.url } } })
    later(30_000)
    await live.sync(60_000)
    expect(live.view().repos[0]?.fetchedAt).toBe('2026-12-02T00:00:00.000Z')
    await live.sync(0)
    expect(live.view().repos[0]?.fetchedAt).toBe('2026-12-02T00:00:30.000Z')
  })

  it('shows a repository it cannot reach on the page, and saves it all the same', async () => {
    const { live } = setup()
    const missing = join(tmpdir(), 'tasuki-no-such-repo')
    rmSync(missing, { recursive: true, force: true })
    await live.save(admin, undefined, { repos: { gone: { url: `file://${missing}` } } })
    expect(live.view().repos[0]?.error).toMatch(/does not appear to be a git repository|not found/)
  })

  it('seals SSH keys kept apart from the repositories, each repository using the one it names', async () => {
    const repo = remote()
    const { live, store, secrets, dataDir } = setup()
    const clone = (name: string) => join(dataDir, 'repos', `${name}.git`)
    await expect(
      live.save(admin, undefined, { keys: { me: { key: 'ssh-ed25519 AAAA me' } } }),
    ).rejects.toThrow('paste the private key, not the .pub one')
    await expect(live.save(admin, undefined, { keys: { me: { key: 'sdv' } } })).rejects.toThrow(
      'paste the whole private key, from -----BEGIN',
    )
    await expect(
      live.save(admin, undefined, {
        keys: { me: { key: KEY } },
        repos: { a: { url: 'https://github.com/a/b.git', key: 'me' } },
      }),
    ).rejects.toThrow('an SSH key needs an ssh url')
    await expect(
      live.save(admin, undefined, { repos: { a: { url: repo.url, key: 'nobody' } } }),
    ).rejects.toThrow('there is no key nobody')
    // The urls are ssh in form only: git here reaches the files, the key is just configured.
    await live.save(admin, undefined, {
      keys: { me: { key: KEY } },
      repos: { web: { url: repo.url, key: 'me' }, api: { url: repo.url, key: 'me' } },
    })
    const saved = (await store.latestSettings('repos'))?.value as { keys: Record<string, string> }
    expect(saved.keys['me']).not.toContain('PRIVATE KEY')
    expect((await readRepoSettings(store, secrets)).settings.keys['me']).toBe(KEY)
    const keyFile = join(dataDir, 'repos', 'keys', 'me')
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    // One key for both.
    for (const name of ['web', 'api'])
      expect(gitIn(clone(name), 'config', 'core.sshCommand')).toContain(
        `-i '${keyFile}' -o IdentitiesOnly=yes`,
      )
    expect(JSON.stringify(live.view())).not.toContain('PRIVATE KEY')
    expect(live.view().keys).toEqual(['me'])
    expect(live.view().repos.map((r) => r.key)).toEqual(['me', 'me'])
    expect(readFileSync(keyFile, 'utf8')).toBe(`${KEY}\n`)

    // Saved again without pasting it, the key stays; a repository back on the machine's
    // sign-in drops it, and a key taken off goes from disk.
    await live.save(admin, 1, {
      keys: { me: {} },
      repos: { web: { url: repo.url, key: 'me' }, api: { url: repo.url } },
    })
    expect(existsSync(keyFile)).toBe(true)
    expect(() => gitIn(clone('api'), 'config', 'core.sshCommand')).toThrow()
    await live.save(admin, 2, { repos: { web: { url: repo.url } } })
    expect(existsSync(keyFile)).toBe(false)
  })

  it('lays a key out again when pasting it into the password box lost its line breaks', async () => {
    const { live, store, secrets } = setup()
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW'
    const key = `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.slice(0, 64)}\n${body.slice(64)}\n-----END OPENSSH PRIVATE KEY-----`
    await live.save(admin, undefined, {
      keys: {
        dropped: { key: key.replaceAll('\n', '') },
        spaced: { key: key.replaceAll('\n', ' ') },
      },
    })
    const { keys } = (await readRepoSettings(store, secrets)).settings
    expect(keys['dropped']).toBe(key)
    expect(keys['spaced']).toBe(key)
  })

  it('clones a repository under an account the first time an agent opens it, and lets it go with the account', async () => {
    const repo = remote()
    const { live, dataDir } = setup()
    // The folder the stand-in remote is in plays the account.
    await live.save(admin, undefined, { repos: { acme: { url: `file://${dirname(repo.dir)}/*` } } })
    const name = `acme/${basename(repo.dir)}`
    const path = join(dataDir, 'repos', `${name}.git`)
    // Nothing cloned on save: an account may hold a hundred repositories.
    expect(existsSync(path)).toBe(false)
    expect(live.view().repos[0]?.error).toBeUndefined()
    expect(live.list()).toEqual([{ name: 'acme', url: `file://${dirname(repo.dir)}/*` }])
    expect(reposSection(live.list())).toContain('open_repository("acme/<repository>")')

    expect(await live.open(name, 60_000)).toEqual({
      name,
      url: repo.url,
      path,
      defaultBranch: 'trunk',
    })
    expect(gitIn(path, 'rev-parse', 'origin/trunk')).toBe(repo.head())
    await expect(live.open('acme/not-there', 60_000)).rejects.toThrow('git could not clone')
    for (const wrong of ['acme', 'other/x', `acme/${basename(repo.dir)}/x`, 'acme/..'])
      await expect(live.open(wrong, 60_000)).rejects.toThrow()

    // What an agent calls for it.
    const server = createAgentMcpServer({
      tracker: {} as never,
      store: {} as never,
      run: {} as never,
      rule: {
        id: 'execute',
        watch: 'in-progress',
        agent: 'claude',
        dispatch: false,
        needsFeedback: false,
        maxAttempts: 1,
        outcomes: { succeeded: 'done' },
        prompt: '',
        session: 'fresh',
      },
      ask: async () => ({ behavior: 'deny', message: 'no' }),
      repos: live,
    })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(near)
    const client = new Client({ name: 'agent', version: '0' })
    await client.connect(far)
    const opened = await client.callTool({ name: 'open_repository', arguments: { name } })
    expect(JSON.parse((opened.content as { text: string }[])[0]?.text ?? '')).toMatchObject({
      path,
    })
    const refused = await client.callTool({ name: 'open_repository', arguments: { name: 'nope' } })
    expect(refused.isError).toBe(true)

    await live.save(admin, 1, { repos: {} })
    expect(existsSync(join(dataDir, 'repos', 'acme'))).toBe(false)
  })

  it('hands a url under an entry with a key the url and key of that entry, whichever form it is written in', () => {
    const settings = {
      keys: { me: KEY },
      repos: {
        acme: { url: 'git@github.com:acme/*', key: 'me' },
        web: { url: 'git@gitlab.com:team/web.git', key: 'me' },
        open: { url: 'git@github.com:open/*' },
      },
    }
    const at = (url: string) => gitAccessOf(settings, '/data', url)
    expect(at('https://github.com/Acme/plugins')).toEqual({
      url: 'git@github.com:acme/plugins',
      sshCommand:
        "ssh -i '/data/repos/keys/me' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new",
    })
    expect(at('ssh://git@gitlab.com/team/web')?.url).toBe('git@gitlab.com:team/web.git')
    // Another account, a repository's folder, and one on the machine's own sign-in.
    expect(at('https://github.com/other/plugins')).toBeUndefined()
    expect(at('https://github.com/acme/plugins/sub')).toBeUndefined()
    expect(at('https://github.com/open/plugins')).toBeUndefined()
  })

  it('is for an admin, and refuses a name or a url it cannot use', async () => {
    const { live } = setup()
    await expect(
      live.save(actor('maintainer'), undefined, { repos: { a: { url: 'file:///x' } } }),
    ).rejects.toBeInstanceOf(Forbidden)
    await expect(
      live.save(admin, undefined, { repos: { 'Bad Name': { url: 'x' } } }),
    ).rejects.toBeInstanceOf(InvalidInput)
    await expect(live.save(admin, undefined, { repos: { a: { url: '' } } })).rejects.toThrow(
      'url must be the address git clones it from',
    )
    await expect(
      live.save(admin, undefined, { repos: { a: { url: 'git@github.com:a*/b' } } }),
    ).rejects.toThrow('* only stands for a whole account')
    await expect(live.save(admin, undefined, { keys: { a: {} } })).rejects.toThrow(
      'key a: paste the private key',
    )
  })

  it('takes the worktrees under a folder off the clone with their branches, and a clone taken off the page once nothing is on it', async () => {
    const repo = remote()
    const { live, dataDir } = setup()
    await live.save(admin, undefined, { repos: { web: { url: repo.url } } })
    const clone = join(dataDir, 'repos', 'web.git')
    const item = mkdtempSync(join(tmpdir(), 'tasuki-ws-'))
    const other = mkdtempSync(join(tmpdir(), 'tasuki-ws-'))
    gitIn(clone, 'worktree', 'add', '-q', join(item, 'web'), '-b', 'feature/T-1', 'origin/trunk')
    gitIn(clone, 'worktree', 'add', '-q', join(item, 'web.task'), '-b', 'task/T-2', 'origin/trunk')
    gitIn(clone, 'worktree', 'add', '-q', join(other, 'web'), '-b', 'feature/T-3', 'origin/trunk')
    await live.release([item])
    expect(existsSync(join(item, 'web'))).toBe(false)
    expect(gitIn(clone, 'branch', '--format=%(refname:short)')).toBe('feature/T-3')

    // Taken off the page, the clone stays while T-3 is on it, and goes once it is not.
    await live.save(admin, 1, { repos: {} })
    expect(existsSync(clone)).toBe(true)
    await live.release([other])
    expect(existsSync(clone)).toBe(false)
  })
})
