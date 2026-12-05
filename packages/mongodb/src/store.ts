import {
  InvalidInput,
  NotFound,
  RunConflict,
  SettingsConflict,
  type Access,
  type Account,
  type ApiToken,
  type CancelMode,
  type CancelReason,
  type Clock,
  type Outcome,
  type Run,
  type SettingsVersion,
  type StorePort,
  type Verdict,
} from '@tasuki/core'
import type { Document } from 'mongodb'
import { randomUUID } from 'node:crypto'
import { isDuplicate, next, transaction, type ByString, type Mongo } from './database'

// Fields left unset are stored as null, so a filter on null matches them exactly.
const optional = <K extends string>(key: K, value: unknown): Partial<Record<K, string>> =>
  typeof value === 'string' ? ({ [key]: value } as Record<K, string>) : {}

function toRun(d: Document): Run {
  return {
    id: String(d['_id']),
    target: String(d['target']),
    item: String(d['item']),
    rule: String(d['rule']),
    agent: String(d['agent']),
    attempt: Number(d['attempt']),
    ...optional('from', d['from']),
    ...optional('to', d['to']),
    ...optional('sessionId', d['sessionId']),
    ...(typeof d['processHost'] === 'string' && typeof d['processPid'] === 'number'
      ? { process: { host: d['processHost'], pid: d['processPid'] } }
      : {}),
    workspace: String(d['workspace']),
    state: d['state'] as Run['state'],
    ...(optional('outcome', d['outcome']) as { outcome?: Outcome }),
    ...(optional('verdict', d['verdict']) as { verdict?: Verdict }),
    ...optional('summary', d['summary']),
    produced: { questions: Number(d['producedQuestions']), tasks: Number(d['producedTasks']) },
    ...(typeof d['denials'] === 'string'
      ? { denials: JSON.parse(d['denials']) as NonNullable<Run['denials']> }
      : {}),
    ...optional('cancelRequestedAt', d['cancelRequestedAt']),
    ...(optional('cancelMode', d['cancelMode']) as { cancelMode?: CancelMode }),
    ...(optional('cancelRequestedBy', d['cancelRequestedBy']) as {
      cancelRequestedBy?: CancelReason
    }),
    leaseUntil: String(d['leaseUntil']),
    startedAt: String(d['startedAt']),
    lastActivityAt: String(d['lastActivityAt']),
    ...optional('finishedAt', d['finishedAt']),
  }
}

function toAccount(d: Document): Account {
  return {
    userId: String(d['_id']),
    username: String(d['username']),
    displayName: String(d['displayName']),
    access: d['access'] as Access,
    disabled: d['disabledAt'] !== null,
    createdAt: String(d['createdAt']),
    ...(typeof d['externalId'] === 'string' ? { externalId: d['externalId'] } : {}),
  }
}

function toApiToken(d: Document): ApiToken {
  return {
    id: String(d['_id']),
    userId: String(d['userId']),
    name: String(d['name']),
    ...optional('expiresAt', d['expiresAt']),
    createdAt: String(d['createdAt']),
  }
}

function toSettings(d: Document): SettingsVersion {
  return {
    version: Number(d['version']),
    value: JSON.parse(String(d['value'])),
    savedBy: String(d['savedBy']),
    savedAt: String(d['savedAt']),
  }
}

// What the store needs to hold, made where missing; each call is a no-op once they are there.
export async function storeIndexes({ db }: Mongo): Promise<void> {
  // invariant 1: at most one live Run per target
  await db
    .collection('runs')
    .createIndex(
      { target: 1 },
      { name: 'one_live_run', unique: true, partialFilterExpression: { state: 'running' } },
    )
  await db.collection('runs').createIndex({ target: 1, startedAt: -1, seq: -1 })
  await db.collection('accounts').createIndex({ username: 1 }, { unique: true })
  await db
    .collection('accounts')
    .createIndex(
      { externalId: 1 },
      { unique: true, partialFilterExpression: { externalId: { $type: 'string' } } },
    )
  await db.collection('api_tokens').createIndex({ tokenHash: 1 }, { unique: true })
  await db.collection('api_tokens').createIndex({ userId: 1, seq: 1 })
  await db.collection('settings').createIndex({ doc: 1, version: -1 }, { unique: true })
}

const NEWEST_FIRST = { startedAt: -1, seq: -1 } as const

// Documents are keyed by the store's own ids. Every compare-and-set is one filtered write:
// engines on other machines write the same documents.
export function createMongoStore(mongo: Mongo, clock: Clock): StorePort {
  const { client, db } = mongo
  const runs = db.collection<ByString>('runs')
  const engine = db.collection<ByString>('engine_state')
  const accounts = db.collection<ByString>('accounts')
  const sessions = db.collection<ByString>('sessions')
  const tokens = db.collection<ByString>('api_tokens')
  const statuses = db.collection<ByString>('unit_status')
  const links = db.collection<ByString>('source_links')
  const settings = db.collection<Document>('settings')
  const later = (seconds: number): string =>
    new Date(clock.now().getTime() + seconds * 1000).toISOString()

  async function get(id: string): Promise<Run> {
    const d = await runs.findOne({ _id: id })
    if (d === null) throw new NotFound(`Run ${id} does not exist`)
    return toRun(d)
  }

  async function account(userId: string): Promise<Account | undefined> {
    const d = await accounts.findOne({ _id: userId })
    return d === null ? undefined : toAccount(d)
  }

  return {
    async createRun(run) {
      const now = clock.now().toISOString()
      const id = randomUUID()
      try {
        await runs.insertOne({
          _id: id,
          seq: await next(db, 'run'),
          target: run.target,
          item: run.item,
          rule: run.rule,
          agent: run.agent,
          attempt: run.attempt,
          from: run.from ?? null,
          to: null,
          workspace: run.workspace,
          state: 'running',
          outcome: null,
          verdict: null,
          summary: null,
          leaseUntil: later(run.leaseSeconds),
          startedAt: now,
          lastActivityAt: now,
          finishedAt: null,
          producedQuestions: 0,
          producedTasks: 0,
          cancelRequestedAt: null,
          cancelMode: null,
          cancelRequestedBy: null,
          sessionId: null,
          denials: null,
          processHost: null,
          processPid: null,
        })
      } catch (e) {
        if (isDuplicate(e)) throw new RunConflict(`${run.target} already has a live Run`)
        throw e
      }
      return get(id)
    },
    getRun: get,
    async renewLease(id, leaseSeconds) {
      await runs.updateOne(
        { _id: id, state: 'running' },
        { $set: { leaseUntil: later(leaseSeconds) } },
      )
    },
    async touch(id) {
      await runs.updateOne(
        { _id: id, state: 'running' },
        { $set: { lastActivityAt: clock.now().toISOString() } },
      )
    },
    async recordSession(id, sessionId) {
      await runs.updateOne({ _id: id }, { $set: { sessionId } })
    },
    async recordProcess(id, host, pid) {
      await runs.updateOne({ _id: id }, { $set: { processHost: host, processPid: pid } })
    },
    async recordDenials(id, denials) {
      await runs.updateOne({ _id: id }, { $set: { denials: JSON.stringify(denials) } })
    },
    async report(id, verdict, summary) {
      const { matchedCount } = await runs.updateOne(
        { _id: id, state: 'running', verdict: null },
        { $set: { verdict, summary } },
      )
      if (matchedCount === 0) {
        const run = await get(id)
        throw new InvalidInput(
          run.state === 'finished' ? 'this Run is over' : 'the result was already reported',
        )
      }
    },
    async bumpProduced(id, key) {
      await runs.updateOne(
        { _id: id },
        { $inc: { [key === 'questions' ? 'producedQuestions' : 'producedTasks']: 1 } },
      )
    },
    async finishRun(id, outcome, to) {
      await runs.updateOne(
        { _id: id, state: 'running' },
        {
          $set: {
            state: 'finished',
            outcome,
            finishedAt: clock.now().toISOString(),
            to: to ?? null,
          },
        },
      )
    },
    // One $set stage reads the document as it was, so each field is worked out from before.
    async requestCancel(id, mode, by) {
      const hard = { $eq: ['$cancelMode', 'hard'] }
      await runs.updateOne({ _id: id, state: 'running' }, [
        {
          $set: {
            cancelRequestedAt: { $ifNull: ['$cancelRequestedAt', clock.now().toISOString()] },
            cancelRequestedBy: {
              $cond: [
                hard,
                '$cancelRequestedBy',
                mode === 'hard' ? by : { $ifNull: ['$cancelRequestedBy', by] },
              ],
            },
            cancelMode: { $cond: [hard, 'hard', mode] },
          },
        },
      ])
    },
    // Running is what gets written, so a new store starts paused (D114).
    async isPaused() {
      return (await engine.findOne({ _id: 'running' })) === null
    },
    async setPaused(paused) {
      if (paused) await engine.deleteOne({ _id: 'running' })
      else await engine.updateOne({ _id: 'running' }, { $set: { value: 'true' } }, { upsert: true })
    },
    async liveRuns() {
      return (await runs.find({ state: 'running' }).sort(NEWEST_FIRST).toArray()).map(toRun)
    },
    async runsFor(target) {
      return (await runs.find({ target }).sort(NEWEST_FIRST).toArray()).map(toRun)
    },
    async latestRunsEndedIn(outcome) {
      return (
        await runs
          .aggregate([
            { $sort: { target: 1, ...NEWEST_FIRST } },
            { $group: { _id: '$target', newest: { $first: '$$ROOT' } } },
            { $replaceWith: '$newest' },
            { $match: { outcome } },
            { $sort: NEWEST_FIRST },
          ])
          .toArray()
      ).map(toRun)
    },
    async latestSettings(doc) {
      const d = await settings.findOne({ doc }, { sort: { version: -1 } })
      return d === null ? undefined : toSettings(d)
    },
    async saveSettings(doc, expected, value, savedBy) {
      const latest = (await settings.findOne({ doc }, { sort: { version: -1 } }))?.['version']
      const conflict = () =>
        new SettingsConflict(`the ${doc} settings were saved by someone else meanwhile`)
      if ((latest === undefined ? undefined : Number(latest)) !== expected) throw conflict()
      const saved: SettingsVersion = {
        version: (expected ?? 0) + 1,
        value,
        savedBy,
        savedAt: clock.now().toISOString(),
      }
      try {
        // The JSON text as saved, so a document reads back exactly as it was written.
        await settings.insertOne({
          doc,
          version: saved.version,
          value: JSON.stringify(value),
          savedBy,
          savedAt: saved.savedAt,
        })
      } catch (e) {
        // Another save took this version between the read and the write.
        if (isDuplicate(e)) throw conflict()
        throw e
      }
      return saved
    },
    async settingsHistory(doc) {
      return (await settings.find({ doc }).sort({ version: -1 }).toArray()).map(toSettings)
    },
    async unitStatuses(refs) {
      if (refs.length === 0) return {}
      const found = await statuses.find({ _id: { $in: [...refs] } }).toArray()
      return Object.fromEntries(
        found.map((d) => [
          String(d['_id']),
          {
            status: String(d['status']),
            ...(typeof d['from'] === 'string' ? { from: d['from'] } : {}),
            ...(typeof d['at'] === 'string' ? { at: d['at'] } : {}),
          },
        ]),
      )
    },
    async sourceLinks() {
      return (await links.find({}).toArray()).map((d) => ({
        issue: String(d['_id']),
        ref: String(d['ref']),
        closed: d['closed'] === true,
        assignees: Array.isArray(d['assignees']) ? (d['assignees'] as string[]) : [],
        ...(typeof d['closing'] === 'string' ? { closing: d['closing'] } : {}),
      }))
    },
    async saveSourceLink(link) {
      await links.updateOne(
        { _id: link.issue },
        link.closing === undefined
          ? {
              $set: { ref: link.ref, closed: link.closed, assignees: [...link.assignees] },
              $unset: { closing: '' },
            }
          : {
              $set: {
                ref: link.ref,
                closed: link.closed,
                assignees: [...link.assignees],
                closing: link.closing,
              },
            },
        { upsert: true },
      )
    },
    // Each case is one write, so two engines setting the same ref cannot both win.
    async setUnitStatus(ref, expected, entry) {
      if (expected === undefined && entry === undefined)
        return (await statuses.findOne({ _id: ref })) === null
      const doc = (e: NonNullable<typeof entry>) => ({
        status: e.status,
        from: e.from ?? null,
        at: e.at ?? null,
      })
      if (expected === undefined)
        try {
          await statuses.insertOne({ _id: ref, ...doc(entry as NonNullable<typeof entry>) })
          return true
        } catch (e) {
          if (isDuplicate(e)) return false
          throw e
        }
      const held = { _id: ref, ...doc(expected) }
      if (entry === undefined) return (await statuses.deleteOne(held)).deletedCount === 1
      return (await statuses.updateOne(held, { $set: doc(entry) })).matchedCount === 1
    },
    async createAccount(a) {
      const userId = a.userId ?? randomUUID()
      try {
        await accounts.insertOne({
          _id: userId,
          seq: await next(db, 'account'),
          username: a.username,
          displayName: a.displayName,
          access: a.access,
          passwordHash: a.passwordHash ?? null,
          externalId: a.externalId ?? null,
          disabledAt: null,
          createdAt: clock.now().toISOString(),
        })
      } catch (e) {
        if (isDuplicate(e)) throw new InvalidInput(`the username ${a.username} is taken`)
        throw e
      }
      return (await account(userId)) as Account
    },
    getAccount: account,
    async findAccount(username) {
      const d = await accounts.findOne({ username })
      return d === null ? undefined : toAccount(d)
    },
    async findAccountByExternalId(externalId) {
      const d = await accounts.findOne({ externalId })
      return d === null ? undefined : toAccount(d)
    },
    async listAccounts() {
      return (await accounts.find().sort({ createdAt: 1, seq: 1 }).toArray()).map(toAccount)
    },
    async updateAccount(userId, change) {
      if ((await account(userId)) === undefined) throw new NotFound(`no account ${userId}`)
      const set: Document = {}
      if (change.displayName !== undefined) set['displayName'] = change.displayName
      if (change.access !== undefined) set['access'] = change.access
      if (change.externalId !== undefined) set['externalId'] = change.externalId
      try {
        if (Object.keys(set).length > 0) await accounts.updateOne({ _id: userId }, { $set: set })
      } catch (e) {
        if (isDuplicate(e))
          throw new InvalidInput(`another account is bound to ${change.externalId}`)
        throw e
      }
      if (change.disabled !== undefined)
        await accounts.updateOne({ _id: userId }, [
          {
            $set: {
              disabledAt: change.disabled
                ? { $ifNull: ['$disabledAt', clock.now().toISOString()] }
                : null,
            },
          },
        ])
      return (await account(userId)) as Account
    },
    async passwordHash(userId) {
      const hash = (await accounts.findOne({ _id: userId }))?.['passwordHash']
      return typeof hash === 'string' ? hash : undefined
    },
    async setPasswordHash(userId, hash) {
      await accounts.updateOne({ _id: userId }, { $set: { passwordHash: hash } })
    },
    async deleteAccount(userId) {
      await transaction(client, async (session) => {
        await sessions.deleteMany({ userId }, { session })
        await tokens.deleteMany({ userId }, { session })
        await accounts.deleteOne({ _id: userId }, { session })
      })
    },
    async createSession(tokenHash, s) {
      await sessions.insertOne({
        _id: tokenHash,
        userId: s.userId,
        ttl: s.ttl,
        expiresAt: s.expiresAt ?? null,
        createdAt: clock.now().toISOString(),
      })
    },
    async getSession(tokenHash) {
      const d = await sessions.findOne({ _id: tokenHash })
      if (d === null) return undefined
      return {
        userId: String(d['userId']),
        ttl: String(d['ttl']),
        ...optional('expiresAt', d['expiresAt']),
        createdAt: String(d['createdAt']),
      }
    },
    async deleteSession(tokenHash) {
      await sessions.deleteOne({ _id: tokenHash })
    },
    async createApiToken(tokenHash, token) {
      const d = {
        _id: randomUUID(),
        seq: await next(db, 'api_token'),
        userId: token.userId,
        name: token.name,
        tokenHash,
        expiresAt: token.expiresAt ?? null,
        createdAt: clock.now().toISOString(),
      }
      await tokens.insertOne(d)
      return toApiToken(d)
    },
    async apiTokenByHash(tokenHash) {
      const d = await tokens.findOne({ tokenHash })
      return d === null ? undefined : toApiToken(d)
    },
    async apiTokensOf(userId) {
      return (await tokens.find({ userId }).sort({ seq: 1 }).toArray()).map(toApiToken)
    },
    async deleteApiToken(id) {
      await tokens.deleteOne({ _id: id })
    },
  }
}
