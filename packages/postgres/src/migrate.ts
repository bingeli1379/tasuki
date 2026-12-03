import type pg from 'pg'

// Migrations are append-only SQL strings; table counts how many have run. Two engines starting
// on one database take turns through the lock instead of both running the same migration.
export async function migrate(
  pool: pg.Pool,
  table: string,
  migrations: readonly string[],
): Promise<number> {
  const client = await pool.connect()
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [table])
    try {
      await client.query(`CREATE TABLE IF NOT EXISTS ${table} (version INTEGER NOT NULL)`)
      const { rows } = await client.query<{ v: number | null }>(
        `SELECT MAX(version) AS v FROM ${table}`,
      )
      const applied = rows[0]?.v ?? 0
      for (const [index, sql] of migrations.entries()) {
        if (index < applied) continue
        await client.query('BEGIN')
        try {
          await client.query(sql)
          await client.query(`INSERT INTO ${table} VALUES ($1)`, [index + 1])
          await client.query('COMMIT')
        } catch (e) {
          await client.query('ROLLBACK')
          throw e
        }
      }
      return Math.max(applied, migrations.length)
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [table])
    }
  } finally {
    client.release()
  }
}
