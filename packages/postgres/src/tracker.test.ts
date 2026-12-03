import {
  createStatusMap,
  DEFAULT_WORKFLOW,
  TASK_STATUS_DISPLAY,
  type PluginContext,
} from '@tasuki/core'
import { describeTrackerContract } from '@tasuki/testkit'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { openPool } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { createPostgresTracker } from './tracker'
import { TRACKER_MIGRATIONS } from './tracker-migrations'

// Runs against a real postgres when the repo-root .env has POSTGRES_URL; skipped in CI (D130).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['POSTGRES_URL']

const ctx: PluginContext = {
  clock: { now: () => new Date('2026-12-03T12:00:00Z') },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({
    item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
    task: TASK_STATUS_DISPLAY,
  }),
}

describe('postgres tracker plugin', () => {
  it('rejects a ref prefix that is not a key before connecting', async () => {
    await expect(
      plugin.tracker?.(ctx, { url: 'postgres://x', refPrefix: 'my app' }),
    ).rejects.toThrow('options.refPrefix')
  })
})

if (url !== undefined && url !== '') {
  // A schema of its own, dropped by teardown; schemaUrl reaches it through the plugin.
  const scratch = async () => {
    const schema = `t_${randomUUID().replaceAll('-', '')}`
    const admin = openPool(url)
    await admin.query(`CREATE SCHEMA ${schema}`)
    return {
      schema,
      admin,
      schemaUrl: `${url}?options=${encodeURIComponent(`-c search_path=${schema}`)}`,
      drop: async () => {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`)
        await admin.end()
      },
    }
  }

  const tracker = async (refPrefix: string) => {
    const s = await scratch()
    const pool = openPool(url, s.schema)
    await migrate(pool, 'tracker_migration', TRACKER_MIGRATIONS)
    return {
      tracker: createPostgresTracker(ctx, pool, refPrefix),
      teardown: async () => {
        await pool.end()
        await s.drop()
      },
    }
  }

  describeTrackerContract('postgres', () => tracker('TSK'))

  describe('postgres tracker on a database', () => {
    it('numbers refs in order under the prefix', async () => {
      const { tracker: t, teardown } = await tracker('APP')
      try {
        const a = await t.createItem({ title: 'a', body: '', status: 'refining' })
        const b = await t.createItem({ title: 'b', body: '', status: 'refining' })
        expect([a.ref, b.ref]).toEqual(['APP-1', 'APP-2'])
      } finally {
        await teardown()
      }
    })

    it("takes the store's connection when its own url is left blank (D130)", async () => {
      const s = await scratch()
      try {
        await plugin.store?.(ctx, { url: s.schemaUrl })
        const t = await plugin.tracker?.(ctx, {})
        const item = await t?.createItem({ title: 'a', body: '', status: 'refining' })
        const { rows } = await s.admin.query(`SELECT ref FROM ${s.schema}.work_unit`)
        expect(rows.map((r: { ref: string }) => r.ref)).toEqual([item?.ref])
      } finally {
        await s.drop()
      }
    })
  })
}
