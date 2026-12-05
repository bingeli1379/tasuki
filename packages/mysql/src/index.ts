import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { DEFAULT_DATABASE, openDatabase } from './database'
import { migrate } from './migrate'
import { createMysqlStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'
import { createMysqlTracker } from './tracker'
import { TRACKER_MIGRATIONS } from './tracker-migrations'

export * from './database'
export * from './migrate'
export * from './store'
export * from './store-migrations'
export * from './tracker'
export * from './tracker-migrations'

const given = (options: unknown, key: string): string | undefined => {
  const v = (options as Record<string, unknown> | undefined)?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

// The engine opens the store before the tracker, whose settings live in it; a mysql tracker
// left without a url takes the store's, database and all, as postgres does (D130).
let storeAt: { url: string; database: string } | undefined

// The store's own name, made one board's: two boards borrowing the store's database must not
// share its tables (D155).
const borrowed = (name: string | undefined, board: string | undefined): string | undefined =>
  name === undefined || board === undefined ? name : `${name}_${board.replace(/-/g, '_')}`

const plugin: Plugin = definePlugin({
  name: '@tasuki/mysql',
  apiVersion: API_VERSION,
  store: async (ctx, options) => {
    const url = given(options, 'url')
    if (url === undefined) throw new Error('options.url must be a mysql connection string')
    const database = given(options, 'database') ?? DEFAULT_DATABASE
    const pool = await openDatabase(url, database)
    await migrate(pool, 'store_migration', STORE_MIGRATIONS)
    storeAt = { url, database }
    return createMysqlStore(pool, ctx.clock)
  },
  tracker: async (ctx, options) => {
    const refPrefix = given(options, 'refPrefix') ?? 'TSK'
    if (!/^[A-Z][A-Z0-9]*$/.test(refPrefix))
      throw new Error(
        'options.refPrefix must be uppercase letters and digits, starting with a letter',
      )
    const own = given(options, 'url')
    const url = own ?? storeAt?.url
    if (url === undefined)
      throw new Error('options.url is needed: the store is not on mysql to borrow it from')
    const database =
      given(options, 'database') ??
      (own === undefined ? borrowed(storeAt?.database, ctx.board) : undefined) ??
      DEFAULT_DATABASE
    const pool = await openDatabase(url, database)
    await migrate(pool, 'tracker_migration', TRACKER_MIGRATIONS)
    return createMysqlTracker(ctx, pool, refPrefix)
  },
  forms: {
    store: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          required: true,
          placeholder: 'mysql://user:password@host:3306',
        },
        {
          key: 'database',
          label: 'Database',
          type: 'text',
          placeholder: 'tasuki',
          description:
            'Optional: tasuki when left blank, made if missing. Its tables go here, not in a database the connection string names, so give each engine that shares this server a database of its own.',
        },
      ],
    },
    tracker: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          placeholder: 'mysql://user:password@host:3306',
          description: "Left blank, the store's, when the store is on mysql too.",
        },
        {
          key: 'database',
          label: 'Database',
          type: 'text',
          placeholder: 'tasuki',
          description:
            "Where its tables go, made if missing. Left blank with the connection, the store's with the board's name after it, e.g. tasuki_main.",
        },
        {
          key: 'refPrefix',
          label: 'Ref prefix',
          type: 'text',
          placeholder: 'TSK',
          description: 'Items are numbered after it: TSK-1, TSK-2…',
        },
      ],
    },
  },
})

export default plugin
