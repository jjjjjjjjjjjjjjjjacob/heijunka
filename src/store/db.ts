// SQLite store. One file, WAL mode, no daemon: every heijunka process opens it directly.

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { paths } from "../core/paths.ts";
import { MIGRATIONS } from "./migrations.ts";

export type Db = Database;

export function openDb(file: string = paths().db): Db {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create: true, strict: true });
  // busy_timeout must come first: concurrent openers otherwise fail the WAL switch with
  // SQLITE_BUSY_RECOVERY instead of waiting.
  db.exec("PRAGMA busy_timeout = 5000");
  enableWal(db);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA synchronous = NORMAL");
  migrate(db);
  return db;
}

function enableWal(db: Db): void {
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (!code.startsWith("SQLITE_BUSY") || attempt >= 50) throw error;
      Bun.sleepSync(10 + Math.floor(Math.random() * 20));
    }
  }
}

/**
 * Open a hub only to read it (`heijunka report`, also over ssh on another Mac): no create, no
 * migration, no WAL switch, so the report never writes to the hub. Null when the file is missing.
 */
export function openDbReadOnly(file: string): Db | null {
  if (!existsSync(file)) return null;
  const db = new Database(file, { readonly: true, strict: true });
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

/** schemaVersion without the write: 0 when the hub has no meta table. */
export function readSchemaVersion(db: Db): number {
  try {
    const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get();
    return row ? Number(row.value) : 0;
  } catch {
    return 0;
  }
}

export function schemaVersion(db: Db): number {
  db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  const row = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get();
  return row ? Number(row.value) : 0;
}

/** Apply pending migrations. Safe to call on every open. */
export function migrate(db: Db): number {
  // BEGIN IMMEDIATE takes the write lock first, so two processes cannot migrate at once.
  db.exec("BEGIN IMMEDIATE");
  try {
    let version = schemaVersion(db);
    for (const migration of MIGRATIONS) {
      if (migration.version <= version) continue;
      db.exec(migration.sql);
      version = migration.version;
    }
    db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1").run(
      String(version),
    );
    db.exec("COMMIT");
    return version;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
