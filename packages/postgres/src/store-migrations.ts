// Times are ISO strings, as the Clock gives them and the store hands them back. seq keeps the
// order rows were written in, which a fake clock stamping two in the same millisecond cannot.
export const STORE_MIGRATIONS: readonly string[] = [
  // P1 (D130): the shape the sqlite store reached by W8, in one go.
  `CREATE TABLE run (
    seq                 BIGSERIAL,
    id                  TEXT PRIMARY KEY,
    target              TEXT NOT NULL,
    item                TEXT NOT NULL,
    rule                TEXT NOT NULL,
    agent               TEXT NOT NULL,
    attempt             INTEGER NOT NULL,
    workspace           TEXT NOT NULL,
    state               TEXT NOT NULL CHECK (state IN ('running','finished')),
    outcome             TEXT,
    verdict             TEXT,
    summary             TEXT,
    lease_until         TEXT NOT NULL,
    started_at          TEXT NOT NULL,
    last_activity_at    TEXT NOT NULL,
    finished_at         TEXT,
    produced_questions  INTEGER NOT NULL DEFAULT 0,
    produced_tasks      INTEGER NOT NULL DEFAULT 0,
    cancel_requested_at TEXT,
    cancel_mode         TEXT CHECK (cancel_mode IN ('soft','hard')),
    cancel_requested_by TEXT CHECK (cancel_requested_by IN ('stop','hold','moved','pause')),
    session_id          TEXT,
    from_status         TEXT,
    to_status           TEXT,
    denials             TEXT
  );
  -- invariant 1: at most one live Run per target
  CREATE UNIQUE INDEX one_live_run ON run(target) WHERE state = 'running';
  CREATE INDEX run_by_target ON run(target, started_at DESC, seq DESC);
  CREATE TABLE engine_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE account (
    seq           BIGSERIAL,
    user_id       TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    access        TEXT NOT NULL CHECK (access IN ('admin','maintainer','member')),
    password_hash TEXT,
    external_id   TEXT UNIQUE,
    disabled_at   TEXT,
    created_at    TEXT NOT NULL
  );
  CREATE TABLE session (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES account(user_id),
    ttl        TEXT NOT NULL,
    expires_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE api_token (
    seq        BIGSERIAL,
    id         TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES account(user_id),
    name       TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX api_token_by_user ON api_token(user_id);
  CREATE TABLE item_status (
    ref    TEXT PRIMARY KEY,
    status TEXT NOT NULL
  );
  -- value is the JSON text as saved, so a document reads back exactly as it was written.
  CREATE TABLE settings_version (
    doc      TEXT NOT NULL,
    version  INTEGER NOT NULL,
    value    TEXT NOT NULL,
    saved_by TEXT NOT NULL,
    saved_at TEXT NOT NULL,
    PRIMARY KEY (doc, version)
  );`,
  // D137: the agent's process group and its machine, for the next engine to end it.
  `ALTER TABLE run ADD COLUMN process_host text, ADD COLUMN process_pid integer;`,
  // D104 revisited: tasks share tracker statuses too, and a move across groups keeps where it
  // leaves until the tracker has moved it.
  `ALTER TABLE item_status RENAME TO unit_status;
  ALTER TABLE unit_status ADD COLUMN moving_from text;`,
  // D140: the tracker's time of the unit when its entry was written.
  `ALTER TABLE unit_status ADD COLUMN recorded_at text;`,
  // D154: the issues a source brought in, the item each became, and whether it was closed.
  `CREATE TABLE source_link (
    issue  text PRIMARY KEY,
    ref    text NOT NULL,
    closed boolean NOT NULL
  );`,
  // D158: who the issue is assigned to, and what a person chose to leave on it at done.
  `ALTER TABLE source_link ADD COLUMN assignees text NOT NULL DEFAULT '[]';
  ALTER TABLE source_link ADD COLUMN closing text;`,
]
