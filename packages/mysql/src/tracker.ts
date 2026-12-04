import {
  EditConflict,
  InvalidInput,
  NotFound,
  StatusConflict,
  type Attachment,
  type Comment,
  type CommentAuthor,
  type CommentKind,
  type Kind,
  type Origin,
  type PluginContext,
  type TrackerPort,
  type WorkUnit,
} from '@tasuki/core'
import type mysql from 'mysql2/promise'

type Row = Record<string, unknown>

function toWorkUnit(ctx: PluginContext, row: Row): WorkUnit {
  const kind = row['kind'] as Kind
  const key = String(row['status'])
  return {
    ref: String(row['ref']),
    kind,
    ...(typeof row['parent'] === 'string' ? { parent: row['parent'] } : {}),
    title: String(row['title']),
    body: String(row['body']),
    status: ctx.statuses.fromTracker(kind, key) ?? key,
    labels: row['labels'] as string[],
    ...(typeof row['origin'] === 'string' ? { origin: row['origin'] as Origin } : {}),
    version: String(row['version']),
  }
}

function toComment(row: Row): Comment {
  return {
    id: String(row['id']),
    target: String(row['target']),
    author: row['author'] as CommentAuthor,
    ...(typeof row['author_name'] === 'string' ? { authorName: row['author_name'] } : {}),
    kind: row['kind'] as CommentKind,
    body: String(row['body']),
    createdAt: String(row['created_at']),
  }
}

const ATTACHMENT_COLUMNS = 'id, target, filename, mime_type, size, created_at'

function toAttachment(row: Row): Attachment {
  return {
    id: String(row['id']),
    target: String(row['target']),
    filename: String(row['filename']),
    mimeType: String(row['mime_type']),
    size: Number(row['size']),
    createdAt: String(row['created_at']),
  }
}

// Comment and attachment ids are bigints: one that is not a number names nothing.
const isId = (id: string): boolean => /^\d+$/.test(id)

// Tasks have no rank: ordered after the items, as postgres puts NULLs last.
const BY_RANK = 'ORDER BY `rank` IS NULL, `rank`, seq'

// Status is stored as the tracker key from the mapping, the same way Jira holds its own status.
// Engines on other machines write the same rows, so a compare-and-set is one statement and a
// read-modify-write locks its row first.
export function createMysqlTracker(
  ctx: PluginContext,
  pool: mysql.Pool,
  refPrefix: string,
): TrackerPort {
  const rows = async (
    sql: string,
    params: unknown[] = [],
    on: mysql.Pool | mysql.PoolConnection = pool,
  ): Promise<Row[]> => (await on.query<mysql.RowDataPacket[]>(sql, params))[0] as Row[]
  const first = async (
    sql: string,
    params: unknown[] = [],
    on: mysql.Pool | mysql.PoolConnection = pool,
  ): Promise<Row | undefined> => (await rows(sql, params, on))[0]
  const changed = async (
    sql: string,
    params: unknown[] = [],
    on: mysql.Pool | mysql.PoolConnection = pool,
  ): Promise<number> => (await on.query<mysql.ResultSetHeader>(sql, params))[0].affectedRows

  async function transaction<T>(work: (conn: mysql.PoolConnection) => Promise<T>): Promise<T> {
    const conn = await pool.getConnection()
    try {
      await conn.beginTransaction()
      const result = await work(conn)
      await conn.commit()
      return result
    } catch (e) {
      await conn.rollback()
      throw e
    } finally {
      conn.release()
    }
  }

  async function get(ref: string): Promise<WorkUnit> {
    const row = await first('SELECT * FROM work_unit WHERE ref = ?', [ref])
    if (row === undefined) throw new NotFound(`${ref} does not exist`)
    return toWorkUnit(ctx, row)
  }

  // Moved to the end when already there, as postgres's array_append(array_remove(...)).
  async function setLabel(ref: string, label: string, on: boolean): Promise<WorkUnit> {
    await transaction(async (conn) => {
      const row = await first('SELECT labels FROM work_unit WHERE ref = ? FOR UPDATE', [ref], conn)
      if (row === undefined) throw new NotFound(`${ref} does not exist`)
      const labels = (row['labels'] as string[]).filter((l) => l !== label)
      await changed(
        'UPDATE work_unit SET labels = ? WHERE ref = ?',
        [JSON.stringify(on ? [...labels, label] : labels), ref],
        conn,
      )
    })
    return get(ref)
  }

  // An auto-increment never hands a number out twice, so a deleted unit's ref is not reused.
  async function nextRef(): Promise<string> {
    const [taken] = await pool.query<mysql.ResultSetHeader>('INSERT INTO ref_number VALUES ()')
    await pool.query('DELETE FROM ref_number WHERE n <= ?', [taken.insertId])
    return `${refPrefix}-${taken.insertId}`
  }

  // Removes the units with what hangs off them, in one transaction.
  async function remove(units: string[]): Promise<void> {
    await transaction(async (conn) => {
      await conn.query('DELETE FROM dependency WHERE task IN (?) OR blocked_by IN (?)', [
        units,
        units,
      ])
      await conn.query('DELETE FROM comment WHERE target IN (?)', [units])
      await conn.query('DELETE FROM attachment WHERE target IN (?)', [units])
      // Tasks first: they point at their item.
      await conn.query("DELETE FROM work_unit WHERE ref IN (?) AND kind = 'task'", [units])
      await conn.query('DELETE FROM work_unit WHERE ref IN (?)', [units])
    })
  }

  return {
    async list(kind, statuses) {
      if (statuses.length === 0) return []
      const keys = statuses.map((s) => ctx.statuses.toTracker(kind, s))
      return (
        await rows(`SELECT * FROM work_unit WHERE kind = ? AND status IN (?) ${BY_RANK}`, [
          kind,
          keys,
        ])
      ).map((r) => toWorkUnit(ctx, r))
    },
    get,
    async children(item) {
      await get(item)
      return (await rows('SELECT * FROM work_unit WHERE parent = ? ORDER BY seq', [item])).map(
        (r) => toWorkUnit(ctx, r),
      )
    },
    async dependencies(item) {
      await get(item)
      return (
        await rows(
          `SELECT d.task, d.blocked_by FROM dependency d JOIN work_unit t ON t.ref = d.task
           WHERE t.parent = ? ORDER BY t.seq, d.blocked_by`,
          [item],
        )
      ).map((r) => ({ task: String(r['task']), blockedBy: String(r['blocked_by']) }))
    },
    async createItem(item) {
      const now = ctx.clock.now().toISOString()
      const ref = await nextRef()
      // INSERT ... SELECT, since MySQL will not read the table a VALUES list writes to.
      await changed(
        `INSERT INTO work_unit (ref, kind, title, body, status, labels, created_at, updated_at, \`rank\`)
         SELECT ?, 'item', ?, ?, ?, '[]', ?, ?, COALESCE(MAX(\`rank\`), 0) + 1
         FROM work_unit WHERE kind = 'item'`,
        [ref, item.title, item.body, ctx.statuses.toTracker('item', item.status), now, now],
      )
      return get(ref)
    },
    async createTask(item, task) {
      if ((await get(item)).kind !== 'item') throw new NotFound(`${item} is not an item`)
      const siblings = new Set(
        (await rows('SELECT ref FROM work_unit WHERE parent = ?', [item])).map((r) =>
          String(r['ref']),
        ),
      )
      const foreign = task.blockedBy.filter((ref) => !siblings.has(ref))
      if (foreign.length > 0)
        throw new InvalidInput(`${foreign.join(', ')} is not a task of ${item}`)
      const now = ctx.clock.now().toISOString()
      const ref = await nextRef()
      await changed(
        `INSERT INTO work_unit (ref, kind, parent, title, body, status, labels, origin, created_at, updated_at)
         VALUES (?, 'task', ?, ?, ?, ?, '[]', ?, ?, ?)`,
        [
          ref,
          item,
          task.title,
          task.body,
          ctx.statuses.toTracker('task', task.status),
          task.origin,
          now,
          now,
        ],
      )
      for (const blocker of task.blockedBy)
        await changed('INSERT INTO dependency (task, blocked_by) VALUES (?, ?)', [ref, blocker])
      return get(ref)
    },
    async transition(ref, expectedFrom, to) {
      const kind = (await get(ref)).kind
      const n = await changed(
        `UPDATE work_unit SET status = ?, updated_at = ?, version = version + 1
         WHERE ref = ? AND status = ?`,
        [
          ctx.statuses.toTracker(kind, to),
          ctx.clock.now().toISOString(),
          ref,
          ctx.statuses.toTracker(kind, expectedFrom),
        ],
      )
      if (n === 0) throw new StatusConflict(expectedFrom, await get(ref))
      return get(ref)
    },
    // Halfway between the anchor and its neighbour on that side, past it when there is none.
    async rank(ref, place) {
      const anchorRef = 'before' in place ? place.before : place.after
      for (const r of [ref, anchorRef])
        if ((await get(r)).kind !== 'item') throw new NotFound(`${r} is not an item`)
      if (ref === anchorRef) return
      const before = 'before' in place
      await transaction(async (conn) => {
        // Every item's rank, locked, so two moves at once do not land on the same spot.
        await conn.query("SELECT `rank` FROM work_unit WHERE kind = 'item' FOR UPDATE")
        const anchor = Number(
          (await first('SELECT `rank` FROM work_unit WHERE ref = ?', [anchorRef], conn))?.['rank'],
        )
        const neighbour = (
          await first(
            `SELECT ${before ? 'MAX' : 'MIN'}(\`rank\`) AS r FROM work_unit
             WHERE kind = 'item' AND ref <> ? AND \`rank\` ${before ? '<' : '>'} ?`,
            [ref, anchor],
            conn,
          )
        )?.['r']
        const rank =
          neighbour === null || neighbour === undefined
            ? anchor + (before ? -1 : 1)
            : (anchor + Number(neighbour)) / 2
        await changed('UPDATE work_unit SET `rank` = ? WHERE ref = ?', [rank, ref], conn)
      })
    },
    async updateItem(ref, expectedVersion, patch) {
      await get(ref)
      const n = /^\d+$/.test(expectedVersion)
        ? await changed(
            `UPDATE work_unit SET title = COALESCE(?, title), body = COALESCE(?, body),
               updated_at = ?, version = version + 1
             WHERE ref = ? AND version = ?`,
            [
              patch.title ?? null,
              patch.body ?? null,
              ctx.clock.now().toISOString(),
              ref,
              Number(expectedVersion),
            ],
          )
        : 0
      if (n === 0) throw new EditConflict(await get(ref))
      return get(ref)
    },
    async deleteTask(ref) {
      if ((await get(ref)).kind !== 'task') throw new NotFound(`${ref} is not a task`)
      await remove([ref])
    },
    async deleteItem(ref) {
      if ((await get(ref)).kind !== 'item') throw new NotFound(`${ref} is not an item`)
      const tasks = (await rows('SELECT ref FROM work_unit WHERE parent = ?', [ref])).map((r) =>
        String(r['ref']),
      )
      await remove([ref, ...tasks])
    },
    addLabel: (ref, label) => setLabel(ref, label, true),
    removeLabel: (ref, label) => setLabel(ref, label, false),
    async comments(target) {
      await get(target)
      return (await rows('SELECT * FROM comment WHERE target = ? ORDER BY id', [target])).map(
        toComment,
      )
    },
    async addComment(comment) {
      await get(comment.target)
      const [added] = await pool.query<mysql.ResultSetHeader>(
        `INSERT INTO comment (target, author, author_name, kind, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          comment.target,
          comment.author,
          comment.authorName ?? null,
          comment.kind,
          comment.body,
          ctx.clock.now().toISOString(),
        ],
      )
      return toComment((await first('SELECT * FROM comment WHERE id = ?', [added.insertId])) as Row)
    },
    async attachments(target) {
      await get(target)
      return (
        await rows(`SELECT ${ATTACHMENT_COLUMNS} FROM attachment WHERE target = ? ORDER BY id`, [
          target,
        ])
      ).map(toAttachment)
    },
    async addAttachment(target, attachment) {
      await get(target)
      const [added] = await pool.query<mysql.ResultSetHeader>(
        `INSERT INTO attachment (target, filename, mime_type, size, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          target,
          attachment.filename,
          attachment.mimeType,
          attachment.data.byteLength,
          Buffer.from(attachment.data),
          ctx.clock.now().toISOString(),
        ],
      )
      return toAttachment(
        (await first(`SELECT ${ATTACHMENT_COLUMNS} FROM attachment WHERE id = ?`, [
          added.insertId,
        ])) as Row,
      )
    },
    async readAttachment(target, id) {
      const row = isId(id)
        ? await first(
            `SELECT ${ATTACHMENT_COLUMNS}, data FROM attachment WHERE target = ? AND id = ?`,
            [target, id],
          )
        : undefined
      if (row === undefined) throw new NotFound(`${target} has no attachment ${id}`)
      return { attachment: toAttachment(row), data: new Uint8Array(row['data'] as Buffer) }
    },
    async deleteComment(target, id) {
      const n = isId(id)
        ? await changed('DELETE FROM comment WHERE target = ? AND id = ?', [target, id])
        : 0
      if (n === 0) throw new NotFound(`${target} has no comment ${id}`)
    },
    async deleteAttachment(target, id) {
      const n = isId(id)
        ? await changed('DELETE FROM attachment WHERE target = ? AND id = ?', [target, id])
        : 0
      if (n === 0) throw new NotFound(`${target} has no attachment ${id}`)
    },
    // No assignees here, so one engine takes everyone's items and keeps the one heartbeat.
    async readHeartbeats() {
      const row = await first('SELECT engine_id, last_seen FROM tracker_heartbeat')
      return row === undefined
        ? []
        : [{ engineId: String(row['engine_id']), lastSeen: String(row['last_seen']) }]
    },
    async writeHeartbeat(beat) {
      if (beat === undefined) await changed('DELETE FROM tracker_heartbeat')
      else
        await changed(
          `INSERT INTO tracker_heartbeat (one, engine_id, last_seen) VALUES (1, ?, ?) AS beat
           ON DUPLICATE KEY UPDATE engine_id = beat.engine_id, last_seen = beat.last_seen`,
          [beat.engineId, beat.lastSeen],
        )
    },
  }
}
