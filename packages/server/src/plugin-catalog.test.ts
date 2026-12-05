import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import { offeredPlugins } from './plugin-catalog'

// The workspace has every plugin installed at its root, so which ones count as installed is
// set here; pluginInstalled itself is tested with the loader.
const installed = new Set<string>()
vi.mock('./plugin-loader', () => ({
  pluginInstalled: (name: string) => installed.has(name),
}))

const folder = (): string => mkdtempSync(join(tmpdir(), 'tasuki-catalog-'))

describe('the official plugins a settings page offers (D146)', () => {
  afterEach(() => {
    delete process.env['TASUKI_DATA_DIR']
    installed.clear()
  })

  it('lists each one for the roles it has, with what it says there', () => {
    const dir = folder()
    expect(offeredPlugins('store', dir).map((p) => [p.package, p.description])).toEqual([
      ['@tasuki/sqlite', 'Files in the data folder'],
      ['@tasuki/postgres', 'A database several machines reach'],
      ['@tasuki/mysql', 'A MySQL database several machines reach'],
      ['@tasuki/mssql', 'A SQL Server database several machines reach'],
      ['@tasuki/mongodb', 'A MongoDB replica set several machines reach'],
    ])
    expect(offeredPlugins('tracker', dir).map((p) => p.package)).toEqual([
      '@tasuki/sqlite',
      '@tasuki/postgres',
      '@tasuki/mysql',
      '@tasuki/mssql',
      '@tasuki/mongodb',
      '@tasuki/jira-cloud',
      '@tasuki/github',
      '@tasuki/gitlab',
    ])
  })

  it('gives the command that installs one into this instance when it is missing', () => {
    const dir = folder()
    installed.add('@tasuki/sqlite')
    const store = () => offeredPlugins('store', dir).map((p) => [p.label, p.installed, p.install])
    expect(store()).toEqual([
      ['SQLite', true, undefined],
      [
        'Postgres',
        false,
        `tasuki plugin add @tasuki/postgres --config ${join(dir, 'tasuki.config.jsonc')}`,
      ],
      [
        'MySQL',
        false,
        `tasuki plugin add @tasuki/mysql --config ${join(dir, 'tasuki.config.jsonc')}`,
      ],
      [
        'SQL Server',
        false,
        `tasuki plugin add @tasuki/mssql --config ${join(dir, 'tasuki.config.jsonc')}`,
      ],
      [
        'MongoDB',
        false,
        `tasuki plugin add @tasuki/mongodb --config ${join(dir, 'tasuki.config.jsonc')}`,
      ],
    ])
    // The instance's own home: the command finds it without --config (D112).
    process.env['TASUKI_DATA_DIR'] = dir
    expect(store()[1]?.[2]).toBe('tasuki plugin add @tasuki/postgres')
  })
})
