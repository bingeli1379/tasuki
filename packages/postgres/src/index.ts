import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { openPool } from './database'
import { migrate } from './migrate'
import { createPostgresStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'

export * from './database'
export * from './migrate'
export * from './store'
export * from './store-migrations'

function urlOf(options: unknown): string {
  const url = (options as { url?: unknown } | undefined)?.url
  if (typeof url !== 'string' || url.trim() === '')
    throw new Error('options.url must be a postgres connection string')
  return url
}

const plugin: Plugin = definePlugin({
  name: '@tasuki/postgres',
  apiVersion: API_VERSION,
  store: async (ctx, options) => {
    const pool = openPool(urlOf(options))
    await migrate(pool, 'store_migration', STORE_MIGRATIONS)
    return createPostgresStore(pool, ctx.clock)
  },
})

export default plugin
