import { expect, test } from "bun:test";
import { statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { systemPromptFile } from "../src/claude";
import { checkpointSessionsNow, sessionsDb, stateDir } from "../src/sessions";

// proxy-sync-io-stall: per-turn writes on the HTTP thread that a busy disk can stall.

test("sessions.sqlite commits do not fsync on the HTTP thread (WAL, synchronous NORMAL)", () => {
  const db = sessionsDb();
  expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  // 1 = NORMAL; the default, 2 = FULL, fsyncs every commit.
  expect(db.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
});

test("an existing system prompt file is not rewritten, only its age refreshed", () => {
  const request = { model: "claude-opus-5-5", instructions: "sync-io prompt", input: "hi" } as never;
  const path = systemPromptFile(request);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(path, old, old);
  const before = statSync(path);
  expect(systemPromptFile(request)).toBe(path);
  const after = statSync(path);
  // Same inode: no write-and-rename. Newer mtime: pruning still sees it as in use.
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBeGreaterThan(before.mtimeMs + 3_000_000);
});

// M3: a WAL checkpoint fsyncs the WAL and the database. Auto-checkpoint runs it
// on the committing connection, the HTTP thread; it runs on a worker instead.
test("sessions commits past the auto-checkpoint threshold never checkpoint on the HTTP thread", async () => {
  const db = sessionsDb();
  db.exec("CREATE TABLE IF NOT EXISTS sync_io_filler (id INTEGER PRIMARY KEY, body BLOB)");
  const insert = db.query("INSERT INTO sync_io_filler (body) VALUES (?)");
  const page = new Uint8Array(4000);
  // Three commits of ~1500 pages, each past the default 1000-page threshold.
  // An auto-checkpoint after one would let the next reuse the WAL from its
  // start, so the WAL would stay near one commit's size.
  for (let commit = 0; commit < 3; commit++)
    db.transaction(() => {
      for (let row = 0; row < 1500; row++) insert.run(page);
    })();
  const wal = join(stateDir(), "sessions.sqlite-wal");
  expect(statSync(wal).size).toBeGreaterThan(4500 * 4096 * 0.9);
  expect(db.query("PRAGMA wal_autocheckpoint").get()).toEqual({ wal_autocheckpoint: 0 });
  // The checkpointer worker copies it all back, on its own connection.
  const result = await checkpointSessionsNow();
  expect(result.busy).toBe(0);
  expect(result.log).toBeGreaterThan(4000);
  expect(result.checkpointed).toBe(result.log);
  db.exec("DROP TABLE sync_io_filler");
}, 30_000);
