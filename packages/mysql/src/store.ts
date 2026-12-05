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
import type mysql from 'mysql2/promise'
import { randomUUID } from 'node:crypto'
import { isDuplicate } from './database'

type Row = Record<string, unknown>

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

export function createMysqlStore(pool: mysql.Pool, clock: Clock): StorePort {
  const later = (seconds: number): string =>
    new Date(clock.now().getTime() + seconds * 1000).toISOString()

  const rows = async (sql: string, params: unknown[] = []): Promise<Row[]> =>
    (await pool.query<mysql.RowDataPacket[]>(sql, params))[0] as Row[]
  const first = async (sql: string, params: unknown[] = []): Promise<Row | undefined> =>
    (await rows(sql, params))[0]
  // Rows the statement matched, whether or not their values changed.
  const changed = async (sql: string, params: unknown[] = []): Promise<number> =>
    (await pool.query<mysql.ResultSetHeader>(sql, params))[0].affectedRows

  async function account(userId: string): Promise<Account | undefined> {
    const row = await first('SELECT * FROM account WHERE user_id = ?', [userId])
    return row === undefined ? undefined : toAccount(row)
  }

  async function get(id: string): Promise<Run> {
    const row = await first('SELECT * FROM run WHERE id = ?', [id])
    if (row === undefined) throw new NotFound(`Run ${id} does not exist`)
    return toRun(row)
  }

  return {
    async createRun(run) {
      const now = clock.now().toISOString()
      const id = randomUUID()
      try {
        await changed(
          `INSERT INTO run (id, target, item, rule, agent, attempt, from_status, workspace, state,
             lease_until, started_at, last_activity_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
          [
            id,
            run.target,
            run.item,
            run.rule,
            run.agent,
            run.attempt,
            run.from ?? null,
            run.workspace,
            later(run.leaseSeconds),
            now,
            now,
          ],
        )
      } catch (e) {
        if (isDuplicate(e)) throw new RunConflict(`${run.target} already has a live Run`)
        throw e
      }
      return get(id)
    },
    getRun: get,
    async renewLease(id, leaseSeconds) {
      await changed("UPDATE run SET lease_until = ? WHERE id = ? AND state = 'running'", [
        later(leaseSeconds),
        id,
      ])
    },
    async touch(id) {
      await changed("UPDATE run SET last_activity_at = ? WHERE id = ? AND state = 'running'", [
        clock.now().toISOString(),
        id,
      ])
    },
    async recordSession(id, sessionId) {
      await changed('UPDATE run SET session_id = ? WHERE id = ?', [sessionId, id])
    },
    async recordProcess(id, host, pid) {
      await changed('UPDATE run SET process_host = ?, process_pid = ? WHERE id = ?', [
        host,
        pid,
        id,
      ])
    },
    async recordDenials(id, denials) {
      await changed('UPDATE run SET denials = ? WHERE id = ?', [JSON.stringify(denials), id])
    },
    async report(id, verdict, summary) {
      const n = await changed(
        "UPDATE run SET verdict = ?, summary = ? WHERE id = ? AND state = 'running' AND verdict IS NULL",
        [verdict, summary, id],
      )
      if (n === 0) {
        const run = await get(id)
        throw new InvalidInput(
          run.state === 'finished' ? 'this Run is over' : 'the result was already reported',
        )
      }
    },
    async bumpProduced(id, key) {
      const column = key === 'questions' ? 'produced_questions' : 'produced_tasks'
      await changed(`UPDATE run SET ${column} = ${column} + 1 WHERE id = ?`, [id])
    },
    async finishRun(id, outcome, to) {
      await changed(
        "UPDATE run SET state = 'finished', outcome = ?, finished_at = ?, to_status = ? WHERE id = ? AND state = 'running'",
        [outcome, clock.now().toISOString(), to ?? null, id],
      )
    },
    // MySQL assigns left to right, so cancel_requested_by is worked out before cancel_mode moves.
    async requestCancel(id, mode, by) {
      await changed(
        `UPDATE run SET cancel_requested_at = COALESCE(cancel_requested_at, ?),
           cancel_requested_by = CASE
             WHEN cancel_mode = 'hard' THEN cancel_requested_by
             WHEN ? = 'hard' THEN ?
             ELSE COALESCE(cancel_requested_by, ?) END,
           cancel_mode = CASE WHEN cancel_mode = 'hard' THEN 'hard' ELSE ? END
         WHERE id = ? AND state = 'running'`,
        [clock.now().toISOString(), mode, by, by, mode, id],
      )
    },
    // Running is what gets written, so a new store starts paused (D114).
    async isPaused() {
      return (await first("SELECT 1 FROM engine_state WHERE `key` = 'running'")) === undefined
    },
    async setPaused(paused) {
      if (paused) await changed("DELETE FROM engine_state WHERE `key` = 'running'")
      else
        try {
          await changed("INSERT INTO engine_state VALUES ('running', 'true')")
        } catch (e) {
          if (!isDuplicate(e)) throw e
        }
    },
    async liveRuns() {
      return (await rows(`SELECT * FROM run WHERE state = 'running' ${NEWEST_FIRST}`)).map(toRun)
    },
    async runsFor(target) {
      return (await rows(`SELECT * FROM run WHERE target = ? ${NEWEST_FIRST}`, [target])).map(toRun)
    },
    async latestRunsEndedIn(outcome) {
      return (
        await rows(
          `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY target ${NEWEST_FIRST}) AS n FROM run) newest
           WHERE n = 1 AND outcome = ?`,
          [outcome],
        )
      ).map(toRun)
    },
    async latestSettings(doc) {
      const row = await first(
        'SELECT * FROM settings_version WHERE doc = ? ORDER BY version DESC LIMIT 1',
        [doc],
      )
      return row === undefined ? undefined : toSettings(row)
    },
    async saveSettings(doc, expected, value, savedBy) {
      const row = await first('SELECT MAX(version) AS v FROM settings_version WHERE doc = ?', [doc])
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
        await changed('INSERT INTO settings_version VALUES (?, ?, ?, ?, ?)', [
          doc,
          saved.version,
          JSON.stringify(value),
          savedBy,
          saved.savedAt,
        ])
      } catch (e) {
        // Another save took this version between the read and the write.
        if (isDuplicate(e)) throw conflict()
        throw e
      }
      return saved
    },
    async settingsHistory(doc) {
      return (
        await rows('SELECT * FROM settings_version WHERE doc = ? ORDER BY version DESC', [doc])
      ).map(toSettings)
    },
    async unitStatuses(refs) {
      if (refs.length === 0) return {}
      const found = await rows(
        'SELECT ref, status, moving_from, recorded_at FROM unit_status WHERE ref IN (?)',
        [[...refs]],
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
      return (await rows('SELECT issue, ref, closed, assignees, closing FROM source_link')).map(
        (r) => ({
          issue: String(r['issue']),
          ref: String(r['ref']),
          closed: Number(r['closed']) === 1,
          assignees: JSON.parse(String(r['assignees'])) as string[],
          ...(typeof r['closing'] === 'string' ? { closing: r['closing'] } : {}),
        }),
      )
    },
    async saveSourceLink(link) {
      await rows(
        `INSERT INTO source_link (issue, ref, closed, assignees, closing) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE ref = VALUES(ref), closed = VALUES(closed),
         assignees = VALUES(assignees), closing = VALUES(closing)`,
        [link.issue, link.ref, link.closed, JSON.stringify(link.assignees), link.closing ?? null],
      )
    },
    async setUnitStatus(ref, expected, next) {
      if (expected === undefined && next === undefined)
        return (await first('SELECT 1 FROM unit_status WHERE ref = ?', [ref])) === undefined
      if (expected === undefined)
        try {
          await changed(
            'INSERT INTO unit_status (ref, status, moving_from, recorded_at) VALUES (?, ?, ?, ?)',
            [ref, next?.status, next?.from ?? null, next?.at ?? null],
          )
          return true
        } catch (e) {
          if (isDuplicate(e)) return false
          throw e
        }
      const held = 'ref = ? AND status = ? AND moving_from <=> ? AND recorded_at <=> ?'
      const was = [ref, expected.status, expected.from ?? null, expected.at ?? null]
      if (next === undefined)
        return (await changed(`DELETE FROM unit_status WHERE ${held}`, was)) === 1
      return (
        (await changed(
          `UPDATE unit_status SET status = ?, moving_from = ?, recorded_at = ? WHERE ${held}`,
          [next.status, next.from ?? null, next.at ?? null, ...was],
        )) === 1
      )
    },
    async createAccount(a) {
      const userId = a.userId ?? randomUUID()
      try {
        await changed(
          `INSERT INTO account (user_id, username, display_name, access, password_hash, external_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            userId,
            a.username,
            a.displayName,
            a.access,
            a.passwordHash ?? null,
            a.externalId ?? null,
            clock.now().toISOString(),
          ],
        )
      } catch (e) {
        if (isDuplicate(e)) throw new InvalidInput(`the username ${a.username} is taken`)
        throw e
      }
      return (await account(userId)) as Account
    },
    getAccount: account,
    async findAccount(username) {
      const row = await first('SELECT * FROM account WHERE username = ?', [username])
      return row === undefined ? undefined : toAccount(row)
    },
    async findAccountByExternalId(externalId) {
      const row = await first('SELECT * FROM account WHERE external_id = ?', [externalId])
      return row === undefined ? undefined : toAccount(row)
    },
    async listAccounts() {
      return (await rows('SELECT * FROM account ORDER BY created_at, seq')).map(toAccount)
    },
    async updateAccount(userId, change) {
      if ((await account(userId)) === undefined) throw new NotFound(`no account ${userId}`)
      if (change.displayName !== undefined)
        await changed('UPDATE account SET display_name = ? WHERE user_id = ?', [
          change.displayName,
          userId,
        ])
      if (change.access !== undefined)
        await changed('UPDATE account SET access = ? WHERE user_id = ?', [change.access, userId])
      if (change.disabled !== undefined)
        await changed(
          'UPDATE account SET disabled_at = CASE WHEN ? THEN COALESCE(disabled_at, ?) END WHERE user_id = ?',
          [change.disabled, clock.now().toISOString(), userId],
        )
      if (change.externalId !== undefined)
        try {
          await changed('UPDATE account SET external_id = ? WHERE user_id = ?', [
            change.externalId,
            userId,
          ])
        } catch (e) {
          if (isDuplicate(e))
            throw new InvalidInput(`another account is bound to ${change.externalId}`)
          throw e
        }
      return (await account(userId)) as Account
    },
    async passwordHash(userId) {
      const hash = (await first('SELECT password_hash FROM account WHERE user_id = ?', [userId]))?.[
        'password_hash'
      ]
      return typeof hash === 'string' ? hash : undefined
    },
    async setPasswordHash(userId, hash) {
      await changed('UPDATE account SET password_hash = ? WHERE user_id = ?', [hash, userId])
    },
    async deleteAccount(userId) {
      const conn = await pool.getConnection()
      try {
        await conn.beginTransaction()
        await conn.query('DELETE FROM session WHERE user_id = ?', [userId])
        await conn.query('DELETE FROM api_token WHERE user_id = ?', [userId])
        await conn.query('DELETE FROM account WHERE user_id = ?', [userId])
        await conn.commit()
      } catch (e) {
        await conn.rollback()
        throw e
      } finally {
        conn.release()
      }
    },
    async createSession(tokenHash, session) {
      await changed(
        'INSERT INTO session (token_hash, user_id, ttl, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        [
          tokenHash,
          session.userId,
          session.ttl,
          session.expiresAt ?? null,
          clock.now().toISOString(),
        ],
      )
    },
    async getSession(tokenHash) {
      const row = await first('SELECT * FROM session WHERE token_hash = ?', [tokenHash])
      if (row === undefined) return undefined
      return {
        userId: String(row['user_id']),
        ttl: String(row['ttl']),
        ...optional('expiresAt', row['expires_at']),
        createdAt: String(row['created_at']),
      }
    },
    async deleteSession(tokenHash) {
      await changed('DELETE FROM session WHERE token_hash = ?', [tokenHash])
    },
    async createApiToken(tokenHash, token) {
      const id = randomUUID()
      await changed(
        'INSERT INTO api_token (id, user_id, name, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        [
          id,
          token.userId,
          token.name,
          tokenHash,
          token.expiresAt ?? null,
          clock.now().toISOString(),
        ],
      )
      return toApiToken((await first('SELECT * FROM api_token WHERE id = ?', [id])) as Row)
    },
    async apiTokenByHash(tokenHash) {
      const row = await first('SELECT * FROM api_token WHERE token_hash = ?', [tokenHash])
      return row === undefined ? undefined : toApiToken(row)
    },
    async apiTokensOf(userId) {
      return (await rows('SELECT * FROM api_token WHERE user_id = ? ORDER BY seq', [userId])).map(
        toApiToken,
      )
    },
    async deleteApiToken(id) {
      await changed('DELETE FROM api_token WHERE id = ?', [id])
    },
  }
}
