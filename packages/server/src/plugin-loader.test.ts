import { createStatusMap, DEFAULT_WORKFLOW, type PluginContext } from '@tasuki/core'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { loadRunner, loadTracker, pluginInstalled } from './plugin-loader'

const ctx = (dataDir: string): PluginContext => ({
  clock: { now: () => new Date('2026-11-16T12:00:00Z') },
  configDir: '',
  dataDir,
  statuses: createStatusMap({
    item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
  }),
})

// A config folder with one fake plugin package per entry, each a default export source.
function configDirWith(plugins: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-loader-'))
  writeFileSync(join(dir, 'package.json'), '{}')
  for (const [name, source] of Object.entries(plugins)) {
    const pkg = join(dir, 'node_modules', name)
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name, main: 'index.mjs' }))
    writeFileSync(join(pkg, 'index.mjs'), `export default ${source}`)
  }
  return dir
}

describe('loadTracker', () => {
  it('loads the sqlite plugin from the config folder and creates items', async () => {
    const repoRoot = resolve(import.meta.dirname, '../../..')
    const tracker = await loadTracker(
      '@tasuki/sqlite',
      {},
      repoRoot,
      ctx(mkdtempSync(join(tmpdir(), 'tasuki-data-'))),
    )
    const item = await tracker.createItem({ title: 'a', body: '', status: 'refining' })
    expect(item.ref).toBe('TSK-1')
  })

  const dir = configDirWith({
    'not-a-plugin': '{}',
    'old-api': "{ name: 'old', apiVersion: 0, tracker: () => ({}) }",
    'no-tracker': "{ name: 'none', apiVersion: 1 }",
    'bad-options':
      "{ name: 'bad', apiVersion: 1, tracker: () => { throw new Error('options.x is required') } }",
  })

  it.each([
    ['missing', 'plugin "missing": resolve:'],
    ['not-a-plugin', 'plugin "not-a-plugin": check export: default export is not a definePlugin'],
    ['old-api', 'plugin "old-api": check export: apiVersion 0, engine expects 1'],
    ['no-tracker', 'plugin "no-tracker": check export: does not provide a tracker'],
    ['bad-options', 'plugin "bad-options": create tracker: options.x is required'],
  ])('refuses %s with the step that failed', async (name, message) => {
    await expect(loadTracker(name, {}, dir, ctx(dir))).rejects.toThrow(message)
  })
})

describe('resolving', () => {
  it('falls back to where the engine is installed when the config folder lacks the plugin', async () => {
    const dir = configDirWith({})
    const tracker = await loadTracker('@tasuki/sqlite', {}, dir, ctx(dir))
    expect(typeof tracker.createItem).toBe('function')
  })

  it('loads a plugin folder by its absolute path, or from ~, unpublished', async () => {
    const home = configDirWith({
      mine: "{ name: 'mine', apiVersion: 1, runner: () => ({ mine: true }) }",
    })
    const folder = join(home, 'node_modules', 'mine')
    const elsewhere = configDirWith({})
    expect(await loadRunner(folder, {}, elsewhere, ctx(elsewhere))).toEqual({ mine: true })
    const was = process.env['HOME']
    process.env['HOME'] = home
    try {
      expect(await loadRunner('~/node_modules/mine', {}, elsewhere, ctx(elsewhere))).toEqual({
        mine: true,
      })
    } finally {
      process.env['HOME'] = was
    }
  })

  it('takes the config folder copy over the one the engine came with', async () => {
    const dir = configDirWith({
      '@tasuki/fake-runner': "{ name: 'local', apiVersion: 1, runner: () => ({ mine: true }) }",
    })
    expect(await loadRunner('@tasuki/fake-runner', {}, dir, ctx(dir))).toEqual({ mine: true })
  })
})

describe('loadRunner', () => {
  it('loads the fake runner from the config folder', async () => {
    const repoRoot = resolve(import.meta.dirname, '../../..')
    const runner = await loadRunner('@tasuki/fake-runner', { seconds: 0 }, repoRoot, ctx(repoRoot))
    expect(typeof runner.start).toBe('function')
  })

  it('refuses a plugin without a runner', async () => {
    const dir = configDirWith({
      'only-tracker': "{ name: 'x', apiVersion: 1, tracker: () => ({}) }",
    })
    await expect(loadRunner('only-tracker', {}, dir, ctx(dir))).rejects.toThrow(
      'plugin "only-tracker": check export: does not provide a runner',
    )
  })
})

describe('pluginInstalled (D146)', () => {
  it('finds a plugin next to the config, or where the engine is, and nothing else', () => {
    const dir = configDirWith({ 'tasuki-plugin-here': '{}' })
    expect(pluginInstalled('tasuki-plugin-here', dir)).toBe(true)
    expect(pluginInstalled('@tasuki/sqlite', dir)).toBe(true)
    expect(pluginInstalled('tasuki-plugin-nowhere', dir)).toBe(false)
  })
})
