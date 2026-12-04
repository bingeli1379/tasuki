import { createStatusMap } from '@tasuki/core'
import { describeStoreContract } from '@tasuki/testkit'
import type mysql from 'mysql2/promise'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { openPool } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { createMysqlStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'

// Runs against a real mysql when the repo-root .env has MYSQL_URL; skipped in CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MYSQL_URL']

const ctx = {
  clock: { now: () => new Date() },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({}),
}

describe('mysql store plugin', () => {
  it('asks for the connection string before connecting', async () => {
    await expect(plugin.store?.(ctx, {})).rejects.toThrow('options.url')
  })
})

if (url !== undefined && url !== '') {
  // A database of its own, dropped after.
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

  describeStoreContract('mysql', async (clock) => {
    const s = await scratch()
    const pool = openPool(url, s.database)
    await migrate(pool, 'store_migration', STORE_MIGRATIONS)
    return {
      store: createMysqlStore(pool, clock),
      teardown: async () => {
        await pool.end()
        await s.drop()
      },
    }
  })

  describe('mysql store plugin on a database', () => {
    it('migrates once however many engines start on it at the same time', async () => {
      const s = await scratch()
      const pools = [openPool(url, s.database), openPool(url, s.database)]
      try {
        expect(
          await Promise.all(pools.map((p) => migrate(p, 'store_migration', STORE_MIGRATIONS))),
        ).toEqual([STORE_MIGRATIONS.length, STORE_MIGRATIONS.length])
        const [rows] = await s.admin.query<mysql.RowDataPacket[]>(
          `SELECT version FROM ${s.database}.store_migration`,
        )
        expect(rows).toHaveLength(STORE_MIGRATIONS.length)
      } finally {
        await Promise.all(pools.map((p) => p.end()))
        await s.drop()
      }
    })

    it('keeps what was written for the next engine to start on it', async () => {
      const s = await scratch()
      try {
        const first = await plugin.store?.(ctx, { url, database: s.database })
        await first?.setPaused(false)
        const second = await plugin.store?.(ctx, { url, database: s.database })
        expect(await second?.isPaused()).toBe(false)
        await second?.setPaused(true)
        expect(await first?.isPaused()).toBe(true)
      } finally {
        await s.drop()
      }
    })

    it('puts its tables in a database of their own, tasuki unless told, made if missing', async () => {
      const admin = openPool(url)
      const database = `t_${randomUUID().replaceAll('-', '')}`
      const tables = async (d: string) =>
        (
          await admin.query<mysql.RowDataPacket[]>(
            'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?',
            [d],
          )
        )[0].map((r) => String(r['t']))
      try {
        await plugin.store?.(ctx, { url, database })
        expect(await tables(database)).toEqual(expect.arrayContaining(['run', 'store_migration']))
        await plugin.store?.(ctx, { url })
        expect(await tables('tasuki')).toEqual(expect.arrayContaining(['run', 'store_migration']))
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS ${database}`)
        await admin.end()
      }
    })

    it('lets a short command end once its queries are done, connections still open', () => {
      const script = `
        import { openPool } from ${JSON.stringify(new URL('./database.ts', import.meta.url).pathname)}
        const pool = openPool(process.env.MYSQL_URL)
        await pool.query('SELECT 1')`
      const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('..', import.meta.url).pathname,
        timeout: 10_000,
        encoding: 'utf8',
      })
      expect([run.signal, run.status, run.stderr]).toEqual([null, 0, ''])
    }, 15_000)

    it('tells usernames apart by case, as the other stores do', async () => {
      const s = await scratch()
      const pool = openPool(url, s.database)
      try {
        await migrate(pool, 'store_migration', STORE_MIGRATIONS)
        const store = createMysqlStore(pool, ctx.clock)
        await store.createAccount({ username: 'eli', displayName: 'Eli', access: 'admin' })
        await store.createAccount({ username: 'Eli', displayName: 'Eli 2', access: 'member' })
        expect((await store.findAccount('Eli'))?.displayName).toBe('Eli 2')
      } finally {
        await pool.end()
        await s.drop()
      }
    })
  })
}
