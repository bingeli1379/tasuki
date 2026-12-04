import {
  createStatusMap,
  DEFAULT_WORKFLOW,
  TASK_STATUS_DISPLAY,
  type PluginContext,
} from '@tasuki/core'
import { describeTrackerContract } from '@tasuki/testkit'
import type mysql from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { openPool } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { createMysqlTracker } from './tracker'
import { TRACKER_MIGRATIONS } from './tracker-migrations'

// Runs against a real mysql when the repo-root .env has MYSQL_URL; skipped in CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MYSQL_URL']

const ctx: PluginContext = {
  clock: { now: () => new Date('2026-12-04T12:00:00Z') },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({
    item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
    task: TASK_STATUS_DISPLAY,
  }),
}

describe('mysql tracker plugin', () => {
  it('rejects a ref prefix that is not a key before connecting', async () => {
    await expect(plugin.tracker?.(ctx, { url: 'mysql://x', refPrefix: 'my app' })).rejects.toThrow(
      'options.refPrefix',
    )
  })
})

if (url !== undefined && url !== '') {
  // A database of its own, dropped by teardown.
  const scratch = async () => {
    const database = `t_${randomUUID().replaceAll('-', '')}`
    const admin = openPool(url)
    await admin.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`)
    return {
      database,
      admin,
      drop: async () => {
        await admin.query(`DROP DATABASE IF EXISTS ${database}`)
        await admin.end()
      },
    }
  }

  const tracker = async (refPrefix: string) => {
    const s = await scratch()
    const pool = openPool(url, s.database)
    await migrate(pool, 'tracker_migration', TRACKER_MIGRATIONS)
    return {
      tracker: createMysqlTracker(ctx, pool, refPrefix),
      teardown: async () => {
        await pool.end()
        await s.drop()
      },
    }
  }

  describeTrackerContract('mysql', () => tracker('TSK'))

  describe('mysql tracker on a database', () => {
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

    it("takes the store's connection when its own url is left blank", async () => {
      const s = await scratch()
      try {
        await plugin.store?.(ctx, { url, database: s.database })
        const t = await plugin.tracker?.(ctx, {})
        const item = await t?.createItem({ title: 'a', body: '', status: 'refining' })
        const [rows] = await s.admin.query<mysql.RowDataPacket[]>(
          `SELECT ref FROM ${s.database}.work_unit`,
        )
        expect(rows.map((r) => r['ref'])).toEqual([item?.ref])
      } finally {
        await s.drop()
      }
    })
  })
}
