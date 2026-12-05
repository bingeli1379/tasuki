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
import type sql from 'mssql'
import { randomUUID } from 'node:crypto'
import { isDuplicate, run, transaction, type Row } from './database'

const optional = <K extends string>(key: K, value: unknown): Partial<Record<K, string>> =>
  typeof value === 'string' ? ({ [key]: value } as Record<K, string>) : {}

function toSettings(row: Row): SettingsVersion {
  return {
    version: Number(row['version']),
    value: JSON.parse(String(row['value'])),
    savedBy: String(row['saved_by']),
    savedAt: String(row['saved_at']),
  }
}

function toRun(row: Row): Run {
  return {
    id: String(row['id']),
    target: String(row['target']),
    item: String(row['item']),
    rule: String(row['rule']),
    agent: String(row['agent']),
    attempt: Number(row['attempt']),
    ...optional('from', row['from_status']),
    ...optional('to', row['to_status']),
    ...optional('sessionId', row['session_id']),
    ...(typeof row['process_host'] === 'string' && typeof row['process_pid'] === 'number'
      ? { process: { host: row['process_host'], pid: row['process_pid'] } }
      : {}),
    workspace: String(row['workspace']),
    state: row['state'] as Run['state'],
    ...(optional('outcome', row['outcome']) as { outcome?: Outcome }),
    ...(optional('verdict', row['verdict']) as { verdict?: Verdict }),
    ...optional('summary', row['summary']),
    produced: {
      questions: Number(row['produced_questions']),
      tasks: Number(row['produced_tasks']),
    },
    ...(typeof row['denials'] === 'string'
      ? { denials: JSON.parse(row['denials']) as NonNullable<Run['denials']> }
      : {}),
    ...optional('cancelRequestedAt', row['cancel_requested_at']),
    ...(optional('cancelMode', row['cancel_mode']) as { cancelMode?: CancelMode }),
    ...(optional('cancelRequestedBy', row['cancel_requested_by']) as {
      cancelRequestedBy?: CancelReason
    }),
    leaseUntil: String(row['lease_until']),
    startedAt: String(row['started_at']),
    lastActivityAt: String(row['last_activity_at']),
    ...optional('finishedAt', row['finished_at']),
  }
}

function toAccount(row: Row): Account {
  return {
    userId: String(row['user_id']),
    username: String(row['username']),
    displayName: String(row['display_name']),
    access: row['access'] as Access,
    disabled: row['disabled_at'] !== null,
    createdAt: String(row['created_at']),
    ...(typeof row['external_id'] === 'string' ? { externalId: row['external_id'] } : {}),
  }
}

function toApiToken(row: Row): ApiToken {
  return {
    id: String(row['id']),
    userId: String(row['user_id']),
    name: String(row['name']),
    ...optional('expiresAt', row['expires_at']),
    createdAt: String(row['created_at']),
  }
}

const NEWEST_FIRST = 'ORDER BY started_at DESC, seq DESC'

export function createMssqlStore(
  pool: sql.ConnectionPool,
  clock: Clock,
  schema: string,
): StorePort {
  const s = schema
  const later = (seconds: number): string =>
    new Date(clock.now().getTime() + seconds * 1000).toISOString()

  const rows = async (text: string, params: Row = {}): Promise<Row[]> =>
    (await run(pool, text, params)).recordset
  const first = async (text: string, params: Row = {}): Promise<Row | undefined> =>
    (await rows(text, params))[0]
  const changed = async (text: string, params: Row = {}): Promise<number> =>
    (await run(pool, text, params)).rowsAffected.reduce((a, b) => a + b, 0)

  async function account(userId: string): Promise<Account | undefined> {
    const row = await first(`SELECT * FROM ${s}.account WHERE user_id = @id`, { id: userId })
    return row === undefined ? undefined : toAccount(row)
  }

  async function get(id: string): Promise<Run> {
    const row = await first(`SELECT * FROM ${s}.run WHERE id = @id`, { id })
    if (row === undefined) throw new NotFound(`Run ${id} does not exist`)
    return toRun(row)
  }

  return {
    async createRun(r) {
      const now = clock.now().toISOString()
      const id = randomUUID()
      try {
        await changed(
          `INSERT INTO ${s}.run (id, target, item, [rule], agent, attempt, from_status, workspace,
             state, lease_until, started_at, last_activity_at)
           VALUES (@id, @target, @item, @rule, @agent, @attempt, @from, @workspace, 'running',
             @lease, @now, @now)`,
          {
            id,
            target: r.target,
            item: r.item,
            rule: r.rule,
            agent: r.agent,
            attempt: r.attempt,
            from: r.from ?? null,
            workspace: r.workspace,
            lease: later(r.leaseSeconds),
            now,
          },
        )
      } catch (e) {
        if (isDuplicate(e)) throw new RunConflict(`${r.target} already has a live Run`)
        throw e
      }
      return get(id)
    },
    getRun: get,
    async renewLease(id, leaseSeconds) {
      await changed(
        `UPDATE ${s}.run SET lease_until = @lease WHERE id = @id AND state = 'running'`,
        {
          lease: later(leaseSeconds),
          id,
        },
      )
    },
    async touch(id) {
      await changed(
        `UPDATE ${s}.run SET last_activity_at = @now WHERE id = @id AND state = 'running'`,
        { now: clock.now().toISOString(), id },
      )
    },
    async recordSession(id, sessionId) {
      await changed(`UPDATE ${s}.run SET session_id = @sessionId WHERE id = @id`, { sessionId, id })
    },
    async recordProcess(id, host, pid) {
      await changed(`UPDATE ${s}.run SET process_host = @host, process_pid = @pid WHERE id = @id`, {
        host,
        pid,
        id,
      })
    },
    async recordDenials(id, denials) {
      await changed(`UPDATE ${s}.run SET denials = @denials WHERE id = @id`, {
        denials: JSON.stringify(denials),
        id,
      })
    },
    async report(id, verdict, summary) {
      const n = await changed(
        `UPDATE ${s}.run SET verdict = @verdict, summary = @summary
         WHERE id = @id AND state = 'running' AND verdict IS NULL`,
        { verdict, summary, id },
      )
      if (n === 0) {
        const r = await get(id)
        throw new InvalidInput(
          r.state === 'finished' ? 'this Run is over' : 'the result was already reported',
        )
      }
    },
    async bumpProduced(id, key) {
      const column = key === 'questions' ? 'produced_questions' : 'produced_tasks'
      await changed(`UPDATE ${s}.run SET ${column} = ${column} + 1 WHERE id = @id`, { id })
    },
    async finishRun(id, outcome, to) {
      await changed(
        `UPDATE ${s}.run SET state = 'finished', outcome = @outcome, finished_at = @now,
           to_status = @to WHERE id = @id AND state = 'running'`,
        { outcome, now: clock.now().toISOString(), to: to ?? null, id },
      )
    },
    async requestCancel(id, mode, by) {
      await changed(
        `UPDATE ${s}.run SET cancel_requested_at = COALESCE(cancel_requested_at, @now),
           cancel_requested_by = CASE
             WHEN cancel_mode = 'hard' THEN cancel_requested_by
             WHEN @mode = 'hard' THEN @by
             ELSE COALESCE(cancel_requested_by, @by) END,
           cancel_mode = CASE WHEN cancel_mode = 'hard' THEN 'hard' ELSE @mode END
         WHERE id = @id AND state = 'running'`,
        { now: clock.now().toISOString(), mode, by, id },
      )
    },
    // Running is what gets written, so a new store starts paused (D114).
    async isPaused() {
      return (
        (await first(`SELECT 1 AS one FROM ${s}.engine_state WHERE [key] = 'running'`)) ===
        undefined
      )
    },
    async setPaused(paused) {
      if (paused) await changed(`DELETE FROM ${s}.engine_state WHERE [key] = 'running'`)
      else
        try {
          await changed(`INSERT INTO ${s}.engine_state VALUES ('running', 'true')`)
        } catch (e) {
          if (!isDuplicate(e)) throw e
        }
    },
    async liveRuns() {
      return (await rows(`SELECT * FROM ${s}.run WHERE state = 'running' ${NEWEST_FIRST}`)).map(
        toRun,
      )
    },
    async runsFor(target) {
      return (
        await rows(`SELECT * FROM ${s}.run WHERE target = @target ${NEWEST_FIRST}`, { target })
      ).map(toRun)
    },
    async latestRunsEndedIn(outcome) {
      return (
        await rows(
          `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY target ${NEWEST_FIRST}) AS n
             FROM ${s}.run) newest
           WHERE n = 1 AND outcome = @outcome ${NEWEST_FIRST}`,
          { outcome },
        )
      ).map(toRun)
    },
    async latestSettings(doc) {
      const row = await first(
        `SELECT TOP 1 * FROM ${s}.settings_version WHERE doc = @doc ORDER BY version DESC`,
        { doc },
      )
      return row === undefined ? undefined : toSettings(row)
    },
    async saveSettings(doc, expected, value, savedBy) {
      const row = await first(
        `SELECT MAX(version) AS v FROM ${s}.settings_version WHERE doc = @doc`,
        {
          doc,
        },
      )
      const latest = row?.['v'] === null || row === undefined ? undefined : Number(row['v'])
      const conflict = () =>
        new SettingsConflict(`the ${doc} settings were saved by someone else meanwhile`)
      if (latest !== expected) throw conflict()
      const saved: SettingsVersion = {
        version: (expected ?? 0) + 1,
        value,
        savedBy,
        savedAt: clock.now().toISOString(),
      }
      try {
        await changed(
          `INSERT INTO ${s}.settings_version VALUES (@doc, @version, @value, @savedBy, @savedAt)`,
          {
            doc,
            version: saved.version,
            value: JSON.stringify(value),
            savedBy,
            savedAt: saved.savedAt,
          },
        )
      } catch (e) {
        // Another save took this version between the read and the write.
        if (isDuplicate(e)) throw conflict()
        throw e
      }
      return saved
    },
    async settingsHistory(doc) {
      return (
        await rows(`SELECT * FROM ${s}.settings_version WHERE doc = @doc ORDER BY version DESC`, {
          doc,
        })
      ).map(toSettings)
    },
    async unitStatuses(refs) {
      if (refs.length === 0) return {}
      const found = await rows(
        `SELECT ref, status, moving_from, recorded_at FROM ${s}.unit_status
         WHERE ref IN (SELECT value FROM OPENJSON(@refs))`,
        { refs: JSON.stringify(refs) },
      )
      return Object.fromEntries(
        found.map((r) => {
          const from = r['moving_from']
          const at = r['recorded_at']
          return [
            String(r['ref']),
            {
              status: String(r['status']),
              ...(typeof from === 'string' ? { from } : {}),
              ...(typeof at === 'string' ? { at } : {}),
            },
          ]
        }),
      )
    },
    // Each case is one statement, so two engines setting the same ref cannot both win.
    async sourceLinks() {
      return (
        await rows(`SELECT issue, ref, closed, assignees, closing FROM ${s}.source_link`)
      ).map((r) => ({
        issue: String(r['issue']),
        ref: String(r['ref']),
        closed: r['closed'] === true,
        assignees: JSON.parse(String(r['assignees'])) as string[],
        ...(typeof r['closing'] === 'string' ? { closing: r['closing'] } : {}),
      }))
    },
    async saveSourceLink(link) {
      await rows(
        `MERGE ${s}.source_link WITH (HOLDLOCK) AS l USING (SELECT @issue AS issue) AS n
         ON l.issue = n.issue
         WHEN MATCHED THEN UPDATE SET ref = @ref, closed = @closed, assignees = @assignees,
           closing = @closing
         WHEN NOT MATCHED THEN INSERT (issue, ref, closed, assignees, closing)
           VALUES (@issue, @ref, @closed, @assignees, @closing);`,
        {
          issue: link.issue,
          ref: link.ref,
          closed: link.closed,
          assignees: JSON.stringify(link.assignees),
          closing: link.closing ?? null,
        },
      )
    },
    async setUnitStatus(ref, expected, next) {
      if (expected === undefined && next === undefined)
        return (
          (await first(`SELECT 1 AS one FROM ${s}.unit_status WHERE ref = @ref`, { ref })) ===
          undefined
        )
      if (expected === undefined)
        try {
          await changed(
            `INSERT INTO ${s}.unit_status (ref, status, moving_from, recorded_at)
             VALUES (@ref, @status, @from, @at)`,
            { ref, status: next?.status, from: next?.from ?? null, at: next?.at ?? null },
          )
          return true
        } catch (e) {
          if (isDuplicate(e)) return false
          throw e
        }
      const held = `ref = @ref AND status = @was
        AND (moving_from = @wasFrom OR (moving_from IS NULL AND @wasFrom IS NULL))
        AND (recorded_at = @wasAt OR (recorded_at IS NULL AND @wasAt IS NULL))`
      const was = {
        ref,
        was: expected.status,
        wasFrom: expected.from ?? null,
        wasAt: expected.at ?? null,
      }
      if (next === undefined)
        return (await changed(`DELETE FROM ${s}.unit_status WHERE ${held}`, was)) === 1
      return (
        (await changed(
          `UPDATE ${s}.unit_status SET status = @status, moving_from = @from, recorded_at = @at
           WHERE ${held}`,
          { ...was, status: next.status, from: next.from ?? null, at: next.at ?? null },
        )) === 1
      )
    },
    async createAccount(a) {
      const userId = a.userId ?? randomUUID()
      try {
        await changed(
          `INSERT INTO ${s}.account (user_id, username, display_name, access, password_hash,
             external_id, created_at)
           VALUES (@userId, @username, @displayName, @access, @hash, @externalId, @now)`,
          {
            userId,
            username: a.username,
            displayName: a.displayName,
            access: a.access,
            hash: a.passwordHash ?? null,
            externalId: a.externalId ?? null,
            now: clock.now().toISOString(),
          },
        )
      } catch (e) {
        if (isDuplicate(e)) throw new InvalidInput(`the username ${a.username} is taken`)
        throw e
      }
      return (await account(userId)) as Account
    },
    getAccount: account,
    async findAccount(username) {
      const row = await first(`SELECT * FROM ${s}.account WHERE username = @username`, { username })
      return row === undefined ? undefined : toAccount(row)
    },
    async findAccountByExternalId(externalId) {
      const row = await first(`SELECT * FROM ${s}.account WHERE external_id = @externalId`, {
        externalId,
      })
      return row === undefined ? undefined : toAccount(row)
    },
    async listAccounts() {
      return (await rows(`SELECT * FROM ${s}.account ORDER BY created_at, seq`)).map(toAccount)
    },
    async updateAccount(userId, change) {
      if ((await account(userId)) === undefined) throw new NotFound(`no account ${userId}`)
      if (change.displayName !== undefined)
        await changed(`UPDATE ${s}.account SET display_name = @v WHERE user_id = @userId`, {
          v: change.displayName,
          userId,
        })
      if (change.access !== undefined)
        await changed(`UPDATE ${s}.account SET access = @v WHERE user_id = @userId`, {
          v: change.access,
          userId,
        })
      if (change.disabled !== undefined)
        await changed(
          `UPDATE ${s}.account SET disabled_at = CASE WHEN @off = 1 THEN COALESCE(disabled_at, @now) END
           WHERE user_id = @userId`,
          { off: change.disabled, now: clock.now().toISOString(), userId },
        )
      if (change.externalId !== undefined)
        try {
          await changed(`UPDATE ${s}.account SET external_id = @v WHERE user_id = @userId`, {
            v: change.externalId,
            userId,
          })
        } catch (e) {
          if (isDuplicate(e))
            throw new InvalidInput(`another account is bound to ${change.externalId}`)
          throw e
        }
      return (await account(userId)) as Account
    },
    async passwordHash(userId) {
      const hash = (
        await first(`SELECT password_hash FROM ${s}.account WHERE user_id = @userId`, { userId })
      )?.['password_hash']
      return typeof hash === 'string' ? hash : undefined
    },
    async setPasswordHash(userId, hash) {
      await changed(`UPDATE ${s}.account SET password_hash = @hash WHERE user_id = @userId`, {
        hash,
        userId,
      })
    },
    async deleteAccount(userId) {
      await transaction(pool, async (t) => {
        await run(t, `DELETE FROM ${s}.session WHERE user_id = @userId`, { userId })
        await run(t, `DELETE FROM ${s}.api_token WHERE user_id = @userId`, { userId })
        await run(t, `DELETE FROM ${s}.account WHERE user_id = @userId`, { userId })
      })
    },
    async createSession(tokenHash, session) {
      await changed(
        `INSERT INTO ${s}.session (token_hash, user_id, ttl, expires_at, created_at)
         VALUES (@tokenHash, @userId, @ttl, @expiresAt, @now)`,
        {
          tokenHash,
          userId: session.userId,
          ttl: session.ttl,
          expiresAt: session.expiresAt ?? null,
          now: clock.now().toISOString(),
        },
      )
    },
    async getSession(tokenHash) {
      const row = await first(`SELECT * FROM ${s}.session WHERE token_hash = @tokenHash`, {
        tokenHash,
      })
      if (row === undefined) return undefined
      return {
        userId: String(row['user_id']),
        ttl: String(row['ttl']),
        ...optional('expiresAt', row['expires_at']),
        createdAt: String(row['created_at']),
      }
    },
    async deleteSession(tokenHash) {
      await changed(`DELETE FROM ${s}.session WHERE token_hash = @tokenHash`, { tokenHash })
    },
    async createApiToken(tokenHash, token) {
      const id = randomUUID()
      await changed(
        `INSERT INTO ${s}.api_token (id, user_id, name, token_hash, expires_at, created_at)
         VALUES (@id, @userId, @name, @tokenHash, @expiresAt, @now)`,
        {
          id,
          userId: token.userId,
          name: token.name,
          tokenHash,
          expiresAt: token.expiresAt ?? null,
          now: clock.now().toISOString(),
        },
      )
      return toApiToken((await first(`SELECT * FROM ${s}.api_token WHERE id = @id`, { id })) as Row)
    },
    async apiTokenByHash(tokenHash) {
      const row = await first(`SELECT * FROM ${s}.api_token WHERE token_hash = @tokenHash`, {
        tokenHash,
      })
      return row === undefined ? undefined : toApiToken(row)
    },
    async apiTokensOf(userId) {
      return (
        await rows(`SELECT * FROM ${s}.api_token WHERE user_id = @userId ORDER BY seq`, { userId })
      ).map(toApiToken)
    },
    async deleteApiToken(id) {
      await changed(`DELETE FROM ${s}.api_token WHERE id = @id`, { id })
    },
  }
}
