import { KEY, SHORT, TEXT, TIME } from './columns'

// Times are ISO strings, as the Clock gives them and the store hands them back. seq keeps the
// order rows were written in, which a fake clock stamping two in the same millisecond cannot.
export const STORE_MIGRATIONS: readonly ((s: string) => string)[] = [
  // PL5 (D146): the shape the postgres store reached by D140, in one go.
  (s) => `
    CREATE TABLE ${s}.run (
      seq                 BIGINT IDENTITY NOT NULL UNIQUE,
      id                  ${SHORT} PRIMARY KEY,
      target              ${KEY} NOT NULL,
      item                ${KEY} NOT NULL,
      [rule]              ${KEY} NOT NULL,
      agent               ${KEY} NOT NULL,
      attempt             INT NOT NULL,
      workspace           ${TEXT} NOT NULL,
      state               ${SHORT} NOT NULL CHECK (state IN ('running','finished')),
      outcome             ${SHORT},
      verdict             ${SHORT},
      summary             ${TEXT},
      lease_until         ${TIME} NOT NULL,
      started_at          ${TIME} NOT NULL,
      last_activity_at    ${TIME} NOT NULL,
      finished_at         ${TIME},
      produced_questions  INT NOT NULL DEFAULT 0,
      produced_tasks      INT NOT NULL DEFAULT 0,
      cancel_requested_at ${TIME},
      cancel_mode         ${SHORT} CHECK (cancel_mode IN ('soft','hard')),
      cancel_requested_by ${SHORT} CHECK (cancel_requested_by IN ('stop','hold','moved','pause')),
      session_id          ${KEY},
      from_status         ${KEY},
      to_status           ${KEY},
      denials             ${TEXT},
      process_host        ${KEY},
      process_pid         INT
    );
    -- invariant 1: at most one live Run per target
    CREATE UNIQUE INDEX one_live_run ON ${s}.run(target) WHERE state = 'running';
    CREATE INDEX run_by_target ON ${s}.run(target, started_at DESC, seq DESC);
    CREATE TABLE ${s}.engine_state ([key] ${SHORT} PRIMARY KEY, value ${TEXT} NOT NULL);
    CREATE TABLE ${s}.account (
      seq           BIGINT IDENTITY NOT NULL UNIQUE,
      user_id       ${SHORT} PRIMARY KEY,
      username      ${KEY} NOT NULL UNIQUE,
      display_name  ${KEY} NOT NULL,
      access        ${SHORT} NOT NULL CHECK (access IN ('admin','maintainer','member')),
      password_hash ${TEXT},
      external_id   ${KEY},
      disabled_at   ${TIME},
      created_at    ${TIME} NOT NULL
    );
    -- A unique constraint lets only one NULL through here, so the index skips them.
    CREATE UNIQUE INDEX account_external_id ON ${s}.account(external_id) WHERE external_id IS NOT NULL;
    CREATE TABLE ${s}.session (
      token_hash ${SHORT} PRIMARY KEY,
      user_id    ${SHORT} NOT NULL REFERENCES ${s}.account(user_id),
      ttl        ${SHORT} NOT NULL,
      expires_at ${TIME},
      created_at ${TIME} NOT NULL
    );
    CREATE TABLE ${s}.api_token (
      seq        BIGINT IDENTITY NOT NULL UNIQUE,
      id         ${SHORT} PRIMARY KEY,
      user_id    ${SHORT} NOT NULL REFERENCES ${s}.account(user_id),
      name       ${KEY} NOT NULL,
      token_hash ${SHORT} NOT NULL UNIQUE,
      expires_at ${TIME},
      created_at ${TIME} NOT NULL
    );
    CREATE INDEX api_token_by_user ON ${s}.api_token(user_id);
    CREATE TABLE ${s}.unit_status (
      ref         ${KEY} PRIMARY KEY,
      status      ${KEY} NOT NULL,
      moving_from ${KEY},
      recorded_at ${TIME}
    );
    -- value is the JSON text as saved, so a document reads back exactly as it was written.
    CREATE TABLE ${s}.settings_version (
      doc      ${SHORT} NOT NULL,
      version  INT NOT NULL,
      value    ${TEXT} NOT NULL,
      saved_by ${KEY} NOT NULL,
      saved_at ${TIME} NOT NULL,
      PRIMARY KEY (doc, version)
    );`,
  // D154: the issues a source brought in, the item each became, and whether it was closed.
  (s) => `
    CREATE TABLE ${s}.source_link (
      issue  ${KEY} PRIMARY KEY,
      ref    ${KEY} NOT NULL,
      closed BIT NOT NULL
    );`,
  // D158: who the issue is assigned to, and what a person chose to leave on it at done.
  (s) => `
    ALTER TABLE ${s}.source_link ADD
      assignees NVARCHAR(MAX) NOT NULL CONSTRAINT source_link_assignees DEFAULT '[]',
      closing NVARCHAR(MAX) NULL;`,
]
