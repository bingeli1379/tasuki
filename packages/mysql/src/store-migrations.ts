const TABLE = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin'

// Times are ISO strings, as the Clock gives them and the store hands them back. seq keeps the
// order rows were written in, which a fake clock stamping two in the same millisecond cannot.
export const STORE_MIGRATIONS: readonly (readonly string[])[] = [
  // PL4 (D146): the shape the postgres store reached by D140, in one go.
  [
    `CREATE TABLE run (
      seq                 BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
      id                  VARCHAR(64) PRIMARY KEY,
      target              VARCHAR(255) NOT NULL,
      item                VARCHAR(255) NOT NULL,
      rule                VARCHAR(255) NOT NULL,
      agent               VARCHAR(255) NOT NULL,
      attempt             INT NOT NULL,
      workspace           TEXT NOT NULL,
      state               VARCHAR(16) NOT NULL CHECK (state IN ('running','finished')),
      outcome             VARCHAR(64),
      verdict             VARCHAR(64),
      summary             MEDIUMTEXT,
      lease_until         VARCHAR(32) NOT NULL,
      started_at          VARCHAR(32) NOT NULL,
      last_activity_at    VARCHAR(32) NOT NULL,
      finished_at         VARCHAR(32),
      produced_questions  INT NOT NULL DEFAULT 0,
      produced_tasks      INT NOT NULL DEFAULT 0,
      cancel_requested_at VARCHAR(32),
      cancel_mode         VARCHAR(8) CHECK (cancel_mode IN ('soft','hard')),
      cancel_requested_by VARCHAR(8) CHECK (cancel_requested_by IN ('stop','hold','moved','pause')),
      session_id          VARCHAR(255),
      from_status         VARCHAR(255),
      to_status           VARCHAR(255),
      denials             MEDIUMTEXT,
      process_host        VARCHAR(255),
      process_pid         INT,
      -- invariant 1: at most one live Run per target. No partial indexes here, so a column that
      -- is the target while running and NULL after, which a unique index lets repeat.
      live_target         VARCHAR(255) AS (CASE WHEN state = 'running' THEN target END) STORED,
      UNIQUE KEY one_live_run (live_target),
      KEY run_by_target (target, started_at, seq)
    ) ${TABLE}`,
    `CREATE TABLE engine_state (\`key\` VARCHAR(64) PRIMARY KEY, value TEXT NOT NULL) ${TABLE}`,
    `CREATE TABLE account (
      seq           BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
      user_id       VARCHAR(64) PRIMARY KEY,
      username      VARCHAR(255) NOT NULL UNIQUE,
      display_name  VARCHAR(255) NOT NULL,
      access        VARCHAR(16) NOT NULL CHECK (access IN ('admin','maintainer','member')),
      password_hash TEXT,
      external_id   VARCHAR(255) UNIQUE,
      disabled_at   VARCHAR(32),
      created_at    VARCHAR(32) NOT NULL
    ) ${TABLE}`,
    `CREATE TABLE session (
      token_hash VARCHAR(128) PRIMARY KEY,
      user_id    VARCHAR(64) NOT NULL,
      ttl        VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (user_id) REFERENCES account(user_id)
    ) ${TABLE}`,
    `CREATE TABLE api_token (
      seq        BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
      id         VARCHAR(64) PRIMARY KEY,
      user_id    VARCHAR(64) NOT NULL,
      name       VARCHAR(255) NOT NULL,
      token_hash VARCHAR(128) NOT NULL UNIQUE,
      expires_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      KEY api_token_by_user (user_id),
      FOREIGN KEY (user_id) REFERENCES account(user_id)
    ) ${TABLE}`,
    `CREATE TABLE unit_status (
      ref         VARCHAR(255) PRIMARY KEY,
      status      VARCHAR(255) NOT NULL,
      moving_from VARCHAR(255),
      recorded_at VARCHAR(32)
    ) ${TABLE}`,
    // value is the JSON text as saved, so a document reads back exactly as it was written.
    `CREATE TABLE settings_version (
      doc      VARCHAR(64) NOT NULL,
      version  INT NOT NULL,
      value    LONGTEXT NOT NULL,
      saved_by VARCHAR(255) NOT NULL,
      saved_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (doc, version)
    ) ${TABLE}`,
  ],
  // D154: the issues a source brought in, the item each became, and whether it was closed.
  [
    `CREATE TABLE source_link (
      issue  VARCHAR(255) PRIMARY KEY,
      ref    VARCHAR(255) NOT NULL,
      closed BOOLEAN NOT NULL
    ) ${TABLE}`,
  ],
  // D158: who the issue is assigned to, and what a person chose to leave on it at done.
  [
    `ALTER TABLE source_link ADD COLUMN assignees TEXT NOT NULL`,
    `UPDATE source_link SET assignees = '[]'`,
    `ALTER TABLE source_link ADD COLUMN closing TEXT`,
  ],
]
