import pg from 'pg'

// schema: an existing schema to put the tables in. Left out, the one the connection lands in.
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

// tasuki's tables live in a schema of their own, so a shared database shows one more schema
// rather than a dozen tables among its own, and dropping that schema removes it all (D141).
export const DEFAULT_SCHEMA = 'tasuki'

export async function openSchema(url: string, schema: string): Promise<pg.Pool> {
  const pool = openPool(url, schema)
  try {
    await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`)
  } catch (e) {
    await pool.end()
    throw new Error(
      `schema ${schema}: ${e instanceof Error ? e.message : String(e)}; create it, or let the user create schemas`,
    )
  }
  return pool
}
