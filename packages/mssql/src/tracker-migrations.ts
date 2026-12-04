import { KEY, SHORT, TEXT, TIME } from './columns'

// Same database as the store, its own tables and its own migration count, as postgres (D130).
// Times are ISO strings and seq keeps write order, as in the store.
export const TRACKER_MIGRATIONS: readonly ((s: string) => string)[] = [
  // PL5 (D146): the shape the postgres tracker has, heartbeat included (D66).
  (s) => `
    CREATE SEQUENCE ${s}.work_unit_number AS BIGINT START WITH 1;
    CREATE TABLE ${s}.work_unit (
      seq        BIGINT IDENTITY NOT NULL UNIQUE,
      ref        ${SHORT} PRIMARY KEY,
      kind       ${SHORT} NOT NULL CHECK (kind IN ('item','task')),
      parent     ${SHORT} REFERENCES ${s}.work_unit(ref),
      title      ${TEXT} NOT NULL,
      body       ${TEXT} NOT NULL DEFAULT '',
      status     ${KEY} NOT NULL,
      labels     ${TEXT} NOT NULL DEFAULT '[]',
      origin     ${SHORT} CHECK (origin IN ('refine','splitter','human')),
      version    INT NOT NULL DEFAULT 1,
      [rank]     FLOAT,
      created_at ${TIME} NOT NULL,
      updated_at ${TIME} NOT NULL
    );
    CREATE INDEX work_unit_by_parent ON ${s}.work_unit(parent);
    CREATE INDEX work_unit_by_status ON ${s}.work_unit(kind, status);
    CREATE TABLE ${s}.comment (
      id          BIGINT IDENTITY PRIMARY KEY,
      target      ${SHORT} NOT NULL REFERENCES ${s}.work_unit(ref),
      author      ${SHORT} NOT NULL CHECK (author IN ('human','agent','engine')),
      author_name ${KEY},
      kind        ${SHORT} NOT NULL CHECK (kind IN ('note','question','system')),
      body        ${TEXT} NOT NULL,
      created_at  ${TIME} NOT NULL
    );
    CREATE INDEX comment_by_target ON ${s}.comment(target, id);
    CREATE TABLE ${s}.attachment (
      id         BIGINT IDENTITY PRIMARY KEY,
      target     ${SHORT} NOT NULL REFERENCES ${s}.work_unit(ref),
      filename   ${TEXT} NOT NULL,
      mime_type  ${KEY} NOT NULL,
      size       INT NOT NULL,
      data       VARBINARY(MAX) NOT NULL,
      created_at ${TIME} NOT NULL
    );
    CREATE INDEX attachment_by_target ON ${s}.attachment(target, id);
    CREATE TABLE ${s}.dependency (
      task       ${SHORT} NOT NULL REFERENCES ${s}.work_unit(ref),
      blocked_by ${SHORT} NOT NULL REFERENCES ${s}.work_unit(ref),
      PRIMARY KEY (task, blocked_by)
    );
    CREATE TABLE ${s}.tracker_heartbeat (
      one       BIT PRIMARY KEY DEFAULT 1 CHECK (one = 1),
      engine_id ${KEY} NOT NULL,
      last_seen ${TIME} NOT NULL
    );`,
]
