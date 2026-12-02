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
  const live = createLiveRepos({ store, secrets, clock, dataDir }, { settings: {} })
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
    await live.save(admin, undefined, { tasuki: { url: repo.url } })
    const path = join(dataDir, 'repos', 'tasuki.git')
    expect(live.view().repos).toEqual([
      {
        name: 'tasuki',
        url: repo.url,
        auth: 'machine',
        path,
        defaultBranch: 'trunk',
        fetchedAt: '2026-12-02T00:00:00.000Z',
      },
    ])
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
    await live.save(admin, undefined, { tasuki: { url: repo.url } })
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
    await live.save(admin, undefined, { gone: { url: `file://${missing}` } })
    expect(live.view().repos[0]?.error).toMatch(/does not appear to be a git repository|not found/)
  })

  it('seals a deploy key, uses it for that repository alone, and never shows it', async () => {
    const repo = remote()
    const { live, store, secrets, dataDir } = setup()
    // The url is ssh in form only: git here reaches the file, the key is just configured.
    await expect(
      live.save(admin, undefined, { tasuki: { url: repo.url, auth: 'key', key: 'not a key' } }),
    ).rejects.toThrow('the deploy key must be a private key')
    await expect(
      live.save(admin, undefined, {
        tasuki: { url: 'https://github.com/a/b.git', auth: 'key', key: KEY },
      }),
    ).rejects.toThrow('a deploy key needs an ssh url')
    await live.save(admin, undefined, { tasuki: { url: repo.url, auth: 'key', key: KEY } })
    const saved = (await store.latestSettings('repos'))?.value as Record<string, { key: string }>
    expect(saved['tasuki']?.key).not.toContain('PRIVATE KEY')
    expect((await readRepoSettings(store, secrets)).settings['tasuki']?.key).toBe(KEY)
    const keyFile = join(dataDir, 'repos', 'tasuki.key')
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    expect(gitIn(join(dataDir, 'repos', 'tasuki.git'), 'config', 'core.sshCommand')).toContain(
      `-i '${keyFile}' -o IdentitiesOnly=yes`,
    )
    expect(JSON.stringify(live.view())).not.toContain('PRIVATE KEY')
    expect(live.view().repos[0]?.auth).toBe('key')

    // Saved again without pasting it, the key stays; back to the machine's, it goes.
    await live.save(admin, 1, { tasuki: { url: repo.url, auth: 'key' } })
    expect(existsSync(keyFile)).toBe(true)
    await live.save(admin, 2, { tasuki: { url: repo.url, auth: 'machine' } })
    expect(existsSync(keyFile)).toBe(false)
    expect(() => gitIn(join(dataDir, 'repos', 'tasuki.git'), 'config', 'core.sshCommand')).toThrow()
  })

  it('is for an admin, and refuses a name or a url it cannot use', async () => {
    const { live } = setup()
    await expect(
      live.save(actor('maintainer'), undefined, { a: { url: 'file:///x' } }),
    ).rejects.toBeInstanceOf(Forbidden)
    await expect(live.save(admin, undefined, { 'Bad Name': { url: 'x' } })).rejects.toBeInstanceOf(
      InvalidInput,
    )
    await expect(live.save(admin, undefined, { a: { url: '' } })).rejects.toThrow(
      'url must be the address git clones it from',
    )
    await expect(
      live.save(admin, undefined, { a: { url: 'git@x:y.git', auth: 'key' } }),
    ).rejects.toThrow('paste the deploy key')
  })

  it('takes the worktrees under a folder off the clone with their branches, and a clone taken off the page once nothing is on it', async () => {
    const repo = remote()
    const { live, dataDir } = setup()
    await live.save(admin, undefined, { web: { url: repo.url } })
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
    await live.save(admin, 1, {})
    expect(existsSync(clone)).toBe(true)
    await live.release([other])
    expect(existsSync(clone)).toBe(false)
  })
})
