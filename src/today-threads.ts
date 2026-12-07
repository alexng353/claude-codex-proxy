/**
 * Today's engine-thread -> chat map, read-only from Today's own database. Codex
 * names a chat by its engine (Codex) thread id, which Today replaces when it
 * refreshes a chat's engine; Today keeps every engine it bound in
 * engine_bindings and the current one on threads. Kept free of the proxy's other
 * state so the gym MCP process can import it.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function todayDbPath(): string {
  return process.env.TODAY_DB_PATH ?? join(homedir(), ".local/state/today/daemon.sqlite");
}

export type TodayRow = { engine: string; thread_id: string; title: string; archived: number };

/** The map; throws when Today's database is missing or unreadable. */
export function readTodayThreads(): Map<string, TodayRow> {
  const path = todayDbPath();
  if (!existsSync(path)) throw new Error(`no database at ${path}`);
  const map = new Map<string, TodayRow>();
  const db = new Database(path, { readonly: true });
  try {
    // Later rows win in the map: bindings oldest first, then each thread's own
    // current engine id, which beats any binding.
    const rows = db.query(
      `SELECT engine, thread_id, title, archived FROM (
         SELECT b.engine_thread_id AS engine, t.thread_id, t.title, t.archived, 0 AS precedence, b.bound_at_ms AS at
           FROM engine_bindings b JOIN threads t ON t.thread_id = b.thread_id
         UNION ALL
         SELECT engine_thread_id, thread_id, title, archived, 1, updated_at_ms FROM threads
           WHERE engine_thread_id IS NOT NULL)
       ORDER BY precedence, at`,
    ).all() as TodayRow[];
    for (const row of rows) map.set(row.engine, row);
  } finally {
    db.close();
  }
  return map;
}

/** The Today chat an engine belongs to now, or null when it is unbound or its chat is archived. */
export function ownerIn(threads: Map<string, TodayRow>, engineId: string): string | null {
  const row = threads.get(engineId);
  return row && !row.archived ? row.thread_id : null;
}

/** A Today chat's current engine, or null when it has none or is archived; throws when unreadable. */
export function currentEngine(todayThreadId: string): string | null {
  const path = todayDbPath();
  if (!existsSync(path)) throw new Error(`no database at ${path}`);
  const db = new Database(path, { readonly: true });
  try {
    const row = db.query("SELECT engine_thread_id AS engine, archived FROM threads WHERE thread_id = ?")
      .get(todayThreadId) as { engine: string | null; archived: number } | null;
    return row && !row.archived ? row.engine : null;
  } finally {
    db.close();
  }
}
