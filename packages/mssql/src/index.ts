import { API_VERSION, definePlugin, type Plugin } from '@tasuki/core'
import { DEFAULT_SCHEMA, openSchema } from './database'
import { migrate } from './migrate'
import { createMssqlStore } from './store'
import { STORE_MIGRATIONS } from './store-migrations'
import { createMssqlTracker } from './tracker'
import { TRACKER_MIGRATIONS } from './tracker-migrations'

export * from './columns'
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

// The engine opens the store before the tracker, whose settings live in it; an mssql tracker
// left without a connection takes the store's, schema and all, as postgres does (D130).
let storeAt: { url: string; schema: string } | undefined

// The store's own name, made one board's: two boards borrowing the store's database must not
// share its tables (D155).
const borrowed = (name: string | undefined, board: string | undefined): string | undefined =>
  name === undefined || board === undefined ? name : `${name}_${board.replace(/-/g, '_')}`

const plugin: Plugin = definePlugin({
  name: '@tasuki/mssql',
  apiVersion: API_VERSION,
  store: async (ctx, options) => {
    const url = given(options, 'url')
    if (url === undefined) throw new Error('options.url must be a SQL Server connection string')
    const schema = given(options, 'schema') ?? DEFAULT_SCHEMA
    const pool = await openSchema(url, schema)
    await migrate(pool, schema, 'store_migration', STORE_MIGRATIONS)
    storeAt = { url, schema }
    return createMssqlStore(pool, ctx.clock, schema)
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
      throw new Error('options.url is needed: the store is not on SQL Server to borrow it from')
    const schema =
      given(options, 'schema') ??
      (own === undefined ? borrowed(storeAt?.schema, ctx.board) : undefined) ??
      DEFAULT_SCHEMA
    const pool = await openSchema(url, schema)
    await migrate(pool, schema, 'tracker_migration', TRACKER_MIGRATIONS)
    return createMssqlTracker(ctx, pool, schema, refPrefix)
  },
  forms: {
    store: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          required: true,
          placeholder: 'Server=host,1433;Database=tasuki;User Id=user;Password=…;Encrypt=true',
        },
        {
          key: 'schema',
          label: 'Schema',
          type: 'text',
          placeholder: 'tasuki',
          description:
            'Optional: tasuki when left blank, made if missing. Its tables go here, so give each engine that shares this database a schema of its own.',
        },
      ],
    },
    tracker: {
      fields: [
        {
          key: 'url',
          label: 'Connection string',
          type: 'secret',
          placeholder: 'Server=host,1433;Database=tasuki;User Id=user;Password=…;Encrypt=true',
          description: "Left blank, the store's, when the store is on SQL Server too.",
        },
        {
          key: 'schema',
          label: 'Schema',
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
