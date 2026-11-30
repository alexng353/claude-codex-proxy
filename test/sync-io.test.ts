import { expect, test } from "bun:test";
import { statSync, utimesSync } from "node:fs";
import { systemPromptFile } from "../src/claude";
import { sessionsDb } from "../src/sessions";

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
