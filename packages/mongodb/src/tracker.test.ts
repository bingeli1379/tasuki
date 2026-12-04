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
import { openDatabase } from './database'
import plugin from './index'
import { createMongoTracker, trackerIndexes } from './tracker'

// Runs against a real MongoDB replica set when the repo-root .env has MONGODB_URL; skipped in
// CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MONGODB_URL']

const ctx: PluginContext = {
  clock: { now: () => new Date('2026-12-04T12:00:00Z') },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({
    item: Object.fromEntries(DEFAULT_WORKFLOW.statuses.map((s) => [s.id, s.name])),
    task: TASK_STATUS_DISPLAY,
  }),
}

describe('mongodb tracker plugin', () => {
  it('rejects a ref prefix that is not a key before connecting', async () => {
    await expect(
      plugin.tracker?.(ctx, { url: 'mongodb://x', refPrefix: 'my app' }),
    ).rejects.toThrow('options.refPrefix')
  })
})

if (url !== undefined && url !== '') {
  const tracker = async (refPrefix: string) => {
    const mongo = await openDatabase(url, `t_${randomUUID().replaceAll('-', '')}`)
    await trackerIndexes(mongo)
    return {
      tracker: createMongoTracker(ctx, mongo, refPrefix),
      mongo,
      teardown: async () => {
        await mongo.db.dropDatabase()
        await mongo.client.close()
      },
    }
  }

  describeTrackerContract('mongodb', () => tracker('TSK'))

  describe('mongodb tracker on a server', () => {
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
      const database = `t_${randomUUID().replaceAll('-', '')}`
      const mongo = await openDatabase(url, database)
      try {
        await plugin.store?.(ctx, { url, database })
        const t = await plugin.tracker?.(ctx, {})
        const item = await t?.createItem({ title: 'a', body: '', status: 'refining' })
        const refs = (await mongo.db.collection('work_units').find().toArray()).map((d) => d._id)
        expect(refs).toEqual([item?.ref])
      } finally {
        await mongo.db.dropDatabase()
        await mongo.client.close()
      }
    })
  })
}
