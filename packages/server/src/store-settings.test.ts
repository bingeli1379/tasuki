import { Forbidden, InvalidInput, scopedStore, type Account, type StorePort } from '@tasuki/core'
import { createSqliteStore, migrate, openDatabase, STORE_MIGRATIONS } from '@tasuki/sqlite'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vite-plus/test'
import { configFileIn, loadConfig } from './config'
import { loadSecrets } from './secrets'
import { createSetupToken } from './sign-ins'
import { defaultFlow } from './flow'
import { createStoreSettings } from './store-settings'

const actor = (access: Account['access']): Account => ({
  userId: 'u1',
  username: 'eli',
  displayName: 'Eli',
  access,
  disabled: false,
  createdAt: '2026-12-03T00:00:00.000Z',
})
const admin = actor('admin')

// A store plugin with a secret, resolved from the config folder like any other. It opens only
// with the right token and remembers what it was opened with; it has no accounts.
const MEM_STORE = `export default {
  name: 'mem-store',
  apiVersion: 1,
  store: (ctx, options) => {
    if (options.auth?.token !== 'right') throw new Error('wrong token')
    globalThis.openedWith = options
    return {
      listAccounts: async () => [],
      liveRuns: async () => [],
      latestSettings: async () => globalThis.memFlow,
      saveSettings: async (doc, expected, value, savedBy) =>
        (globalThis.memFlow = { version: 1, value, savedBy, savedAt: '' }),
    }
  },
  forms: {
    store: {
      fields: [
        { key: 'site', label: 'Site', type: 'text', required: true },
        { key: 'auth.token', label: 'Token', type: 'secret', required: true },
      ],
    },
  },
}
`
const openedWith = () => (globalThis as { openedWith?: unknown }).openedWith

const memFlow = () => (globalThis as { memFlow?: { value: unknown; savedBy: string } }).memFlow

const setup = (opts: { running?: boolean; signsIn?: boolean } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'tasuki-store-'))
  writeFileSync(configFileIn(dir), `{ "dataDir": "." }\n`)
  writeFileSync(join(dir, 'mem-store.mjs'), MEM_STORE)
  const db = openDatabase(':memory:')
  migrate(db, STORE_MIGRATIONS)
  const sqlite = createSqliteStore(db, { now: () => new Date() })
  const store: StorePort = opts.running
    ? { ...sqlite, liveRuns: async () => [{} as Awaited<ReturnType<StorePort['liveRuns']>>[0]] }
    : sqlite
  let restarted = 0
  const config = loadConfig(configFileIn(dir))
  const settings = (current = { ...config.store, source: config.storeSource }) =>
    createStoreSettings({
      store,
      current,
      secrets: loadSecrets(dir),
      clock: { now: () => new Date() },
      configDir: dir,
      dataDir: dir,
      signsIn: opts.signsIn ?? false,
      restart: () => {
        restarted++
      },
    })
  delete (globalThis as { memFlow?: unknown }).memFlow
  return { dir, store, settings, restarted: () => restarted }
}

describe('the Store page (D131)', () => {
  it('shows the store in use and where it comes from, for an admin only', async () => {
    const { settings } = setup()
    expect(await settings().view(admin)).toMatchObject({
      plugin: '@tasuki/sqlite',
      source: 'default',
      fields: [],
    })
    await expect(settings().view(actor('maintainer'))).rejects.toBeInstanceOf(Forbidden)
  })

  it('switches to a store it can open: the pointer wins over the config, its secret sealed, and the engine restarts', async () => {
    const { dir, settings, restarted } = setup()
    await expect(
      settings().save(admin, './mem-store.mjs', { site: 'a', auth: { token: 'wrong' } }),
    ).rejects.toBeInstanceOf(InvalidInput)
    expect(restarted()).toBe(0)
    expect(
      await settings().save(admin, './mem-store.mjs', { site: 'a', auth: { token: 'right' } }),
    ).toEqual({})
    expect(restarted()).toBe(1)
    const config = loadConfig(configFileIn(dir))
    expect(config.store).toEqual({
      plugin: './mem-store.mjs',
      options: { site: 'a', auth: { token: 'right' } },
    })
    expect(config.storeSource).toBe('board')
    // The page never gets the secret back, and a blank one keeps it on the same plugin.
    const page = settings({ ...config.store, source: config.storeSource })
    expect(await page.view(admin)).toMatchObject({
      options: { site: 'a', auth: {} },
      secretsSet: ['auth.token'],
    })
    await page.save(admin, './mem-store.mjs', { site: 'b', auth: { token: '' } })
    expect(openedWith()).toEqual({ site: 'b', auth: { token: 'right' } })
  })

  it('gives an empty store the default rules on the agent the rules here run on, and leaves a store that has a flow (D132)', async () => {
    const { store, settings } = setup()
    await scopedStore(store, 'main').saveSettings(
      'flow',
      undefined,
      defaultFlow('codex'),
      'tasuki init',
    )
    await settings().save(admin, './mem-store.mjs', { site: 'a', auth: { token: 'right' } })
    expect(memFlow()).toEqual({
      version: 1,
      value: defaultFlow('codex'),
      savedBy: 'Eli',
      savedAt: '',
    })
    const theirs = { value: { rules: [] }, savedBy: 'someone' }
    ;(globalThis as { memFlow?: unknown }).memFlow = theirs
    await settings().save(admin, './mem-store.mjs', { site: 'a', auth: { token: 'right' } })
    expect(memFlow()).toBe(theirs)
  })

  it('refuses while agents run: their Runs live in the store being left', async () => {
    const { settings } = setup({ running: true })
    await expect(
      settings().save(admin, './mem-store.mjs', { site: 'a', auth: { token: 'right' } }),
    ).rejects.toThrow('agents are running')
  })

  it('hands out the setup link of a store with no admin, the same token the next start uses', async () => {
    const { dir, settings } = setup({ signsIn: true })
    const { setup: link } = await settings().save(admin, './mem-store.mjs', {
      site: 'a',
      auth: { token: 'right' },
    })
    const token = createSetupToken(dir, true).token
    expect(link).toBe(`/?setup=${encodeURIComponent(token ?? '')}`)
  })
})
