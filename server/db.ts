import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

export type DeliveryStatus = 'queued' | 'sent' | 'delivered' | 'failed' | 'skipped';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,
  tz          TEXT NOT NULL DEFAULT 'UTC',
  quiet_start TEXT,
  quiet_end   TEXT
);
CREATE TABLE IF NOT EXISTS devices (
  token           TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  platform        TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  disabled_at     TEXT,
  disabled_reason TEXT
);
CREATE INDEX IF NOT EXISTS devices_user ON devices(user_id);
CREATE TABLE IF NOT EXISTS events (
  message_id      TEXT PRIMARY KEY,
  type            TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  payload         TEXT NOT NULL,
  received_at     TEXT NOT NULL,
  rejected_reason TEXT
);
CREATE TABLE IF NOT EXISTS deliveries (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL REFERENCES events(message_id),
  token      TEXT NOT NULL REFERENCES devices(token),
  status     TEXT NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  data       TEXT NOT NULL,
  priority   TEXT NOT NULL,
  ttl        INTEGER,
  not_before TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  ticket_id  TEXT,
  sent_at    TEXT,
  error      TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (message_id, token)
);
CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(status, not_before);
CREATE INDEX IF NOT EXISTS deliveries_ticket ON deliveries(ticket_id);
`;

export function openDb(path = ':memory:'): Db {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON;');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

/** Runs fn inside BEGIN/COMMIT, rolling back on any throw. */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
