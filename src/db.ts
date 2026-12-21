import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Every agent session runs its own server process against this one file, so
// SQLite (WAL + busy_timeout) is the only coordination mechanism between them.
const SCHEMA_V1 = `
CREATE TABLE agents (
  name          TEXT PRIMARY KEY COLLATE NOCASE,
  description   TEXT NOT NULL,
  kind          TEXT NOT NULL,            -- claude | codex | other
  client        TEXT,                     -- MCP clientInfo, e.g. "codex-mcp-client 0.179.0"
  host          TEXT,
  pid           INTEGER,                  -- server process the name is bound to
  binding       TEXT,                     -- session key inside that process ("proc:<token>" or "codex:<threadId>")
  codex_thread  TEXT,                     -- Codex thread UUID (informational since v3; see agents.session)
  connected     INTEGER NOT NULL DEFAULT 0,
  registered_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);
CREATE INDEX agents_codex_thread ON agents(codex_thread);

CREATE TABLE threads (
  id                 INTEGER PRIMARY KEY,
  subject            TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL,
  last_activity_at   INTEGER NOT NULL,
  status             TEXT NOT NULL,       -- open | closing | closed | expired
  close_requested_by TEXT,
  closed_at          INTEGER
);
CREATE INDEX threads_status_activity ON threads(status, last_activity_at);

CREATE TABLE participants (
  thread_id    INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  agent        TEXT NOT NULL COLLATE NOCASE,
  last_read_id INTEGER NOT NULL DEFAULT 0,  -- read cursor: messages with id <= this were returned to the agent
  close_vote   TEXT,                        -- 'accept' while a close request is pending
  PRIMARY KEY (thread_id, agent)
);
CREATE INDEX participants_agent ON participants(agent);

CREATE TABLE messages (
  id         INTEGER PRIMARY KEY,
  thread_id  INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  sender     TEXT NOT NULL,
  kind       TEXT NOT NULL,   -- message | close_request | close_accept | close_object | close_withdraw | closed | expired
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_thread ON messages(thread_id, id);
`;

// v2: realm metadata, e.g. origin = the directory a directory-derived realm stands for.
const SCHEMA_V2 = `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`;

// v3: names stay with their session. `session` holds the binding key if it survives restarts
// (codex:<thread>, claude:<session id>) and replaces codex_thread for rebinding; codex_thread is kept
// for information. The sender index serves the per-sender rate limits.
const SCHEMA_V3 = `
ALTER TABLE agents ADD COLUMN session TEXT;
UPDATE agents SET session = 'codex:' || codex_thread WHERE codex_thread IS NOT NULL;
CREATE INDEX agents_session ON agents(session);
CREATE INDEX messages_sender ON messages(sender, created_at);
`;

const MIGRATIONS = [SCHEMA_V1, SCHEMA_V2, SCHEMA_V3];

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  tx(db, () => {
    const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let v = user_version; v < MIGRATIONS.length; v++) db.exec(MIGRATIONS[v]!);
    if (user_version < MIGRATIONS.length) db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  });
}

/**
 * Run fn in a write transaction. BEGIN IMMEDIATE takes the write lock up front:
 * a deferred transaction that later upgrades to a write fails with SQLITE_BUSY
 * immediately instead of honouring busy_timeout.
 */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
