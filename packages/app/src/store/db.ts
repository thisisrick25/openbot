/**
 * SQLite (better-sqlite3) bootstrap and schema migrations.
 *
 * `openDb` is the only supported way to obtain a handle: it opens the file,
 * applies the idempotent schema migrations (safe to run on every boot, and
 * from multiple connections), and returns the handle. All four P1 tables are
 * created here: `installations`, `keys`, `jobs`, `usage`.
 */
import DatabaseCtor from "better-sqlite3";

/** Instance type of a better-sqlite3 database handle. */
export type Database = DatabaseCtor.Database;

/**
 * Prepared-statement type, re-exported so the rest of the app never imports
 * better-sqlite3 types directly — `db.ts` owns that boundary.
 */
export type Statement<BindParameters extends unknown[] | {} = unknown[], Result = unknown> =
  DatabaseCtor.Statement<BindParameters, Result>;

/** One row of the `jobs` table (the queue task consumes this exact shape). */
export interface JobRecord {
  id: number;
  install_id: number;
  repo: string;
  type: string;
  status: "pending" | "running" | "done" | "failed";
  payload_json: string;
  result_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/**
 * Idempotent schema: `CREATE ... IF NOT EXISTS` everywhere, so opening the
 * same database any number of times never fails and never drops data.
 * Timestamps are ISO-8601 UTC strings (`new Date().toISOString()`).
 */
const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS installations (
  app_install_id INTEGER PRIMARY KEY,
  login          TEXT NOT NULL DEFAULT '',
  settings_json  TEXT NOT NULL DEFAULT '{}',
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS keys (
  install_id INTEGER NOT NULL,
  provider   TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv         TEXT NOT NULL,
  tag        TEXT NOT NULL,
  PRIMARY KEY (install_id, provider)
);

CREATE TABLE IF NOT EXISTS jobs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  install_id   INTEGER NOT NULL,
  repo         TEXT NOT NULL,
  type         TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'running', 'done', 'failed')),
  payload_json TEXT NOT NULL,
  result_json  TEXT,
  error        TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT,
  finished_at  TEXT
);

CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs (status, created_at);
CREATE INDEX IF NOT EXISTS jobs_install_idx ON jobs (install_id, created_at);

CREATE TABLE IF NOT EXISTS usage (
  day        TEXT NOT NULL,
  install_id INTEGER NOT NULL,
  repo       TEXT NOT NULL,
  runs       INTEGER NOT NULL DEFAULT 0,
  tokens_in  INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, install_id, repo)
);
`;

/**
 * Open (or create) the SQLite database at `path`, apply migrations, and
 * return the handle. WAL journaling plus a busy timeout keep concurrent
 * opens (tests, recovery paths, later tooling) from tripping over each other.
 */
export function openDb(path: string): Database {
  const db = new DatabaseCtor(path);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  db.exec(MIGRATION_SQL);
  return db;
}
