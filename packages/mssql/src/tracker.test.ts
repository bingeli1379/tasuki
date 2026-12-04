import {
  createStatusMap,
  DEFAULT_WORKFLOW,
  TASK_STATUS_DISPLAY,
  type PluginContext,
} from '@tasuki/core'
import { describeTrackerContract } from '@tasuki/testkit'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { run } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { scratchSchema } from './testing/scratch'
import { createMssqlTracker } from './tracker'
import { TRACKER_MIGRATIONS } from './tracker-migrations'

// Runs against a real SQL Server when the repo-root .env has MSSQL_URL; skipped in CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MSSQL_URL']

const ctx: PluginContext = {
  clock: { now: () => new Date('2026-12-04T12:00:00Z') },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({
    item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
    task: TASK_STATUS_DISPLAY,
  }),
}

describe('mssql tracker plugin', () => {
  it('rejects a ref prefix that is not a key before connecting', async () => {
    await expect(plugin.tracker?.(ctx, { url: 'Server=x', refPrefix: 'my app' })).rejects.toThrow(
      'options.refPrefix',
    )
  })
})

if (url !== undefined && url !== '') {
  const tracker = async (refPrefix: string) => {
    const s = await scratchSchema(url)
    await migrate(s.pool, s.schema, 'tracker_migration', TRACKER_MIGRATIONS)
    return { tracker: createMssqlTracker(ctx, s.pool, s.schema, refPrefix), teardown: s.drop }
  }

  describeTrackerContract('mssql', () => tracker('TSK'))

  describe('mssql tracker on a database', () => {
    it('numbers refs in order under the prefix, never reusing a deleted one', async () => {
      const { tracker: t, teardown } = await tracker('APP')
      try {
        const a = await t.createItem({ title: 'a', body: '', status: 'refining' })
        const b = await t.createItem({ title: 'b', body: '', status: 'refining' })
        await t.deleteItem(b.ref)
        const c = await t.createItem({ title: 'c', body: '', status: 'refining' })
        expect([a.ref, b.ref, c.ref]).toEqual(['APP-1', 'APP-2', 'APP-3'])
      } finally {
        await teardown()
      }
    })

    it("takes the store's connection when its own is left blank", async () => {
      const s = await scratchSchema(url)
      try {
        await plugin.store?.(ctx, { url, schema: s.schema })
        const t = await plugin.tracker?.(ctx, {})
        const item = await t?.createItem({ title: 'a', body: '', status: 'refining' })
        const { recordset } = await run(s.pool, `SELECT ref FROM ${s.schema}.work_unit`)
        expect(recordset.map((r) => r['ref'])).toEqual([item?.ref])
      } finally {
        await s.drop()
      }
    })
  })
}
