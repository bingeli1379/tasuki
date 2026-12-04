import { createStatusMap } from '@tasuki/core'
import { describeStoreContract } from '@tasuki/testkit'
import { MongoClient } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vite-plus/test'
import { notReplicated, openDatabase } from './database'
import plugin from './index'
import { createMongoStore, storeIndexes } from './store'

// Runs against a real MongoDB replica set when the repo-root .env has MONGODB_URL; skipped in
// CI (D146).
const envFile = new URL('../../../.env', import.meta.url)
if (existsSync(envFile)) process.loadEnvFile(envFile)
const url = process.env['MONGODB_URL']

const ctx = {
  clock: { now: () => new Date() },
  configDir: '',
  dataDir: '',
  statuses: createStatusMap({}),
}

describe('mongodb store plugin', () => {
  it('asks for the connection string before connecting', async () => {
    await expect(plugin.store?.(ctx, {})).rejects.toThrow('options.url')
  })

  it('takes a replica set or mongos, and says what to do on a lone server', () => {
    expect(notReplicated({ isWritablePrimary: true, setName: 'rs0' })).toBeUndefined()
    expect(notReplicated({ isWritablePrimary: true, msg: 'isdbgrid' })).toBeUndefined()
    expect(notReplicated({ isWritablePrimary: true })).toContain('--replSet')
  })
})

if (url !== undefined && url !== '') {
  const scratch = () => `t_${randomUUID().replaceAll('-', '')}`
  const drop = async (database: string) => {
    const client = await new MongoClient(url).connect()
    await client.db(database).dropDatabase()
    await client.close()
  }

  describeStoreContract('mongodb', async (clock) => {
    const database = scratch()
    const mongo = await openDatabase(url, database)
    await storeIndexes(mongo)
    return {
      store: createMongoStore(mongo, clock),
      teardown: async () => {
        await mongo.db.dropDatabase()
        await mongo.client.close()
      },
    }
  })

  describe('mongodb store plugin on a server', () => {
    it('keeps what was written for the next engine to start on it', async () => {
      const database = scratch()
      try {
        const first = await plugin.store?.(ctx, { url, database })
        await first?.setPaused(false)
        const second = await plugin.store?.(ctx, { url, database })
        expect(await second?.isPaused()).toBe(false)
        await second?.setPaused(true)
        expect(await first?.isPaused()).toBe(true)
      } finally {
        await drop(database)
      }
    })

    it('tells usernames apart by case, as the other stores do', async () => {
      const mongo = await openDatabase(url, scratch())
      try {
        await storeIndexes(mongo)
        const store = createMongoStore(mongo, ctx.clock)
        await store.createAccount({ username: 'eli', displayName: 'Eli', access: 'admin' })
        await store.createAccount({ username: 'Eli', displayName: 'Eli 2', access: 'member' })
        expect((await store.findAccount('Eli'))?.displayName).toBe('Eli 2')
      } finally {
        await mongo.db.dropDatabase()
        await mongo.client.close()
      }
    })
  })
}
