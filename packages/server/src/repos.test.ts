import { Forbidden, InvalidInput, type Account } from '@tasuki/core'
import { createSqliteStore, migrate, openDatabase, STORE_MIGRATIONS } from '@tasuki/sqlite'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { reposSection } from './prompts'
import { createLiveRepos, readRepoSettings } from './repos'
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
