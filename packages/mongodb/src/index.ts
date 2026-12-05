import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { DEFAULT_DATABASE, openDatabase } from './database'
import { createMongoStore, storeIndexes } from './store'
import { createMongoTracker, trackerIndexes } from './tracker'

export * from './database'
export * from './store'
export * from './tracker'

const given = (options: unknown, key: string): string | undefined => {
  const v = (options as Record<string, unknown> | undefined)?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

// The engine opens the store before the tracker, whose settings live in it; a mongodb
// tracker left without a url takes the store's, database and all, as postgres does (D130).
let storeAt: { url: string; database: string } | undefined

// The store's own name, made one board's: two boards borrowing the store's database must not
// share its tables (D155).
const borrowed = (name: string | undefined, board: string | undefined): string | undefined =>
  name === undefined || board === undefined ? name : `${name}_${board.replace(/-/g, '_')}`

const plugin: Plugin = definePlugin({
  name: '@tasuki/mongodb',
  apiVersion: API_VERSION,
  store: async (ctx, options) => {
    const url = given(options, 'url')
    if (url === undefined) throw new Error('options.url must be a mongodb connection string')
    const database = given(options, 'database') ?? DEFAULT_DATABASE
    const mongo = await openDatabase(url, database)
    await storeIndexes(mongo)
    storeAt = { url, database }
    return createMongoStore(mongo, ctx.clock)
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
      throw new Error('options.url is needed: the store is not on mongodb to borrow it from')
    const database =
      given(options, 'database') ??
      (own === undefined ? borrowed(storeAt?.database, ctx.board) : undefined) ??
      DEFAULT_DATABASE
    const mongo = await openDatabase(url, database)
    await trackerIndexes(mongo)
    return createMongoTracker(ctx, mongo, refPrefix)
  },
  forms: {
    store: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          required: true,
          placeholder: 'mongodb://user:password@host:27017/?replicaSet=rs0',
          description: 'A replica set, a single-node one is enough: the store needs transactions.',
        },
        {
          key: 'database',
          label: 'Database',
          type: 'text',
          placeholder: 'tasuki',
          description:
            'Optional: tasuki when left blank, made if missing. Its collections go here, not in a database the connection string names, so give each engine that shares this server a database of its own.',
        },
      ],
    },
    tracker: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          placeholder: 'mongodb://user:password@host:27017/?replicaSet=rs0',
          description: "Left blank, the store's, when the store is on MongoDB too.",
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
