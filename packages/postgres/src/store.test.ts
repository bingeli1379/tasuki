import { createStatusMap } from '@tasuki/core'
import { describeStoreContract } from '@tasuki/testkit'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { openPool } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { createPostgresStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'

// Runs against a real postgres when the repo-root .env has POSTGRES_URL; skipped in CI (D130).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['POSTGRES_URL']

const ctx = {
  clock: { now: () => new Date() },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({}),
}

describe('postgres store plugin', () => {
  it('asks for the connection string before connecting', async () => {
    await expect(plugin.store?.(ctx, {})).rejects.toThrow('options.url')
  })
})

if (url !== undefined && url !== '') {
  // Each test gets a schema of its own, dropped after.
  describeStoreContract('postgres', async (clock) => {
    const schema = `t_${randomUUID().replaceAll('-', '')}`
    const admin = openPool(url)
    await admin.query(`CREATE SCHEMA ${schema}`)
    const pool = openPool(url, schema)
    await migrate(pool, 'store_migration', STORE_MIGRATIONS)
    return {
      store: createPostgresStore(pool, clock),
      teardown: async () => {
        await pool.end()
        await admin.query(`DROP SCHEMA ${schema} CASCADE`)
        await admin.end()
      },
    }
  })

  describe('postgres store plugin on a database', () => {
    it('migrates once however many engines start on it at the same time', async () => {
      const schema = `t_${randomUUID().replaceAll('-', '')}`
      const admin = openPool(url)
      await admin.query(`CREATE SCHEMA ${schema}`)
      const pools = [openPool(url, schema), openPool(url, schema)]
      try {
        expect(
          await Promise.all(pools.map((p) => migrate(p, 'store_migration', STORE_MIGRATIONS))),
        ).toEqual([STORE_MIGRATIONS.length, STORE_MIGRATIONS.length])
        const { rows } = await admin.query(`SELECT version FROM ${schema}.store_migration`)
        expect(rows).toHaveLength(STORE_MIGRATIONS.length)
      } finally {
        await Promise.all(pools.map((p) => p.end()))
        await admin.query(`DROP SCHEMA ${schema} CASCADE`)
        await admin.end()
      }
    })

    it('keeps what was written for the next engine to start on it', async () => {
      const first = await plugin.store?.(ctx, { url })
      await first?.setPaused(false)
      const second = await plugin.store?.(ctx, { url })
      expect(await second?.isPaused()).toBe(false)
      await second?.setPaused(true)
      expect(await first?.isPaused()).toBe(true)
    })

    it('puts its tables in a schema of their own, tasuki unless told, made if missing (D141)', async () => {
      const admin = openPool(url)
      const schema = `t_${randomUUID().replaceAll('-', '')}`
      const tables = async (s: string) =>
        (
          await admin.query<{ table_name: string }>(
            'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
            [s],
          )
        ).rows.map((r) => r.table_name)
      try {
        await plugin.store?.(ctx, { url, schema })
        expect(await tables(schema)).toEqual(expect.arrayContaining(['run', 'store_migration']))
        await plugin.store?.(ctx, { url })
        expect(await tables('tasuki')).toEqual(expect.arrayContaining(['run', 'store_migration']))
      } finally {
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
        await admin.end()
      }
    })
  })
}
