// Scout data access: one cursor per source, and every signal ever sent. UNIQUE(source,
// external_id) is the dedupe: a signal that a run already stored never reaches the scout again.

import { ulid } from "../core/ids.ts";
import type { Db } from "../store/db.ts";
import type { Signal } from "./types.ts";

export type SignalRow = Signal & { id: string; batch_id: string | null; created_at: number };
export type CursorRow = { source: string; cursor: string | null; updated_at: number };

export function getCursor(db: Db, source: string): string | null {
  return db.query<{ cursor: string | null }, [string]>("SELECT cursor FROM scout_cursors WHERE source = ?1").get(source)?.cursor ?? null;
}

export function setCursor(db: Db, source: string, cursor: string | null, now = Date.now()): void {
  db.query(
    `INSERT INTO scout_cursors (source, cursor, updated_at) VALUES (?1, ?2, ?3)
     ON CONFLICT(source) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
  ).run(source, cursor, now);
}

export function listCursors(db: Db): CursorRow[] {
  return db.query<CursorRow, []>("SELECT * FROM scout_cursors ORDER BY source").all();
}

export function isKnown(db: Db, signal: Pick<Signal, "source" | "external_id">): boolean {
  return Boolean(
    db.query<{ n: number }, [string, string]>("SELECT 1 AS n FROM scout_signals WHERE source = ?1 AND external_id = ?2").get(signal.source, signal.external_id),
  );
}

/** Drop signals the store already has, and repeats inside the list. Writes nothing. */
export function newOnly(db: Db, signals: Signal[]): Signal[] {
  const seen = new Set<string>();
  return signals.filter((s) => {
    const key = `${s.source}\u0000${s.external_id}`;
    if (seen.has(key) || isKnown(db, s)) return false;
    seen.add(key);
    return true;
  });
}

/** Store signals under one batch. Returns only the rows that were new. */
export function insertSignals(db: Db, signals: Signal[], batchId: string, now = Date.now()): SignalRow[] {
  const insert = db.query(
    `INSERT OR IGNORE INTO scout_signals (id, source, external_id, kind, title, url, detail, at, batch_id, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
  );
  const rows: SignalRow[] = [];
  for (const s of signals) {
    const id = ulid(now);
    const r = insert.run(id, s.source, s.external_id, s.kind, s.title, s.url, s.detail, s.at, batchId, now);
    if (r.changes > 0) rows.push({ ...s, id, batch_id: batchId, created_at: now });
  }
  return rows;
}

export function signalCounts(db: Db): Record<string, { total: number; lastBatch: number }> {
  const out: Record<string, { total: number; lastBatch: number }> = {};
  for (const r of db.query<{ source: string; n: number }, []>("SELECT source, COUNT(*) AS n FROM scout_signals GROUP BY source").all()) {
    out[r.source] = { total: r.n, lastBatch: 0 };
  }
  const last = db.query<{ batch_id: string }, []>("SELECT batch_id FROM scout_signals WHERE batch_id IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1").get();
  if (last) {
    for (const r of db
      .query<{ source: string; n: number }, [string]>("SELECT source, COUNT(*) AS n FROM scout_signals WHERE batch_id = ?1 GROUP BY source")
      .all(last.batch_id)) {
      out[r.source]!.lastBatch = r.n;
    }
  }
  return out;
}
