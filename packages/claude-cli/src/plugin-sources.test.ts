import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { createPluginSet, gitSource } from './plugin-sources'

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
})
