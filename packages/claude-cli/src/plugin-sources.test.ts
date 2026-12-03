import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { callableSkills, createPluginSet, gitSource, marketplaceOf } from './plugin-sources'

// A repository to fetch from: a plugin under plugins/foo and a single skill under skills/bar.
function remote() {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-remote-'))
  const run = (...args: string[]) =>
    execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 'e2e@tasuki')
  run('config', 'user.name', 'tasuki')
  mkdirSync(join(dir, 'plugins', 'foo', '.claude-plugin'), { recursive: true })
  writeFileSync(join(dir, 'plugins', 'foo', '.claude-plugin', 'plugin.json'), '{"name":"foo"}')
  mkdirSync(join(dir, 'skills', 'bar'), { recursive: true })
  writeFileSync(join(dir, 'skills', 'bar', 'SKILL.md'), '---\nname: bar\n---\nv1\n')
  run('add', '.')
  run('commit', '-q', '-m', 'v1')
  const commit = (message: string): string => {
    writeFileSync(join(dir, 'skills', 'bar', 'SKILL.md'), `---\nname: bar\n---\n${message}\n`)
    run('commit', '-q', '-am', message)
    return run('rev-parse', 'HEAD')
  }
  return { url: `file://${dir}`, head: () => run('rev-parse', 'HEAD'), commit }
}

const context = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-data-'))
  let now = new Date('2026-12-01T00:00:00Z')
  return {
    ctx: { configDir: dir, dataDir: dir, clock: { now: () => now } },
    later: (ms: number) => (now = new Date(now.getTime() + ms)),
  }
}

describe('where an agent plugin comes from (D118)', () => {
  it('reads GitHub and GitLab pages, any git URL with #ref:folder, and the rest as a folder', () => {
    expect(gitSource('https://github.com/acme/skills')).toEqual({
      url: 'https://github.com/acme/skills.git',
      path: '',
    })
    expect(gitSource('https://github.com/acme/market/tree/main/plugins/sdd')).toEqual({
      url: 'https://github.com/acme/market.git',
      ref: 'main',
      path: 'plugins/sdd',
    })
    expect(gitSource('https://gitlab.acme.io/team/tools/-/tree/v2/skills/bar')).toEqual({
      url: 'https://gitlab.acme.io/team/tools.git',
      ref: 'v2',
      path: 'skills/bar',
    })
    expect(gitSource('git@github.com:acme/market.git#main:plugins/sdd')).toEqual({
      url: 'git@github.com:acme/market.git',
      ref: 'main',
      path: 'plugins/sdd',
    })
    expect(gitSource('~/plugins/sdd')).toBeUndefined()
    expect(gitSource('./sdd')).toBeUndefined()
  })

  it('fetches a folder of a branch, wraps a single skill in the plugin skills, and keeps the old version for Runs on it', async () => {
    const repo = remote()
    const { ctx } = context()
    const set = createPluginSet(
      [`${repo.url}#main:plugins/foo`, `${repo.url}#main:skills/bar`],
      ctx,
    )
    const [foo, bar] = await set.update()
    expect(foo).toMatchObject({ commit: repo.head(), checkedAt: '2026-12-01T00:00:00.000Z' })
    expect(bar?.commit).toBe(repo.head())
    const [plugin, wrapper] = set.dirs()
    expect(existsSync(join(plugin ?? '', '.claude-plugin', 'plugin.json'))).toBe(true)
    expect(set.skills()).toEqual(['skills:bar'])
    expect(readlinkSync(join(wrapper ?? '', 'skills', 'bar'))).toMatch(/[0-9a-f]{40}$/)

    const next = repo.commit('v2')
    await set.update()
    expect(set.fetched()[1]?.commit).toBe(next)
    expect(set.dirs()[1]).not.toBe(wrapper)
    // A Run that started on the old one still finds it.
    expect(existsSync(join(wrapper ?? '', 'skills', 'bar', 'SKILL.md'))).toBe(true)
  })

  it('fetches folders of one repository and ref once, and a pinned one on its own', async () => {
    const repo = remote()
    const { ctx } = context()
    const asked: string[] = []
    const set = createPluginSet(
      [`${repo.url}#main:plugins/foo`, `${repo.url}#main:skills/bar`, `${repo.url}#v1:plugins/foo`],
      {
        ...ctx,
        gitAccess: (url) => {
          asked.push(url)
          return undefined
        },
      },
    )
    execFileSync('git', ['-C', repo.url.slice('file://'.length), 'tag', 'v1'])
    const fetched = await set.update()
    expect(fetched.map((f) => f.commit)).toEqual([repo.head(), repo.head(), repo.head()])
    expect(asked).toHaveLength(2)
  })

  it('fetches a url the Repositories page has a key for with that entry and its key (D120)', async () => {
    const repo = remote()
    const { ctx } = context()
    // An ssh that runs git on this machine: the fetch only works through the command handed over.
    const bin = mkdtempSync(join(tmpdir(), 'tasuki-ssh-'))
    const ssh = join(bin, 'fake-ssh')
    writeFileSync(ssh, '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n')
    chmodSync(ssh, 0o755)
    const line = 'https://github.com/acme/private#main:skills/bar'
    const set = createPluginSet([line], {
      ...ctx,
      gitAccess: (url) =>
        url === 'https://github.com/acme/private'
          ? { url: `ssh://fake${repo.url.slice('file://'.length)}`, sshCommand: ssh }
          : undefined,
    })
    const [state] = await set.update()
    expect(state?.error).toBeUndefined()
    expect(state?.commit).toBe(repo.head())
  })

  it('stays on a commit it was pinned to, without asking the remote again', async () => {
    const repo = remote()
    const first = repo.head()
    repo.commit('v2')
    const { ctx } = context()
    const set = createPluginSet([`${repo.url}#${first}:skills/bar`], ctx)
    expect((await set.update())[0]?.commit).toBe(first)
    execFileSync('rm', ['-rf', repo.url.slice('file://'.length)])
    const [state] = await set.update()
    expect(state).toMatchObject({ commit: first })
    expect(state?.error).toBeUndefined()
  })

  it('runs on what it fetched before when the remote cannot be reached, also after a restart', async () => {
    const repo = remote()
    const { ctx } = context()
    const line = `${repo.url}#main:skills/bar`
    await createPluginSet([line], ctx).update()
    execFileSync('rm', ['-rf', repo.url.slice('file://'.length)])
    const restarted = createPluginSet([line], ctx)
    expect(restarted.fetched()[0]?.commit).toBeDefined()
    const [state] = await restarted.update()
    expect(state?.error).toBeDefined()
    expect(state?.commit).toBeDefined()
    expect(restarted.skills()).toEqual(['skills:bar'])
  })

  it('looks at a branch again when a Run starts an hour after the last look', async () => {
    const repo = remote()
    const { ctx, later } = context()
    const set = createPluginSet([`${repo.url}#main:skills/bar`], ctx)
    await set.update()
    const next = repo.commit('v2')
    set.refreshIfStale()
    later(61 * 60 * 1000)
    set.refreshIfStale()
    await expect.poll(() => set.fetched()[0]?.commit).toBe(next)
  })

  it('says which folder the repository does not have', async () => {
    const repo = remote()
    const { ctx } = context()
    const [state] = await createPluginSet([`${repo.url}#main:plugins/nope`], ctx).update()
    expect(state?.error).toBe('the repository has no folder plugins/nope')
  })

  it('refuses two single skills of one name', () => {
    const { ctx } = context()
    for (const at of ['a/bar', 'b/bar']) {
      mkdirSync(join(ctx.configDir, at), { recursive: true })
      writeFileSync(join(ctx.configDir, at, 'SKILL.md'), 'x')
    }
    expect(() => createPluginSet(['a/bar', 'b/bar'], ctx)).toThrow('two skills are named bar')
  })

  it('opens a marketplace into the plugins it lists, each a line of its own', async () => {
    const { ctx } = context()
    const market = join(ctx.configDir, 'market')
    mkdirSync(join(market, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(market, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        metadata: { pluginRoot: './plugins' },
        plugins: [
          { name: 'foo', source: './plugins/foo', description: 'Foo.' },
          { name: 'bare', source: 'bare' },
          { name: 'gh', source: { source: 'github', repo: 'acme/gh', ref: 'v1' } },
          {
            name: 'sub',
            source: { source: 'git-subdir', url: 'https://git.acme.io/x.git', path: 'p/sub' },
          },
          { name: 'pkg', source: { source: 'npm', package: 'pkg' } },
        ],
      }),
    )
    expect(await marketplaceOf('market', ctx)).toEqual([
      { label: 'foo', description: 'Foo.', value: 'market/plugins/foo' },
      { label: 'bare', value: 'market/plugins/bare' },
      { label: 'gh', value: 'https://github.com/acme/gh/tree/v1' },
      { label: 'sub', value: 'https://git.acme.io/x.git#:p/sub' },
      { label: 'pkg', value: '', unavailable: 'comes from npm, which tasuki cannot fetch' },
    ])
    expect(() => createPluginSet(['market'], ctx)).toThrow('market is a marketplace, not a plugin')
    // A plugin, even one with a marketplace beside it, is not opened.
    writeFileSync(join(market, '.claude-plugin', 'plugin.json'), '{"name":"m"}')
    expect(await marketplaceOf('market', ctx)).toBeUndefined()
  })

  it('reads a marketplace in a git repository, its plugins on the branch it names', async () => {
    const repo = remote()
    const dir = repo.url.slice('file://'.length)
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(dir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ plugins: [{ name: 'foo', source: './plugins/foo' }] }),
    )
    execFileSync('git', ['-C', dir, 'add', '.'])
    execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'market'])
    const { ctx } = context()
    expect(await marketplaceOf(repo.url, ctx)).toEqual([
      { label: 'foo', value: `${repo.url}#main:plugins/foo` },
    ])
    expect(await marketplaceOf(`${repo.url}#main:plugins/foo`, ctx)).toBeUndefined()
    const [state] = await createPluginSet([`${repo.url}#main:`], ctx).update()
    expect(state?.error).toBe(
      'it is a marketplace, not a plugin: pick its plugins under it on the Agents page',
    )
  })
})

describe('the skills a prompt can name (D126)', () => {
  const plugin = (name: string, skills: Record<string, string>): string => {
    const dir = mkdtempSync(join(tmpdir(), 'tasuki-plugin-'))
    mkdirSync(join(dir, '.claude-plugin'))
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name }))
    for (const [folder, head] of Object.entries(skills)) {
      mkdirSync(join(dir, 'skills', folder), { recursive: true })
      writeFileSync(join(dir, 'skills', folder, 'SKILL.md'), `---\n${head}\n---\nBody.\n`)
    }
    return dir
  }

  it('lists what the agent may call on its own, as plugin:skill, folded descriptions joined', () => {
    const sdd = plugin('sdd', {
      apply: 'name: apply\ndescription: Use when implementing a change.\nuser-invocable: true',
      propose: 'name: propose\ndescription: >-\n  Use when a change\n  wants a spec.',
      ship: 'name: ship\ndescription: Commit and push.\ndisable-model-invocation: true',
      blank: 'name: blank',
    })
    const single = plugin('skills', { notes: "name: notes\ndescription: 'Write notes.'" })
    expect(callableSkills([sdd, single, join(tmpdir(), 'tasuki-not-there')])).toEqual([
      { name: 'sdd:apply', description: 'Use when implementing a change.' },
      { name: 'sdd:propose', description: 'Use when a change wants a spec.' },
      { name: 'skills:notes', description: 'Write notes.' },
    ])
  })
})
