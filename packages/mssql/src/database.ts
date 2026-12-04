import sql from 'mssql'

export type Row = Record<string, unknown>
export type Runner = sql.ConnectionPool | sql.Transaction

// SQL Server takes the connection string in its own form: Server=host,port;Database=...;
// The pool lets its last connection go soon after its last query, so `tasuki pause` and the
// other short commands, which open the store and end, are not kept waiting.
export async function openPool(url: string): Promise<sql.ConnectionPool> {
  const config = sql.ConnectionPool.parseConnectionString(url)
  const pool = new sql.ConnectionPool({ ...config, pool: { min: 0, idleTimeoutMillis: 1000 } })
  await pool.connect()
  return pool
}

// tasuki's tables live in a schema of their own, so a shared database shows one more schema
// rather than a dozen tables among its own, as D141 for postgres. Logins mapped to dbo ignore
// a default schema, so every statement names it.
export const DEFAULT_SCHEMA = 'tasuki'

export function checkSchema(schema: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema))
    throw new Error(`${schema} is not a plain schema name`)
  return schema
}

export async function openSchema(url: string, schema: string): Promise<sql.ConnectionPool> {
  checkSchema(schema)
  const pool = await openPool(url)
  try {
    await pool.request().query(`IF SCHEMA_ID('${schema}') IS NULL EXEC('CREATE SCHEMA ${schema}')`)
  } catch (e) {
    await pool.close()
    throw new Error(
      `schema ${schema}: ${e instanceof Error ? e.message : String(e)}; create it, or let the user create schemas`,
    )
  }
  return pool
}

// Runs one statement with named parameters (@name), their types read off the values.
export async function run(on: Runner, text: string, params: Row = {}): Promise<sql.IResult<Row>> {
  const request = on.request()
  for (const [name, value] of Object.entries(params)) request.input(name, value)
  return request.query<Row>(text)
}

export async function transaction<T>(
  pool: sql.ConnectionPool,
  work: (t: sql.Transaction) => Promise<T>,
): Promise<T> {
  const t = pool.transaction()
  await t.begin()
  try {
    const result = await work(t)
    await t.commit()
    return result
  } catch (e) {
    await t.rollback()
    throw e
  }
}

// SQL Server's numbers for a duplicate key: a unique constraint, and a unique index.
export const isDuplicate = (e: unknown): boolean =>
  typeof e === 'object' &&
  e !== null &&
  [2627, 2601].includes((e as { number?: number }).number ?? 0)
