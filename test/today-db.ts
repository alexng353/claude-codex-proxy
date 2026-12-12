import { Database } from "bun:sqlite";
import { join } from "node:path";

/** Bubble's fixed Today thread id. */
export const BUBBLE = "0b7c3073-04a4-404f-87d1-50e7f6359ba1";
/** The engine (Codex) thread Today runs Bubble on now: what Codex stamps as `_meta.threadId`. */
export const BUBBLE_ENGINE = "01a24c42-f05c-7d91-879e-ebf2d394718b";
/** An engine Bubble ran on before a memory refresh replaced it (engine_bindings). */
export const BUBBLE_OLD_ENGINE = "01a20000-aaaa-7bbb-8ccc-000000000001";
/** Another chat's engine, and an engine bound only to an archived chat. */
export const OTHER_ENGINE = "01a22444-f531-7490-b7bd-978a7062e4c0";
export const ARCHIVED_ENGINE = "01a23333-0000-7000-8000-00000000dead";
/** An engine Today never bound. */
export const UNBOUND_ENGINE = "01a29999-0000-7000-8000-000000000999";
/** Antigravity engine thread ids (`<64-hex-sha256>/<lowercase uuid>`, 101 chars). */
export const BUBBLE_AGY_ENGINE = `${"a".repeat(64)}/11111111-2222-4333-8444-555555555555`;
export const OTHER_AGY_ENGINE = `${"a".repeat(64)}/66666666-7777-4888-8999-aaaaaaaaaaaa`;
export const UNBOUND_AGY_ENGINE = `${"a".repeat(64)}/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff`;

/** Binds an additional engine thread id to a Today chat in the fake database. */
export function bindEngine(path: string, threadId: string, engineId: string, boundAtMs = 3): void {
  const db = new Database(path);
  db.query("INSERT OR REPLACE INTO engine_bindings VALUES (?, ?, ?)").run(engineId, threadId, boundAtMs);
  db.close();
}

/**
 * A fake Today database in `dir` with the columns the proxy reads, and
 * TODAY_DB_PATH pointing at it. The caller restores TODAY_DB_PATH.
 */
export function fakeTodayDb(dir: string): string {
  const path = join(dir, "today.sqlite");
  const db = new Database(path, { create: true });
  db.exec(`CREATE TABLE threads (thread_id TEXT PRIMARY KEY, title TEXT NOT NULL,
    engine_thread_id TEXT UNIQUE, archived INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL DEFAULT 0)`);
  db.exec(`CREATE TABLE engine_bindings (engine_thread_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
    bound_at_ms INTEGER NOT NULL DEFAULT 0)`);
  const thread = db.query("INSERT INTO threads VALUES (?, ?, ?, ?, ?)");
  thread.run(BUBBLE, "Bubble", BUBBLE_ENGINE, 0, 10);
  thread.run("today-other", "Some worker", OTHER_ENGINE, 0, 10);
  thread.run("today-archived", "Old worker", null, 1, 10);
  const bind = db.query("INSERT INTO engine_bindings VALUES (?, ?, ?)");
  bind.run(BUBBLE_OLD_ENGINE, BUBBLE, 1);
  bind.run(BUBBLE_ENGINE, BUBBLE, 2);
  bind.run(OTHER_ENGINE, "today-other", 2);
  bind.run(ARCHIVED_ENGINE, "today-archived", 2);
  db.close();
  process.env.TODAY_DB_PATH = path;
  return path;
}

/** Archives (or restores) a chat in the fake database. */
export function setArchived(path: string, threadId: string, archived: boolean): void {
  const db = new Database(path);
  db.query("UPDATE threads SET archived = ? WHERE thread_id = ?").run(archived ? 1 : 0, threadId);
  db.close();
}
