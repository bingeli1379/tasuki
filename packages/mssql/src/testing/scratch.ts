import { randomUUID } from 'node:crypto'
import type sql from 'mssql'
import { openPool, run } from '../database'

// A schema of its own for one test, dropped with everything in it after.
export async function scratchSchema(url: string) {
  const schema = `t_${randomUUID().replaceAll('-', '')}`
  const pool = await openPool(url)
  await run(pool, `EXEC('CREATE SCHEMA ${schema}')`)
  return {
    schema,
    pool,
    drop: async () => {
      await dropSchema(pool, schema)
      await pool.close()
    },
  }
}

// SQL Server drops a schema only once it is empty: the foreign keys first, then its tables and
// sequences.
export async function dropSchema(pool: sql.ConnectionPool, schema: string): Promise<void> {
  await run(
    pool,
    `DECLARE @sql NVARCHAR(MAX) = N'';
     SELECT @sql += N'ALTER TABLE ' + QUOTENAME(@s) + '.' + QUOTENAME(t.name) + ' DROP CONSTRAINT ' + QUOTENAME(f.name) + ';'
       FROM sys.foreign_keys f JOIN sys.tables t ON t.object_id = f.parent_object_id WHERE t.schema_id = SCHEMA_ID(@s);
     SELECT @sql += N'DROP TABLE ' + QUOTENAME(@s) + '.' + QUOTENAME(name) + ';' FROM sys.tables WHERE schema_id = SCHEMA_ID(@s);
     SELECT @sql += N'DROP SEQUENCE ' + QUOTENAME(@s) + '.' + QUOTENAME(name) + ';' FROM sys.sequences WHERE schema_id = SCHEMA_ID(@s);
     EXEC sp_executesql @sql;
     IF SCHEMA_ID(@s) IS NOT NULL EXEC('DROP SCHEMA ' + @s);`,
    { s: schema },
  )
}
