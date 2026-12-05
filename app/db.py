from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path
from typing import Any

SCHEMA_VERSION = 1

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

-- One row per transcript file: the checkpoint. `offset` is the byte position just past
-- the last complete line consumed; reading resumes there.
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  inode INTEGER,
  head TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0,
  mtime_ns INTEGER,
  last_ts INTEGER,
  lines INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER,
  updated_at INTEGER
);

-- One row per billed API response (kind='logged'), or per slice of spend that Claude Code's own
-- tracker reported but the transcript never recorded (kind='unlogged').
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL DEFAULT 'logged',
  ts INTEGER NOT NULL,
  session_id TEXT,
  project TEXT,
  cwd TEXT,
  git_branch TEXT,
  model TEXT,
  price_model TEXT,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  thinking INTEGER NOT NULL DEFAULT 0,
  web_search INTEGER NOT NULL DEFAULT 0,
  web_fetch INTEGER NOT NULL DEFAULT 0,
  speed TEXT,
  geo TEXT,
  sidechain INTEGER NOT NULL DEFAULT 0,
  agent_id TEXT,
  agent_type TEXT,
  skill TEXT,
  plugin TEXT,
  mcp_server TEXT,
  effort TEXT,
  version TEXT,
  priced INTEGER NOT NULL DEFAULT 1,
  cost REAL NOT NULL DEFAULT 0,
  cost_input REAL NOT NULL DEFAULT 0,
  cost_output REAL NOT NULL DEFAULT 0,
  cost_cache_write REAL NOT NULL DEFAULT 0,
  cost_cache_read REAL NOT NULL DEFAULT 0,
  cost_tools REAL NOT NULL DEFAULT 0,
  nocache_cost REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_messages_ts ON messages(ts);
CREATE INDEX IF NOT EXISTS ix_messages_session ON messages(session_id, ts);
CREATE INDEX IF NOT EXISTS ix_messages_project ON messages(project, ts);
CREATE INDEX IF NOT EXISTS ix_messages_model ON messages(price_model, ts);

-- Every session a message was seen in. Resumed/forked sessions copy history (same uuid and
-- timestamp, new sessionId), so one message can belong to several sessions' transcripts.
CREATE TABLE IF NOT EXISTS message_sessions (
  key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (key, session_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_message_sessions_session ON message_sessions(session_id);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  title TEXT,
  agent_name TEXT,
  first_prompt TEXT,
  last_prompt TEXT
);

CREATE TABLE IF NOT EXISTS tool_uses (
  tool_use_id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  session_id TEXT,
  project TEXT,
  price_model TEXT,
  name TEXT NOT NULL,
  sidechain INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_tool_uses_ts ON tool_uses(ts);

-- Claude Code's own running cost tracker (`cost-state` records). Cumulative per process run.
CREATE TABLE IF NOT EXISTS tracker_snapshots (
  session_id TEXT NOT NULL,
  start_time INTEGER NOT NULL,
  total_cost REAL NOT NULL,
  snapshot_ts INTEGER,
  model_usage TEXT,
  api_ms INTEGER,
  lines_added INTEGER,
  lines_removed INTEGER,
  PRIMARY KEY (session_id, start_time, total_cost)
);

-- Requests Claude refused because a plan limit was reached (`quotaLimits` on rate-limit error lines).
-- One row per limit window: `ts` is the first refusal, `resets_at` when the window ends.
CREATE TABLE IF NOT EXISTS limit_hits (
  type TEXT NOT NULL,
  resets_at INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  session_id TEXT,
  PRIMARY KEY (type, resets_at)
);
"""


def connect(path: Path, readonly: bool = False) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA temp_store=MEMORY")
    if readonly:
        conn.execute("PRAGMA query_only=ON")
    return conn


def init(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    if get_meta(conn, "schema_version") is None:
        set_meta(conn, "schema_version", SCHEMA_VERSION)
    conn.commit()


def get_meta(conn: sqlite3.Connection, key: str, default: Any = None) -> Any:
    row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def set_meta(conn: sqlite3.Connection, key: str, value: Any) -> None:
    conn.execute("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                 (key, json.dumps(value)))


class ReadPool:
    """One read-only connection per worker thread (FastAPI runs sync endpoints in a thread pool)."""

    def __init__(self, path: Path):
        self.path = path
        self._local = threading.local()

    def get(self) -> sqlite3.Connection:
        conn = getattr(self._local, "conn", None)
        if conn is None:
            conn = connect(self.path, readonly=True)
            self._local.conn = conn
        return conn
