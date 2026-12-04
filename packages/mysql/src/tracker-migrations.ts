const TABLE = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin'

// Same database as the store, its own tables and its own migration count, as postgres (D130).
// Times are ISO strings and seq keeps write order, as in the store.
export const TRACKER_MIGRATIONS: readonly (readonly string[])[] = [
  // PL4 (D146): the shape the postgres tracker has, heartbeat included (D66).
  [
    // Hands out ref numbers: an auto-increment never gives one out twice, so a deleted unit's
    // ref is not reused. Its rows are dropped as soon as they are taken.
    `CREATE TABLE ref_number (n BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY) ${TABLE}`,
    `CREATE TABLE work_unit (
      seq        BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
      ref        VARCHAR(64) PRIMARY KEY,
      kind       VARCHAR(8) NOT NULL CHECK (kind IN ('item','task')),
      parent     VARCHAR(64),
      title      TEXT NOT NULL,
      body       MEDIUMTEXT NOT NULL,
      status     VARCHAR(255) NOT NULL,
      labels     JSON NOT NULL,
      origin     VARCHAR(16) CHECK (origin IN ('refine','splitter','human')),
      version    INT NOT NULL DEFAULT 1,
      \`rank\`   DOUBLE,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      KEY work_unit_by_parent (parent),
      KEY work_unit_by_status (kind, status),
      FOREIGN KEY (parent) REFERENCES work_unit(ref)
    ) ${TABLE}`,
    `CREATE TABLE comment (
      id          BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      target      VARCHAR(64) NOT NULL,
      author      VARCHAR(8) NOT NULL CHECK (author IN ('human','agent','engine')),
      author_name VARCHAR(255),
      kind        VARCHAR(16) NOT NULL CHECK (kind IN ('note','question','system')),
      body        MEDIUMTEXT NOT NULL,
      created_at  VARCHAR(32) NOT NULL,
      KEY comment_by_target (target, id),
      FOREIGN KEY (target) REFERENCES work_unit(ref)
    ) ${TABLE}`,
    `CREATE TABLE attachment (
      id         BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      target     VARCHAR(64) NOT NULL,
      filename   TEXT NOT NULL,
      mime_type  VARCHAR(255) NOT NULL,
      size       INT NOT NULL,
      data       LONGBLOB NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      KEY attachment_by_target (target, id),
      FOREIGN KEY (target) REFERENCES work_unit(ref)
    ) ${TABLE}`,
    `CREATE TABLE dependency (
      task       VARCHAR(64) NOT NULL,
      blocked_by VARCHAR(64) NOT NULL,
      PRIMARY KEY (task, blocked_by),
      FOREIGN KEY (task) REFERENCES work_unit(ref),
      FOREIGN KEY (blocked_by) REFERENCES work_unit(ref)
    ) ${TABLE}`,
    `CREATE TABLE tracker_heartbeat (
      one       TINYINT PRIMARY KEY DEFAULT 1 CHECK (one = 1),
      engine_id VARCHAR(255) NOT NULL,
      last_seen VARCHAR(32) NOT NULL
    ) ${TABLE}`,
  ],
]
