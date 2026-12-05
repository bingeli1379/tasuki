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
import { randomUUID } from 'node:crypto'
import type pg from 'pg'

type Row = Record<string, unknown>

const optional = <K extends string>(key: K, value: unknown): Partial<Record<K, string>> =>
  typeof value === 'string' ? ({ [key]: value } as Record<K, string>) : {}

const isUniqueViolation = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: unknown }).code === '23505'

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

export function createPostgresStore(pool: pg.Pool, clock: Clock): StorePort {
  const later = (seconds: number): string =>
    new Date(clock.now().getTime() + seconds * 1000).toISOString()

  const rows = async (sql: string, params: unknown[] = []): Promise<Row[]> =>
    (await pool.query<Row>(sql, params)).rows
  const first = async (sql: string, params: unknown[] = []): Promise<Row | undefined> =>
    (await rows(sql, params))[0]
  const changed = async (sql: string, params: unknown[] = []): Promise<number> =>
    (await pool.query(sql, params)).rowCount ?? 0

  async function account(userId: string): Promise<Account | undefined> {
    const row = await first('SELECT * FROM account WHERE user_id = $1', [userId])
    return row === undefined ? undefined : toAccount(row)
  }

  async function get(id: string): Promise<Run> {
    const row = await first('SELECT * FROM run WHERE id = $1', [id])
    if (row === undefined) throw new NotFound(`Run ${id} does not exist`)
    return toRun(row)
  }

  return {
    async createRun(run) {
      const now = clock.now().toISOString()
      try {
        const row = await first(
          `INSERT INTO run (id, target, item, rule, agent, attempt, from_status, workspace, state,
             lease_until, started_at, last_activity_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'running', $9, $10, $10) RETURNING *`,
          [
            randomUUID(),
            run.target,
            run.item,
            run.rule,
            run.agent,
            run.attempt,
            run.from,
            run.workspace,
            later(run.leaseSeconds),
            now,
          ],
        )
        return toRun(row as Row)
      } catch (e) {
        if (isUniqueViolation(e)) throw new RunConflict(`${run.target} already has a live Run`)
        throw e
      }
    },
    getRun: get,
    async renewLease(id, leaseSeconds) {
      await changed("UPDATE run SET lease_until = $1 WHERE id = $2 AND state = 'running'", [
        later(leaseSeconds),
        id,
      ])
    },
    async touch(id) {
      await changed("UPDATE run SET last_activity_at = $1 WHERE id = $2 AND state = 'running'", [
        clock.now().toISOString(),
        id,
      ])
    },
    async recordSession(id, sessionId) {
      await changed('UPDATE run SET session_id = $1 WHERE id = $2', [sessionId, id])
    },
    async recordProcess(id, host, pid) {
      await changed('UPDATE run SET process_host = $1, process_pid = $2 WHERE id = $3', [
        host,
        pid,
        id,
      ])
    },
    async recordDenials(id, denials) {
      await changed('UPDATE run SET denials = $1 WHERE id = $2', [JSON.stringify(denials), id])
    },
    async report(id, verdict, summary) {
      const n = await changed(
        "UPDATE run SET verdict = $1, summary = $2 WHERE id = $3 AND state = 'running' AND verdict IS NULL",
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
      await changed(`UPDATE run SET ${column} = ${column} + 1 WHERE id = $1`, [id])
    },
    async finishRun(id, outcome, to) {
      await changed(
        "UPDATE run SET state = 'finished', outcome = $1, finished_at = $2, to_status = $3 WHERE id = $4 AND state = 'running'",
        [outcome, clock.now().toISOString(), to ?? null, id],
      )
    },
    async requestCancel(id, mode, by) {
      await changed(
        `UPDATE run SET cancel_requested_at = COALESCE(cancel_requested_at, $1),
           cancel_requested_by = CASE
             WHEN cancel_mode = 'hard' THEN cancel_requested_by
             WHEN $2::text = 'hard' THEN $3::text
             ELSE COALESCE(cancel_requested_by, $3::text) END,
           cancel_mode = CASE WHEN cancel_mode = 'hard' THEN 'hard' ELSE $2::text END
         WHERE id = $4 AND state = 'running'`,
        [clock.now().toISOString(), mode, by, id],
      )
    },
    // Running is what gets written, so a new store starts paused (D114).
    async isPaused() {
      return (await first("SELECT 1 FROM engine_state WHERE key = 'running'")) === undefined
    },
    async setPaused(paused) {
      if (paused) await changed("DELETE FROM engine_state WHERE key = 'running'")
      else
        await changed(
          "INSERT INTO engine_state VALUES ('running', 'true') ON CONFLICT (key) DO NOTHING",
        )
    },
    async liveRuns() {
      return (await rows(`SELECT * FROM run WHERE state = 'running' ${NEWEST_FIRST}`)).map(toRun)
    },
    async runsFor(target) {
      return (await rows(`SELECT * FROM run WHERE target = $1 ${NEWEST_FIRST}`, [target])).map(
        toRun,
      )
    },
    async latestRunsEndedIn(outcome) {
      return (
        await rows(
          `SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY target ${NEWEST_FIRST}) AS n FROM run) newest
           WHERE n = 1 AND outcome = $1`,
          [outcome],
        )
      ).map(toRun)
    },
    async latestSettings(doc) {
      const row = await first(
        'SELECT * FROM settings_version WHERE doc = $1 ORDER BY version DESC LIMIT 1',
        [doc],
      )
      return row === undefined ? undefined : toSettings(row)
    },
    async saveSettings(doc, expected, value, savedBy) {
      const row = await first('SELECT MAX(version) AS v FROM settings_version WHERE doc = $1', [
        doc,
      ])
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
        await changed('INSERT INTO settings_version VALUES ($1, $2, $3, $4, $5)', [
          doc,
          saved.version,
          JSON.stringify(value),
          savedBy,
          saved.savedAt,
        ])
      } catch (e) {
        // Another save took this version between the read and the write.
        if (isUniqueViolation(e)) throw conflict()
        throw e
      }
      return saved
    },
    async settingsHistory(doc) {
      return (
        await rows('SELECT * FROM settings_version WHERE doc = $1 ORDER BY version DESC', [doc])
      ).map(toSettings)
    },
    async unitStatuses(refs) {
      if (refs.length === 0) return {}
      const found = await rows(
        'SELECT ref, status, moving_from, recorded_at FROM unit_status WHERE ref = ANY($1)',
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
    async sourceLinks() {
      return (await rows('SELECT issue, ref, closed, assignees, closing FROM source_link', [])).map(
        (r) => ({
          issue: String(r['issue']),
          ref: String(r['ref']),
          closed: r['closed'] === true,
          assignees: JSON.parse(String(r['assignees'])) as string[],
          ...(typeof r['closing'] === 'string' ? { closing: r['closing'] } : {}),
        }),
      )
    },
    async saveSourceLink(link) {
      await rows(
        `INSERT INTO source_link (issue, ref, closed, assignees, closing) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (issue) DO UPDATE SET ref = excluded.ref, closed = excluded.closed,
         assignees = excluded.assignees, closing = excluded.closing`,
        [link.issue, link.ref, link.closed, JSON.stringify(link.assignees), link.closing ?? null],
      )
    },
    // Each case is one statement, so two engines setting the same ref cannot both win.
    async setUnitStatus(ref, expected, next) {
      if (expected === undefined && next === undefined)
        return (await first('SELECT 1 FROM unit_status WHERE ref = $1', [ref])) === undefined
      if (expected === undefined)
        return (
          (await changed(
            `INSERT INTO unit_status (ref, status, moving_from, recorded_at) VALUES ($1, $2, $3, $4)
             ON CONFLICT (ref) DO NOTHING`,
            [ref, next?.status, next?.from ?? null, next?.at ?? null],
          )) === 1
        )
      const held = `ref = $1 AND status = $2 AND moving_from IS NOT DISTINCT FROM $3::text
        AND recorded_at IS NOT DISTINCT FROM $4::text`
      const was = [ref, expected.status, expected.from ?? null, expected.at ?? null]
      if (next === undefined)
        return (await changed(`DELETE FROM unit_status WHERE ${held}`, was)) === 1
      return (
        (await changed(
          `UPDATE unit_status SET status = $5, moving_from = $6, recorded_at = $7 WHERE ${held}`,
          [...was, next.status, next.from ?? null, next.at ?? null],
        )) === 1
      )
    },
    async createAccount(a) {
      const userId = a.userId ?? randomUUID()
      try {
        const row = await first(
          `INSERT INTO account (user_id, username, display_name, access, password_hash, external_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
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
        return toAccount(row as Row)
      } catch (e) {
        if (isUniqueViolation(e)) throw new InvalidInput(`the username ${a.username} is taken`)
        throw e
      }
    },
    getAccount: account,
    async findAccount(username) {
      const row = await first('SELECT * FROM account WHERE username = $1', [username])
      return row === undefined ? undefined : toAccount(row)
    },
    async findAccountByExternalId(externalId) {
      const row = await first('SELECT * FROM account WHERE external_id = $1', [externalId])
      return row === undefined ? undefined : toAccount(row)
    },
    async listAccounts() {
      return (await rows('SELECT * FROM account ORDER BY created_at, seq')).map(toAccount)
    },
    async updateAccount(userId, change) {
      if ((await account(userId)) === undefined) throw new NotFound(`no account ${userId}`)
      if (change.displayName !== undefined)
        await changed('UPDATE account SET display_name = $1 WHERE user_id = $2', [
          change.displayName,
          userId,
        ])
      if (change.access !== undefined)
        await changed('UPDATE account SET access = $1 WHERE user_id = $2', [change.access, userId])
      if (change.disabled !== undefined)
        await changed(
          'UPDATE account SET disabled_at = CASE WHEN $1::boolean THEN COALESCE(disabled_at, $2) END WHERE user_id = $3',
          [change.disabled, clock.now().toISOString(), userId],
        )
      if (change.externalId !== undefined)
        try {
          await changed('UPDATE account SET external_id = $1 WHERE user_id = $2', [
            change.externalId,
            userId,
          ])
        } catch (e) {
          if (isUniqueViolation(e))
            throw new InvalidInput(`another account is bound to ${change.externalId}`)
          throw e
        }
      return (await account(userId)) as Account
    },
    async passwordHash(userId) {
      const hash = (
        await first('SELECT password_hash FROM account WHERE user_id = $1', [userId])
      )?.['password_hash']
      return typeof hash === 'string' ? hash : undefined
    },
    async setPasswordHash(userId, hash) {
      await changed('UPDATE account SET password_hash = $1 WHERE user_id = $2', [hash, userId])
    },
    async deleteAccount(userId) {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('DELETE FROM session WHERE user_id = $1', [userId])
        await client.query('DELETE FROM api_token WHERE user_id = $1', [userId])
        await client.query('DELETE FROM account WHERE user_id = $1', [userId])
        await client.query('COMMIT')
      } catch (e) {
        await client.query('ROLLBACK')
        throw e
      } finally {
        client.release()
      }
    },
    async createSession(tokenHash, session) {
      await changed(
        'INSERT INTO session (token_hash, user_id, ttl, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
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
      const row = await first('SELECT * FROM session WHERE token_hash = $1', [tokenHash])
      if (row === undefined) return undefined
      return {
        userId: String(row['user_id']),
        ttl: String(row['ttl']),
        ...optional('expiresAt', row['expires_at']),
        createdAt: String(row['created_at']),
      }
    },
    async deleteSession(tokenHash) {
      await changed('DELETE FROM session WHERE token_hash = $1', [tokenHash])
    },
    async createApiToken(tokenHash, token) {
      const row = await first(
        'INSERT INTO api_token (id, user_id, name, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [
          randomUUID(),
          token.userId,
          token.name,
          tokenHash,
          token.expiresAt ?? null,
          clock.now().toISOString(),
        ],
      )
      return toApiToken(row as Row)
    },
    async apiTokenByHash(tokenHash) {
      const row = await first('SELECT * FROM api_token WHERE token_hash = $1', [tokenHash])
      return row === undefined ? undefined : toApiToken(row)
    },
    async apiTokensOf(userId) {
      return (await rows('SELECT * FROM api_token WHERE user_id = $1 ORDER BY seq', [userId])).map(
        toApiToken,
      )
    },
    async deleteApiToken(id) {
      await changed('DELETE FROM api_token WHERE id = $1', [id])
    },
  }
}
