import type sql from 'mssql'
import { run, transaction } from './database'

// Migrations are append-only, each a batch of statements for the schema; table counts how many
// have run. Two engines starting on one database take turns through the lock instead of both
// running the same migration, and a migration that fails is rolled back whole.
export async function migrate(
  pool: sql.ConnectionPool,
  schema: string,
  table: string,
  migrations: readonly ((schema: string) => string)[],
): Promise<number> {
  return transaction(pool, async (t) => {
    await run(t, "EXEC sp_getapplock @Resource = @r, @LockMode = 'Exclusive'", {
      r: `${schema}.${table}`,
    })
    await run(
      t,
      `IF OBJECT_ID('${schema}.${table}') IS NULL CREATE TABLE ${schema}.${table} (version INT NOT NULL)`,
    )
    const applied = Number(
      (await run(t, `SELECT MAX(version) AS v FROM ${schema}.${table}`)).recordset[0]?.['v'] ?? 0,
    )
    for (const [index, ddl] of migrations.entries()) {
      if (index < applied) continue
      await run(t, ddl(schema))
      await run(t, `INSERT INTO ${schema}.${table} VALUES (@v)`, { v: index + 1 })
    }
    return Math.max(applied, migrations.length)
  })
}
