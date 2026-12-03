// Same database as the store, its own tables and its own migration count (D130). Times are
// ISO strings and seq keeps write order, as in the store.
export const TRACKER_MIGRATIONS: readonly string[] = [
  // P2 (D130): the shape the sqlite tracker reached by D115, in one go, plus the heartbeat
  // sqlite never needed: any number of engines can reach one database (D66).
  `CREATE SEQUENCE work_unit_number;
  CREATE TABLE work_unit (
    seq        BIGSERIAL,
    ref        TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('item','task')),
    parent     TEXT REFERENCES work_unit(ref),
    title      TEXT NOT NULL,
    body       TEXT NOT NULL DEFAULT '',
    status     TEXT NOT NULL,
    labels     TEXT[] NOT NULL DEFAULT '{}',
    origin     TEXT CHECK (origin IN ('refine','splitter','human')),
    version    INTEGER NOT NULL DEFAULT 1,
    rank       DOUBLE PRECISION,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX work_unit_by_parent ON work_unit(parent);
  CREATE INDEX work_unit_by_status ON work_unit(kind, status);
  CREATE TABLE comment (
    id          BIGSERIAL PRIMARY KEY,
    target      TEXT NOT NULL REFERENCES work_unit(ref),
    author      TEXT NOT NULL CHECK (author IN ('human','agent','engine')),
    author_name TEXT,
    kind        TEXT NOT NULL CHECK (kind IN ('note','question','system')),
    body        TEXT NOT NULL,
    created_at  TEXT NOT NULL
  );
  CREATE INDEX comment_by_target ON comment(target, id);
  CREATE TABLE attachment (
    id         BIGSERIAL PRIMARY KEY,
    target     TEXT NOT NULL REFERENCES work_unit(ref),
    filename   TEXT NOT NULL,
    mime_type  TEXT NOT NULL,
    size       INTEGER NOT NULL,
    data       BYTEA NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX attachment_by_target ON attachment(target, id);
  CREATE TABLE dependency (
    task       TEXT NOT NULL REFERENCES work_unit(ref),
    blocked_by TEXT NOT NULL REFERENCES work_unit(ref),
    PRIMARY KEY (task, blocked_by)
  );
  CREATE TABLE tracker_heartbeat (
    one       BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (one),
    engine_id TEXT NOT NULL,
    last_seen TEXT NOT NULL
  );`,
]
