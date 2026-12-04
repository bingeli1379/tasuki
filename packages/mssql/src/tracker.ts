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
import type sql from 'mssql'
import { run, transaction, type Row } from './database'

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
    labels: JSON.parse(String(row['labels'])) as string[],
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
const BY_RANK = 'ORDER BY CASE WHEN [rank] IS NULL THEN 1 ELSE 0 END, [rank], seq'

// Status is stored as the tracker key from the mapping, the same way Jira holds its own status.
// Engines on other machines write the same rows, so a compare-and-set is one statement and a
// read-modify-write locks its row first.
export function createMssqlTracker(
  ctx: PluginContext,
  pool: sql.ConnectionPool,
  schema: string,
  refPrefix: string,
): TrackerPort {
  const s = schema
  const rows = async (text: string, params: Row = {}): Promise<Row[]> =>
    (await run(pool, text, params)).recordset
  const first = async (text: string, params: Row = {}): Promise<Row | undefined> =>
    (await rows(text, params))[0]
  const changed = async (text: string, params: Row = {}): Promise<number> =>
    (await run(pool, text, params)).rowsAffected.reduce((a, b) => a + b, 0)

  async function get(ref: string): Promise<WorkUnit> {
    const row = await first(`SELECT * FROM ${s}.work_unit WHERE ref = @ref`, { ref })
    if (row === undefined) throw new NotFound(`${ref} does not exist`)
    return toWorkUnit(ctx, row)
  }

  // Moved to the end when already there, as postgres's array_append(array_remove(...)).
  async function setLabel(ref: string, label: string, on: boolean): Promise<WorkUnit> {
    await transaction(pool, async (t) => {
      const row = (
        await run(t, `SELECT labels FROM ${s}.work_unit WITH (UPDLOCK, ROWLOCK) WHERE ref = @ref`, {
          ref,
        })
      ).recordset[0]
      if (row === undefined) throw new NotFound(`${ref} does not exist`)
      const labels = (JSON.parse(String(row['labels'])) as string[]).filter((l) => l !== label)
      await run(t, `UPDATE ${s}.work_unit SET labels = @labels WHERE ref = @ref`, {
        labels: JSON.stringify(on ? [...labels, label] : labels),
        ref,
      })
    })
    return get(ref)
  }

  // A sequence never hands a number out twice, so a deleted unit's ref is not reused.
  async function nextRef(): Promise<string> {
    const row = await first(`SELECT NEXT VALUE FOR ${s}.work_unit_number AS n`)
    return `${refPrefix}-${String(row?.['n'])}`
  }

  // Removes the units with what hangs off them, in one transaction.
  async function remove(units: string[]): Promise<void> {
    const refs = { refs: JSON.stringify(units) }
    const listed = 'IN (SELECT value FROM OPENJSON(@refs))'
    await transaction(pool, async (t) => {
      await run(t, `DELETE FROM ${s}.dependency WHERE task ${listed} OR blocked_by ${listed}`, refs)
      await run(t, `DELETE FROM ${s}.comment WHERE target ${listed}`, refs)
      await run(t, `DELETE FROM ${s}.attachment WHERE target ${listed}`, refs)
      // Tasks first: they point at their item.
      await run(t, `DELETE FROM ${s}.work_unit WHERE ref ${listed} AND kind = 'task'`, refs)
      await run(t, `DELETE FROM ${s}.work_unit WHERE ref ${listed}`, refs)
    })
  }

  return {
    async list(kind, statuses) {
      if (statuses.length === 0) return []
      const keys = statuses.map((st) => ctx.statuses.toTracker(kind, st))
      return (
        await rows(
          `SELECT * FROM ${s}.work_unit
           WHERE kind = @kind AND status IN (SELECT value FROM OPENJSON(@keys)) ${BY_RANK}`,
          { kind, keys: JSON.stringify(keys) },
        )
      ).map((r) => toWorkUnit(ctx, r))
    },
    get,
    async children(item) {
      await get(item)
      return (
        await rows(`SELECT * FROM ${s}.work_unit WHERE parent = @item ORDER BY seq`, { item })
      ).map((r) => toWorkUnit(ctx, r))
    },
    async dependencies(item) {
      await get(item)
      return (
        await rows(
          `SELECT d.task, d.blocked_by FROM ${s}.dependency d JOIN ${s}.work_unit t ON t.ref = d.task
           WHERE t.parent = @item ORDER BY t.seq, d.blocked_by`,
          { item },
        )
      ).map((r) => ({ task: String(r['task']), blockedBy: String(r['blocked_by']) }))
    },
    async createItem(item) {
      const now = ctx.clock.now().toISOString()
      const ref = await nextRef()
      await changed(
        `INSERT INTO ${s}.work_unit (ref, kind, title, body, status, created_at, updated_at, [rank])
         SELECT @ref, 'item', @title, @body, @status, @now, @now, COALESCE(MAX([rank]), 0) + 1
         FROM ${s}.work_unit WHERE kind = 'item'`,
        {
          ref,
          title: item.title,
          body: item.body,
          status: ctx.statuses.toTracker('item', item.status),
          now,
        },
      )
      return get(ref)
    },
    async createTask(item, task) {
      if ((await get(item)).kind !== 'item') throw new NotFound(`${item} is not an item`)
      const siblings = new Set(
        (await rows(`SELECT ref FROM ${s}.work_unit WHERE parent = @item`, { item })).map((r) =>
          String(r['ref']),
        ),
      )
      const foreign = task.blockedBy.filter((ref) => !siblings.has(ref))
      if (foreign.length > 0)
        throw new InvalidInput(`${foreign.join(', ')} is not a task of ${item}`)
      const now = ctx.clock.now().toISOString()
      const ref = await nextRef()
      await changed(
        `INSERT INTO ${s}.work_unit (ref, kind, parent, title, body, status, origin, created_at, updated_at)
         VALUES (@ref, 'task', @item, @title, @body, @status, @origin, @now, @now)`,
        {
          ref,
          item,
          title: task.title,
          body: task.body,
          status: ctx.statuses.toTracker('task', task.status),
          origin: task.origin,
          now,
        },
      )
      for (const blocker of task.blockedBy)
        await changed(`INSERT INTO ${s}.dependency (task, blocked_by) VALUES (@ref, @blocker)`, {
          ref,
          blocker,
        })
      return get(ref)
    },
    async transition(ref, expectedFrom, to) {
      const kind = (await get(ref)).kind
      const n = await changed(
        `UPDATE ${s}.work_unit SET status = @to, updated_at = @now, version = version + 1
         WHERE ref = @ref AND status = @from`,
        {
          to: ctx.statuses.toTracker(kind, to),
          now: ctx.clock.now().toISOString(),
          ref,
          from: ctx.statuses.toTracker(kind, expectedFrom),
        },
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
      await changed(
        `UPDATE ${s}.work_unit SET [rank] = (
           SELECT CASE WHEN n.r IS NULL THEN a.[rank] ${before ? '- 1' : '+ 1'}
             ELSE (a.[rank] + n.r) / 2 END
           FROM (SELECT [rank] FROM ${s}.work_unit WHERE ref = @anchor) a
           CROSS APPLY (
             SELECT ${before ? 'MAX' : 'MIN'}(w.[rank]) AS r FROM ${s}.work_unit w
             WHERE w.kind = 'item' AND w.ref <> @ref AND w.[rank] ${before ? '<' : '>'} a.[rank]) n)
         WHERE ref = @ref`,
        { ref, anchor: anchorRef },
      )
    },
    async updateItem(ref, expectedVersion, patch) {
      await get(ref)
      const n = /^\d+$/.test(expectedVersion)
        ? await changed(
            `UPDATE ${s}.work_unit SET title = COALESCE(@title, title), body = COALESCE(@body, body),
               updated_at = @now, version = version + 1
             WHERE ref = @ref AND version = @version`,
            {
              title: patch.title ?? null,
              body: patch.body ?? null,
              now: ctx.clock.now().toISOString(),
              ref,
              version: Number(expectedVersion),
            },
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
      const tasks = (await rows(`SELECT ref FROM ${s}.work_unit WHERE parent = @ref`, { ref })).map(
        (r) => String(r['ref']),
      )
      await remove([ref, ...tasks])
    },
    addLabel: (ref, label) => setLabel(ref, label, true),
    removeLabel: (ref, label) => setLabel(ref, label, false),
    async comments(target) {
      await get(target)
      return (
        await rows(`SELECT * FROM ${s}.comment WHERE target = @target ORDER BY id`, { target })
      ).map(toComment)
    },
    async addComment(comment) {
      await get(comment.target)
      const row = await first(
        `INSERT INTO ${s}.comment (target, author, author_name, kind, body, created_at)
         OUTPUT INSERTED.*
         VALUES (@target, @author, @authorName, @kind, @body, @now)`,
        {
          target: comment.target,
          author: comment.author,
          authorName: comment.authorName ?? null,
          kind: comment.kind,
          body: comment.body,
          now: ctx.clock.now().toISOString(),
        },
      )
      return toComment(row as Row)
    },
    async attachments(target) {
      await get(target)
      return (
        await rows(
          `SELECT ${ATTACHMENT_COLUMNS} FROM ${s}.attachment WHERE target = @target ORDER BY id`,
          { target },
        )
      ).map(toAttachment)
    },
    async addAttachment(target, attachment) {
      await get(target)
      const row = await first(
        `INSERT INTO ${s}.attachment (target, filename, mime_type, size, data, created_at)
         OUTPUT ${ATTACHMENT_COLUMNS.split(', ')
           .map((c) => `INSERTED.${c}`)
           .join(', ')}
         VALUES (@target, @filename, @mimeType, @size, @data, @now)`,
        {
          target,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.data.byteLength,
          data: Buffer.from(attachment.data),
          now: ctx.clock.now().toISOString(),
        },
      )
      return toAttachment(row as Row)
    },
    async readAttachment(target, id) {
      const row = isId(id)
        ? await first(
            `SELECT ${ATTACHMENT_COLUMNS}, data FROM ${s}.attachment WHERE target = @target AND id = @id`,
            { target, id },
          )
        : undefined
      if (row === undefined) throw new NotFound(`${target} has no attachment ${id}`)
      return { attachment: toAttachment(row), data: new Uint8Array(row['data'] as Buffer) }
    },
    async deleteComment(target, id) {
      const n = isId(id)
        ? await changed(`DELETE FROM ${s}.comment WHERE target = @target AND id = @id`, {
            target,
            id,
          })
        : 0
      if (n === 0) throw new NotFound(`${target} has no comment ${id}`)
    },
    async deleteAttachment(target, id) {
      const n = isId(id)
        ? await changed(`DELETE FROM ${s}.attachment WHERE target = @target AND id = @id`, {
            target,
            id,
          })
        : 0
      if (n === 0) throw new NotFound(`${target} has no attachment ${id}`)
    },
    // No assignees here, so one engine takes everyone's items and keeps the one heartbeat.
    async readHeartbeats() {
      const row = await first(`SELECT engine_id, last_seen FROM ${s}.tracker_heartbeat`)
      return row === undefined
        ? []
        : [{ engineId: String(row['engine_id']), lastSeen: String(row['last_seen']) }]
    },
    async writeHeartbeat(beat) {
      if (beat === undefined) await changed(`DELETE FROM ${s}.tracker_heartbeat`)
      else
        await changed(
          `MERGE ${s}.tracker_heartbeat WITH (HOLDLOCK) AS h USING (SELECT 1 AS one) AS b ON h.one = b.one
           WHEN MATCHED THEN UPDATE SET engine_id = @engineId, last_seen = @lastSeen
           WHEN NOT MATCHED THEN INSERT (one, engine_id, last_seen) VALUES (1, @engineId, @lastSeen);`,
          { engineId: beat.engineId, lastSeen: beat.lastSeen },
        )
    },
  }
}
