import { createStatusMap } from '@tasuki/core'
import { describeStoreContract } from '@tasuki/testkit'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { openPool, run } from './database'
import plugin from './index'
import { migrate } from './migrate'
import { createMssqlStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'
import { dropSchema, scratchSchema } from './testing/scratch'

// Runs against a real SQL Server when the repo-root .env has MSSQL_URL; skipped in CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MSSQL_URL']

const ctx = {
  clock: { now: () => new Date() },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({}),
}

describe('mssql store plugin', () => {
  it('asks for the connection string before connecting', async () => {
    await expect(plugin.store?.(ctx, {})).rejects.toThrow('options.url')
  })
})

if (url !== undefined && url !== '') {
  const scratch = () => scratchSchema(url)

  describeStoreContract('mssql', async (clock) => {
    const s = await scratch()
    await migrate(s.pool, s.schema, 'store_migration', STORE_MIGRATIONS)
    return { store: createMssqlStore(s.pool, clock, s.schema), teardown: s.drop }
  })

  describe('mssql store plugin on a database', () => {
    it('migrates once however many engines start on it at the same time', async () => {
      const s = await scratch()
      const pools = [await openPool(url), await openPool(url)]
      try {
        expect(
          await Promise.all(
            pools.map((p) => migrate(p, s.schema, 'store_migration', STORE_MIGRATIONS)),
          ),
        ).toEqual([STORE_MIGRATIONS.length, STORE_MIGRATIONS.length])
        const { recordset } = await run(s.pool, `SELECT version FROM ${s.schema}.store_migration`)
        expect(recordset).toHaveLength(STORE_MIGRATIONS.length)
      } finally {
        await Promise.all(pools.map((p) => p.close()))
        await s.drop()
      }
    })

    it('keeps what was written for the next engine to start on it', async () => {
      const s = await scratch()
      try {
        const first = await plugin.store?.(ctx, { url, schema: s.schema })
        await first?.setPaused(false)
        const second = await plugin.store?.(ctx, { url, schema: s.schema })
        expect(await second?.isPaused()).toBe(false)
        await second?.setPaused(true)
        expect(await first?.isPaused()).toBe(true)
      } finally {
        await s.drop()
      }
    })

    it('puts its tables in a schema of their own, made if missing', async () => {
      const pool = await openPool(url)
      const schema = `t_${randomUUID().replaceAll('-', '')}`
      try {
        await plugin.store?.(ctx, { url, schema })
        const { recordset } = await run(
          pool,
          'SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(@s)',
          { s: schema },
        )
        expect(recordset.map((r) => r['name'])).toEqual(
          expect.arrayContaining(['run', 'store_migration']),
        )
      } finally {
        await dropSchema(pool, schema)
        await pool.close()
      }
    })

    it('lets a short command end once its queries are done', () => {
      const script = `
        import { openPool } from ${JSON.stringify(new URL('./database.ts', import.meta.url).pathname)}
        const pool = await openPool(process.env.MSSQL_URL)
        await pool.request().query('SELECT 1 AS one')`
      const done = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('..', import.meta.url).pathname,
        timeout: 10_000,
        encoding: 'utf8',
      })
      expect([done.signal, done.status, done.stderr]).toEqual([null, 0, ''])
    }, 15_000)

    it('tells usernames apart by case, as the other stores do', async () => {
      const s = await scratch()
      try {
        await migrate(s.pool, s.schema, 'store_migration', STORE_MIGRATIONS)
        const store = createMssqlStore(s.pool, ctx.clock, s.schema)
        await store.createAccount({ username: 'eli', displayName: 'Eli', access: 'admin' })
        await store.createAccount({ username: 'Eli', displayName: 'Eli 2', access: 'member' })
        expect((await store.findAccount('Eli'))?.displayName).toBe('Eli 2')
      } finally {
        await s.drop()
      }
    })
  })
}
