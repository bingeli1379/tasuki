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
import { Binary, type Document } from 'mongodb'
import { next, transaction, type ByNumber, type ByString, type Mongo } from './database'

function toWorkUnit(ctx: PluginContext, d: Document): WorkUnit {
  const kind = d['kind'] as Kind
  const key = String(d['status'])
  return {
    ref: String(d['_id']),
    kind,
    ...(typeof d['parent'] === 'string' ? { parent: d['parent'] } : {}),
    title: String(d['title']),
    body: String(d['body']),
    status: ctx.statuses.fromTracker(kind, key) ?? key,
    labels: d['labels'] as string[],
    ...(typeof d['origin'] === 'string' ? { origin: d['origin'] as Origin } : {}),
    version: String(d['version']),
  }
}

function toComment(d: Document): Comment {
  return {
    id: String(d['_id']),
    target: String(d['target']),
    author: d['author'] as CommentAuthor,
    ...(typeof d['authorName'] === 'string' ? { authorName: d['authorName'] } : {}),
    kind: d['kind'] as CommentKind,
    body: String(d['body']),
    createdAt: String(d['createdAt']),
  }
}

function toAttachment(d: Document): Attachment {
  return {
    id: String(d['_id']),
    target: String(d['target']),
    filename: String(d['filename']),
    mimeType: String(d['mimeType']),
    size: Number(d['size']),
    createdAt: String(d['createdAt']),
  }
}

// Comment and attachment ids are counter numbers: one that is not a number names nothing.
const asId = (id: string): number | undefined => (/^\d+$/.test(id) ? Number(id) : undefined)

// What the tracker needs to hold, made where missing; each call is a no-op once they are there.
export async function trackerIndexes({ db }: Mongo): Promise<void> {
  await db.collection('work_units').createIndex({ parent: 1, seq: 1 })
  await db.collection('work_units').createIndex({ kind: 1, status: 1 })
  await db.collection('comments').createIndex({ target: 1, _id: 1 })
  await db.collection('attachments').createIndex({ target: 1, _id: 1 })
  await db.collection('dependencies').createIndex({ task: 1, blockedBy: 1 }, { unique: true })
}

// Tasks have no rank, and are listed apart from items, so rank then seq orders either.
const BY_RANK = { rank: 1, seq: 1 } as const

// Status is stored as the tracker key from the mapping, the same way Jira holds its own status.
// Every compare-and-set is one filtered write: engines on other machines write the same documents.
export function createMongoTracker(
  ctx: PluginContext,
  mongo: Mongo,
  refPrefix: string,
): TrackerPort {
  const { client, db } = mongo
  const units = db.collection<ByString>('work_units')
  const comments = db.collection<ByNumber>('comments')
  const attachments = db.collection<ByNumber>('attachments')
  const dependencies = db.collection<Document>('dependencies')
  const heartbeat = db.collection<ByString>('tracker_heartbeat')
  const now = () => ctx.clock.now().toISOString()
  const withoutData = { projection: { data: 0 } }

  async function get(ref: string): Promise<WorkUnit> {
    const d = await units.findOne({ _id: ref })
    if (d === null) throw new NotFound(`${ref} does not exist`)
    return toWorkUnit(ctx, d)
  }

  // Moved to the end when already there, as postgres's array_append(array_remove(...)).
  async function setLabel(ref: string, label: string, on: boolean): Promise<WorkUnit> {
    const without = { $filter: { input: '$labels', cond: { $ne: ['$$this', label] } } }
    const d = await units.findOneAndUpdate(
      { _id: ref },
      [{ $set: { labels: on ? { $concatArrays: [without, [label]] } : without } }],
      { returnDocument: 'after' },
    )
    if (d === null) throw new NotFound(`${ref} does not exist`)
    return toWorkUnit(ctx, d)
  }

  // A counter never hands a number out twice, so a deleted unit's ref is not reused.
  const nextRef = async () => `${refPrefix}-${await next(db, 'ref')}`

  // Removes the units with what hangs off them, in one transaction.
  async function remove(refs: string[]): Promise<void> {
    await transaction(client, async (session) => {
      await dependencies.deleteMany(
        { $or: [{ task: { $in: refs } }, { blockedBy: { $in: refs } }] },
        { session },
      )
      await comments.deleteMany({ target: { $in: refs } }, { session })
      await attachments.deleteMany({ target: { $in: refs } }, { session })
      await units.deleteMany({ _id: { $in: refs } }, { session })
    })
  }

  return {
    async list(kind, statuses) {
      const keys = statuses.map((s) => ctx.statuses.toTracker(kind, s))
      return (
        await units
          .find({ kind, status: { $in: keys } })
          .sort(BY_RANK)
          .toArray()
      ).map((d) => toWorkUnit(ctx, d))
    },
    get,
    async children(item) {
      await get(item)
      return (await units.find({ parent: item }).sort({ seq: 1 }).toArray()).map((d) =>
        toWorkUnit(ctx, d),
      )
    },
    async dependencies(item) {
      await get(item)
      const tasks = await units.find({ parent: item }).sort({ seq: 1 }).toArray()
      const order = new Map(tasks.map((t, i) => [String(t['_id']), i]))
      return (await dependencies.find({ task: { $in: [...order.keys()] } }).toArray())
        .map((d) => ({ task: String(d['task']), blockedBy: String(d['blockedBy']) }))
        .sort(
          (a, b) =>
            (order.get(a.task) ?? 0) - (order.get(b.task) ?? 0) ||
            (a.blockedBy < b.blockedBy ? -1 : a.blockedBy > b.blockedBy ? 1 : 0),
        )
    },
    async createItem(item) {
      const ref = await nextRef()
      const last = await units.findOne({ kind: 'item' }, { sort: { rank: -1 } })
      const at = now()
      await units.insertOne({
        _id: ref,
        seq: await next(db, 'work_unit'),
        kind: 'item',
        parent: null,
        title: item.title,
        body: item.body,
        status: ctx.statuses.toTracker('item', item.status),
        labels: [],
        origin: null,
        version: 1,
        rank: Number(last?.['rank'] ?? 0) + 1,
        createdAt: at,
        updatedAt: at,
      })
      return get(ref)
    },
    async createTask(item, task) {
      if ((await get(item)).kind !== 'item') throw new NotFound(`${item} is not an item`)
      const siblings = new Set(
        (await units.find({ parent: item }).toArray()).map((d) => String(d['_id'])),
      )
      const foreign = task.blockedBy.filter((ref) => !siblings.has(ref))
      if (foreign.length > 0)
        throw new InvalidInput(`${foreign.join(', ')} is not a task of ${item}`)
      const ref = await nextRef()
      const at = now()
      await units.insertOne({
        _id: ref,
        seq: await next(db, 'work_unit'),
        kind: 'task',
        parent: item,
        title: task.title,
        body: task.body,
        status: ctx.statuses.toTracker('task', task.status),
        labels: [],
        origin: task.origin,
        version: 1,
        rank: null,
        createdAt: at,
        updatedAt: at,
      })
      if (task.blockedBy.length > 0)
        await dependencies.insertMany(task.blockedBy.map((blockedBy) => ({ task: ref, blockedBy })))
      return get(ref)
    },
    async transition(ref, expectedFrom, to) {
      const kind = (await get(ref)).kind
      const d = await units.findOneAndUpdate(
        { _id: ref, status: ctx.statuses.toTracker(kind, expectedFrom) },
        {
          $set: { status: ctx.statuses.toTracker(kind, to), updatedAt: now() },
          $inc: { version: 1 },
        },
        { returnDocument: 'after' },
      )
      if (d === null) throw new StatusConflict(expectedFrom, await get(ref))
      return toWorkUnit(ctx, d)
    },
    // Halfway between the anchor and its neighbour on that side, past it when there is none.
    async rank(ref, place) {
      const anchorRef = 'before' in place ? place.before : place.after
      for (const r of [ref, anchorRef])
        if ((await get(r)).kind !== 'item') throw new NotFound(`${r} is not an item`)
      if (ref === anchorRef) return
      const before = 'before' in place
      await transaction(client, async (session) => {
        const anchor = Number((await units.findOne({ _id: anchorRef }, { session }))?.['rank'])
        const neighbour = await units.findOne(
          { kind: 'item', _id: { $ne: ref }, rank: before ? { $lt: anchor } : { $gt: anchor } },
          { sort: { rank: before ? -1 : 1 }, session },
        )
        const rank =
          neighbour === null ? anchor + (before ? -1 : 1) : (anchor + Number(neighbour['rank'])) / 2
        await units.updateOne({ _id: ref }, { $set: { rank } }, { session })
      })
    },
    async updateItem(ref, expectedVersion, patch) {
      await get(ref)
      const version = /^\d+$/.test(expectedVersion) ? Number(expectedVersion) : undefined
      const set: Document = { updatedAt: now() }
      if (patch.title !== undefined) set['title'] = patch.title
      if (patch.body !== undefined) set['body'] = patch.body
      const d =
        version === undefined
          ? null
          : await units.findOneAndUpdate(
              { _id: ref, version },
              { $set: set, $inc: { version: 1 } },
              { returnDocument: 'after' },
            )
      if (d === null) throw new EditConflict(await get(ref))
      return toWorkUnit(ctx, d)
    },
    async deleteTask(ref) {
      if ((await get(ref)).kind !== 'task') throw new NotFound(`${ref} is not a task`)
      await remove([ref])
    },
    async deleteItem(ref) {
      if ((await get(ref)).kind !== 'item') throw new NotFound(`${ref} is not an item`)
      const tasks = (await units.find({ parent: ref }).toArray()).map((d) => String(d['_id']))
      await remove([ref, ...tasks])
    },
    addLabel: (ref, label) => setLabel(ref, label, true),
    removeLabel: (ref, label) => setLabel(ref, label, false),
    async comments(target) {
      await get(target)
      return (await comments.find({ target }).sort({ _id: 1 }).toArray()).map(toComment)
    },
    async addComment(comment) {
      await get(comment.target)
      const d = {
        _id: await next(db, 'comment'),
        target: comment.target,
        author: comment.author,
        authorName: comment.authorName ?? null,
        kind: comment.kind,
        body: comment.body,
        createdAt: now(),
      }
      await comments.insertOne(d)
      return toComment(d)
    },
    async attachments(target) {
      await get(target)
      return (await attachments.find({ target }, withoutData).sort({ _id: 1 }).toArray()).map(
        toAttachment,
      )
    },
    async addAttachment(target, attachment) {
      await get(target)
      const d = {
        _id: await next(db, 'attachment'),
        target,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        size: attachment.data.byteLength,
        data: new Binary(attachment.data),
        createdAt: now(),
      }
      await attachments.insertOne(d)
      return toAttachment(d)
    },
    async readAttachment(target, id) {
      const n = asId(id)
      const d = n === undefined ? null : await attachments.findOne({ _id: n, target })
      if (d === null) throw new NotFound(`${target} has no attachment ${id}`)
      return { attachment: toAttachment(d), data: new Uint8Array((d['data'] as Binary).buffer) }
    },
    async deleteComment(target, id) {
      const n = asId(id)
      const { deletedCount } =
        n === undefined ? { deletedCount: 0 } : await comments.deleteOne({ _id: n, target })
      if (deletedCount === 0) throw new NotFound(`${target} has no comment ${id}`)
    },
    async deleteAttachment(target, id) {
      const n = asId(id)
      const { deletedCount } =
        n === undefined ? { deletedCount: 0 } : await attachments.deleteOne({ _id: n, target })
      if (deletedCount === 0) throw new NotFound(`${target} has no attachment ${id}`)
    },
    // No assignees here, so one engine takes everyone's items and keeps the one heartbeat.
    async readHeartbeats() {
      const d = await heartbeat.findOne({ _id: 'one' })
      return d === null
        ? []
        : [{ engineId: String(d['engineId']), lastSeen: String(d['lastSeen']) }]
    },
    async writeHeartbeat(beat) {
      if (beat === undefined) await heartbeat.deleteOne({ _id: 'one' })
      else
        await heartbeat.replaceOne(
          { _id: 'one' },
          { engineId: beat.engineId, lastSeen: beat.lastSeen },
          { upsert: true },
        )
    },
  }
}
