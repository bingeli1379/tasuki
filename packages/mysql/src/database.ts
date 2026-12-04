import mysql from 'mysql2/promise'

// database: the one to put the tables in. Left out, the one the connection string names.
export function openPool(url: string, database?: string): mysql.Pool {
  if (database !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(database))
    throw new Error(`${database} is not a plain database name`)
  const pool = mysql.createPool({ uri: url, ...(database === undefined ? {} : { database }) })
  // `tasuki pause` and the other short commands open the store and end; idle connections must
  // not keep their process alive. mysql2 has no allowExitOnIdle like pg, so a connection holds
  // the process only while it is out of the pool. The events hand over mysql2's own connection.
  type Socket = { stream?: { ref(): void; unref(): void } }
  pool.on('acquire', (c) => (c as unknown as Socket).stream?.ref())
  pool.on('release', (c) => (c as unknown as Socket).stream?.unref())
  return pool
}

// tasuki's tables live in a database of their own, so a shared server shows one more database
// rather than a dozen tables among its own, and dropping it removes it all (as D141 for postgres).
export const DEFAULT_DATABASE = 'tasuki'

export async function openDatabase(url: string, database: string): Promise<mysql.Pool> {
  const pool = openPool(url)
  try {
    // Binary collation: refs, usernames and status keys compare exactly, as everywhere else.
    await pool.query(
      `CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`,
    )
  } catch (e) {
    throw new Error(
      `database ${database}: ${e instanceof Error ? e.message : String(e)}; create it, or let the user create databases`,
    )
  } finally {
    await pool.end()
  }
  return openPool(url, database)
}

// MySQL's code for a duplicate key, from a unique index or a primary key.
export const isDuplicate = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ER_DUP_ENTRY'
