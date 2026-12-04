import type mysql from 'mysql2/promise'

// Migrations are append-only, each a list of statements; table counts how many have run. Two
// engines starting on one database take turns through the lock instead of both running the same
// migration. MySQL commits DDL as it goes, so a migration that fails halfway is not undone.
export async function migrate(
  pool: mysql.Pool,
  table: string,
  migrations: readonly (readonly string[])[],
): Promise<number> {
  const conn = await pool.getConnection()
  try {
    await conn.query('SELECT GET_LOCK(?, -1)', [table])
    try {
      await conn.query(`CREATE TABLE IF NOT EXISTS ${table} (version INT NOT NULL)`)
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        `SELECT MAX(version) AS v FROM ${table}`,
      )
      const applied = Number(rows[0]?.['v'] ?? 0)
      for (const [index, statements] of migrations.entries()) {
        if (index < applied) continue
        for (const sql of statements) await conn.query(sql)
        await conn.query(`INSERT INTO ${table} VALUES (?)`, [index + 1])
      }
      return Math.max(applied, migrations.length)
    } finally {
      await conn.query('SELECT RELEASE_LOCK(?)', [table])
    }
  } finally {
    conn.release()
  }
}
