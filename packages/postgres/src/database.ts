import pg from 'pg'

// schema: an existing schema to put the tables in, so tests each get an empty store; the
// plugin leaves it out and uses the one the connection lands in.
export function openPool(url: string, schema?: string): pg.Pool {
  if (schema !== undefined && !/^[a-z_][a-z0-9_]*$/.test(schema))
    throw new Error(`${schema} is not a plain schema name`)
  return new pg.Pool({
    connectionString: url,
    // `tasuki pause` and the other short commands open the store and end; idle connections
    // must not keep their process alive.
    allowExitOnIdle: true,
    ...(schema === undefined ? {} : { options: `-c search_path=${schema}` }),
  })
}
